/**
 * dsh-time-feeling —— DSH Host 插件（纯消费侧，不新增 Service）。
 *
 * 作用：每个**轮次**（turn）开始时，向本轮第一个模型请求注入一条带当前本地
 * 时间的「时间锚点」用户消息；该消息随 agent loop 的 `user/message` 事件持久化
 * 进会话日志，因此在任何后续轮次、乃至会话恢复之后，模型都能依据锚点排列事件
 * 先后。
 *
 * 接缝（对照 0.2.1-rc.2 源码复核）：
 *   - 入口是 `agent/pre-step` waterfall（轮次边界的模型可见消息入口），不是
 *     `turn/*` 持久事件。`turn/start` 提交早于 inbox claim，而 `agent.inject()`
 *     写入的是 next-step 队列、且不唤醒驱动，无法保证「本轮首个请求」可见；
 *     `agent/pre-step` 的 `step === 1` 恰好是每轮第一次、也是唯一一次决策点。
 *   - 决策里新增的 `user` 消息会被 agent loop 以 `user/message` 追加进日志，
 *     故持久化不需要新事件类型，也不改 Session 格式。
 *
 * 硬约束（与本地其它插件一致）：不 import 任何宿主包，只用 node: 内置模块与
 * 相对路径；监听注册是可逆副作用，随插件卸载自动撤销。
 */

import { createZoneFormatter, daySpan, formatIsoTimestamp, localDayString, resolveTimeZone } from './lib/time.js'
import {
  buildAnchorText,
  buildTimelineText,
  createAnchorMessage,
  isAnchorMessage,
} from './lib/message.js'

/** Cordis 插件名，用于 Loader 诊断。 */
export const name = 'time-feeling'

/** 每个轮次只处理第一个 step：`turn()` 内首个 pre-step 的 step 恒为 1。 */
const FIRST_STEP = 1

/**
 * 读会话首条事件的本地日期，用于压缩后补注历史跨度。
 * `agent.session` 与 `snapshotEvents()` 是 agent loop 实例的运行时能力
 * （官方 time-context 同样按 `agent.session` 取数），不可用时降级返回 undefined。
 * @param {{ session?: { snapshotEvents?: () => Array<{ time?: number }> } } | undefined} agent
 * @returns {string | undefined} `YYYY-MM-DD`。
 */
function firstEventDay(agent) {
  try {
    const events = agent?.session?.snapshotEvents?.()
    if (!Array.isArray(events) || events.length === 0) return undefined
    const time = events[0]?.time
    return typeof time === 'number' ? localDayString(time) : undefined
  } catch {
    return undefined
  }
}

/**
 * 归一化并校验配置。
 * @param {unknown} config - Loader 行里的 `config`。
 * @returns {{ enabled: boolean, timeZone: string | undefined, template: string | undefined, note: string | undefined }}
 */
function normalizeConfig(config) {
  const raw = config ?? {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('time-feeling: config must be an object')
  }

  const enabled = raw.enabled === undefined ? true : raw.enabled
  if (typeof enabled !== 'boolean') {
    throw new TypeError('time-feeling: config.enabled must be a boolean')
  }

  let timeZone
  if (raw.timeZone !== undefined && raw.timeZone !== null && raw.timeZone !== '') {
    if (typeof raw.timeZone !== 'string') {
      throw new TypeError('time-feeling: config.timeZone must be an IANA Area/Location string')
    }
    // 提前解析一次：非法时区在激活期就失败，而不是在某个轮次里才报错。
    resolveTimeZone(raw.timeZone)
    timeZone = raw.timeZone
  }

  let template
  if (raw.template !== undefined && raw.template !== null && raw.template !== '') {
    if (typeof raw.template !== 'string') {
      throw new TypeError('time-feeling: config.template must be a string')
    }
    if (!raw.template.includes('{time}')) {
      throw new TypeError('time-feeling: config.template must contain the {time} placeholder')
    }
    template = raw.template
  }

  let note
  if (raw.note !== undefined && raw.note !== null && raw.note !== '') {
    if (typeof raw.note !== 'string') {
      throw new TypeError('time-feeling: config.note must be a string')
    }
    note = raw.note
  }

  return { enabled, timeZone, template, note }
}

/**
 * 注册每轮一次的锚点注入。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 插件上下文；注册随其销毁。
 * @param {unknown} config - `enabled` / `timeZone` / `template` / `note`。
 */
export function apply(ctx, config) {
  const options = normalizeConfig(config)
  if (!options.enabled) return

  const zone =
    options.timeZone === undefined ? undefined : resolveTimeZone(options.timeZone)
  const formatter = zone === undefined ? undefined : createZoneFormatter(zone)
  const zoneLabel = zone === undefined ? '本地时区' : `${zone} 时区`

  /** 压缩后待补注的会话：sessionId → { count, lastTime }。进程内状态，重启后从零计。 */
  const pendingCompactions = new Map()

  // 持久会话事件流里的压缩完成事件：只作触发源，不改写会话。
  ctx.on('session/event', (session, event) => {
    if (event === null || typeof event !== 'object' || event.type !== 'compaction/end') return
    const id = session?.id
    if (typeof id !== 'string' || id.length === 0) return
    const previous = pendingCompactions.get(id)
    pendingCompactions.set(id, {
      count: (previous?.count ?? 0) + 1,
      lastTime: typeof event.time === 'number' ? event.time : Date.now(),
    })
  })

  ctx.on('agent/pre-step', async (payload, next) => {
    // 只在每轮第一个 step 干预；其余 step 原样放行，不承担改写义务。
    if (payload === null || typeof payload !== 'object' || payload.step !== FIRST_STEP) {
      return next()
    }

    const decision = await next()
    if (decision === null || typeof decision !== 'object') return decision
    if (decision.kind === 'reject') return decision
    if (payload.signal !== undefined && payload.signal.aborted) return decision

    const messages = decision.messages
    // 本轮没有任何模型可见输入（空轮次）时不注入，避免凭空制造一次请求。
    if (!Array.isArray(messages) || messages.length === 0) return decision
    // 兜底：同批消息里已有锚点时不再叠加。
    if (messages.some(isAnchorMessage)) return decision

    const additions = []

    // 压缩后补注时间线锚点：摘要不记日期，跨日历史会被并进「最近」。
    const pending = payload.agent === undefined ? undefined : pendingCompactions.get(payload.agent.id)
    if (pending !== undefined) {
      try {
        const firstDay = firstEventDay(payload.agent)
        const span =
          firstDay === undefined ? undefined : daySpan(firstDay, localDayString(Date.now()))
        additions.push(
          createAnchorMessage(
            buildTimelineText({
              firstDay,
              daySpan: span === undefined ? undefined : span + 1, // 含首尾两个自然日
              compactionCount: pending.count,
              lastCompaction: formatIsoTimestamp(new Date(pending.lastTime), formatter),
            }),
            'timeline',
          ),
        )
        pendingCompactions.delete(payload.agent.id)
      } catch (error) {
        // 时间线补注失败不消费记录，下一轮首步再试。
        ctx.logger?.warn?.(`time-feeling: skipped timeline anchor: ${String(error)}`)
      }
    }

    try {
      additions.push(
        createAnchorMessage(
          buildAnchorText({
            time: formatIsoTimestamp(new Date(), formatter),
            zone: zoneLabel,
            template: options.template,
            note: options.note,
          }),
        ),
      )
    } catch (error) {
      // 锚点故障绝不能拖垮轮次本身：放弃本次注入即可。
      ctx.logger?.warn?.(`time-feeling: skipped anchor injection: ${String(error)}`)
      if (additions.length === 0) return decision
    }

    return { ...decision, messages: [...messages, ...additions] }
  })
}
