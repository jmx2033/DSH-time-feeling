/**
 * dsh-time-feeling —— DSH Host 插件（纯消费侧，不新增 Service）。
 *
 * 作用：每个**轮次**（turn）开始时，向本轮第一个模型请求注入一条带当前本地
 * 时间的「时间锚点」用户消息；该消息随 agent loop 的 `user/message` 事件持久化
 * 进会话日志，因此在任何后续轮次、乃至会话恢复之后，模型都能依据锚点排列事件
 * 先后。
 *
 * v0.3.0 —— 统一状态签名：每轮首步计算 { 今天, 压缩计数 }，与上一轮注入时
 * 记录的签名对比。签名没变 → 常规两行锚点；签名变化（跨日/压缩）→ 附加状态
 * 说明。v0.2.0 的「压缩后补注」成为该机制的特例，不再需要独立监听器决定
 * 「何时补注」——`session/event` 监听降级为压缩计数缓存（只计数，不决策）。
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
  createAnchorMessage,
  isAnchorMessage,
} from './lib/message.js'
import { buildStatusNote } from './lib/state.js'

/** Cordis 插件名，用于 Loader 诊断。 */
export const name = 'time-feeling'

/** 每个轮次只处理第一个 step：`turn()` 内首个 pre-step 的 step 恒为 1。 */
const FIRST_STEP = 1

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
 * 读会话首条事件的本地日期。
 * `agent.session` 与 `snapshotEvents()` 是 agent loop 实例的运行时能力
 * （官方 time-context 同样按 `agent.session` 取数），不可用时降级返回 undefined。
 * @param {{ session?: { snapshotEvents?: () => Array<{ time?: number }> } } | undefined} agent
 * @param {(event: unknown) => boolean} [isOwnAnchor] - 识别本插件锚点的谓词。
 * @param {'first'|'last'} [which] - 取首条还是最近一条。
 * @returns {string | undefined} `YYYY-MM-DD`。
 */
function sessionEventDay(agent, which, isOwnAnchor) {
  try {
    const events = agent?.session?.snapshotEvents?.()
    if (!Array.isArray(events) || events.length === 0) return undefined
    const ordered = which === 'last' ? [...events].reverse() : events
    for (const event of ordered) {
      if (isOwnAnchor !== undefined && !isOwnAnchor(event)) continue
      const time = event?.time
      return typeof time === 'number' ? localDayString(time) : undefined
    }
    return undefined
  } catch {
    return undefined
  }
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

  /** 每会话的注入状态：签名（上一轮）+ 压缩计数（session/event 增量维护）。 */
  const states = new Map()

  const ownAnchor = (event) => {
    const message = event?.data?.message ?? event?.data
    return isAnchorMessage(message)
  }

  // 压缩计数缓存：只计数，不做决策（v0.2.0 的「压缩后补注」已并入统一签名）。
  ctx.on('session/event', (session, event) => {
    if (event === null || typeof event !== 'object' || event.type !== 'compaction/end') return
    const id = session?.id
    if (typeof id !== 'string' || id.length === 0) return
    const state = states.get(id)
    if (state !== undefined) state.compactions += 1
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

    const agentId = payload.agent?.id
    let state = agentId === undefined ? undefined : states.get(agentId)
    if (state === undefined && agentId !== undefined) {
      // 新进程视角：从日志恢复「最近一条锚点日期 + 历史压缩次数」，
      // 避免重启后首个轮次丢失跨日/压缩信号。
      const lastAnchorDay = sessionEventDay(payload.agent, 'last', ownAnchor)
      let compactions = 0
      try {
        compactions = (payload.agent?.session?.snapshotEvents?.() ?? []).filter(
          (event) => event?.type === 'compaction/end',
        ).length
      } catch {
        compactions = 0
      }
      state = { lastToday: undefined, lastCompactions: 0, lastAnchorDay, compactions, hasInjected: false }
      states.set(agentId, state)
    }

    let today
    let statusNote
    try {
      today = localDayString(Date.now())
      statusNote = buildStatusNote({
        today,
        previous: state?.hasInjected
          ? { today: state.lastToday, compactions: state.lastCompactions }
          : undefined,
        lastAnchorDay: state?.lastAnchorDay,
        firstDay: sessionEventDay(payload.agent, 'first', undefined),
        compactions: state?.compactions ?? 0,
      })
    } catch (error) {
      // 状态说明故障不阻断常规锚点。
      ctx.logger?.warn?.(`time-feeling: status note skipped: ${String(error)}`)
      statusNote = undefined
      today = today ?? localDayString(Date.now())
    }

    try {
      const anchorText = buildAnchorText({
        time: formatIsoTimestamp(new Date(), formatter),
        zone: zoneLabel,
        template: options.template,
        note: statusNote === undefined ? options.note : `${options.note ?? ''}${options.note === undefined ? '' : '\n'}${statusNote}`,
      })
      const anchor = createAnchorMessage(anchorText)
      if (state !== undefined) {
        // 注入成功才推进签名快照：失败时保留旧值，下一轮重试同样的对比。
        state.hasInjected = true
        state.lastToday = today
        state.lastCompactions = state.compactions
        state.lastAnchorDay = today
      }
      return { ...decision, messages: [...messages, anchor] }
    } catch (error) {
      // 锚点故障绝不能拖垮轮次本身：放弃本次注入即可。
      ctx.logger?.warn?.(`time-feeling: skipped anchor injection: ${String(error)}`)
      return decision
    }
  })
}
