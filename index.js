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
 * 一次性读取会话事实：首事件日期、最近一条锚点日期、成功压缩次数。
 * 单次遍历正序取首日与计数，单次倒序取最近锚点——不复制数组、不 `reverse()`。
 * `resolved: false` 表示快照不可用（异常或形状不符），调用方应保留重试机会，
 * 不能把一次失败永久缓存成「历史为空」。
 * @param {unknown} agent - pre-step 载荷里的 agent。
 * @param {Intl.DateTimeFormat} [formatter] - 与锚点时间共用的时区格式化器。
 * @param {(event: unknown) => boolean} isOwnAnchor - 识别本插件锚点的谓词。
 * @returns {{ resolved: boolean, firstDay?: string, lastAnchorDay?: string, compactions: number }}
 */
function readSessionEvents(session) {
  // 新版 DSH（0.3.0-rc.5）把同步 snapshotEvents() 标为 @deprecated（"new calls are
  // prohibited"），推荐异步 readEvents()。优先 readEvents，旧宿主无该方法时回退。
  if (session !== null && typeof session === 'object' && typeof session.readEvents === 'function') {
    return Promise.resolve().then(() => session.readEvents())
  }
  if (session !== null && typeof session === 'object' && typeof session.snapshotEvents === 'function') {
    return Promise.resolve().then(() => session.snapshotEvents())
  }
  return Promise.resolve(undefined)
}

async function readSessionFacts(session, formatter, isOwnAnchor) {
  try {
    const events = await readSessionEvents(session)
    if (!Array.isArray(events)) return { resolved: false, compactions: 0 }

    let firstDay
    let compactions = 0
    for (const event of events) {
      if (firstDay === undefined && typeof event?.time === 'number') {
        firstDay = localDayString(event.time, formatter)
      }
      // 只数成功的压缩：失败的尝试同样会发 compaction/end，但并未替换历史。
      if (event?.type === 'compaction/end' && event.data?.error === undefined) compactions += 1
    }

    let lastAnchorDay
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (!isOwnAnchor(event)) continue
      if (typeof event?.time === 'number') lastAnchorDay = localDayString(event.time, formatter)
      break
    }

    return { resolved: true, firstDay, lastAnchorDay, compactions }
  } catch {
    return { resolved: false, compactions: 0 }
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

  /**
   * 每会话的注入状态：签名（上一轮）+ 压缩计数（session/event 增量维护）。
   * 以 Session 对象为键的弱引用：条目随会话对象被回收而消失，不会按历史 agent
   * 数量无限累积（子代理尤其会放大这一点）。同 ID 重新恢复会构造新的 Session，
   * 自然重新初始化状态。
   */
  const states = new WeakMap()

  /** 同一 Session 正在进行的读取 Promise：异步 readEvents 期间避免并发轮次重复读。 */
  const loadingFacts = new WeakMap()
  const loadFacts = (session) => {
    const existing = loadingFacts.get(session)
    if (existing !== undefined) return existing
    const task = readSessionFacts(session, formatter, ownAnchor)
      .catch(() => ({ resolved: false, compactions: 0 }))
      .finally(() => {
        loadingFacts.delete(session)
      })
    loadingFacts.set(session, task)
    return task
  }

  const ownAnchor = (event) => {
    const message = event?.data?.message ?? event?.data
    return isAnchorMessage(message)
  }

  // 事件回调承担两件事：压缩计数缓存，以及「候选锚点是否真的进入日志」的确认。
  // 确认必须是 post-commit：pre-step 返回决策后宿主还要做请求准备，失败则消息
  // 不会落 user/message——签名若提前推进，下一轮就漏掉了该重试的跨日/压缩说明。
  ctx.on('session/event', (session, event) => {
    if (event === null || typeof event !== 'object') return
    if (session === null || typeof session !== 'object') return
    const state = states.get(session)
    if (state === undefined) return

    if (event.type === 'user/message') {
      const message = event.data?.message ?? event.data
      const pending = state.pending
      if (pending !== undefined && message?.id === pending.id) {
        // 候选确实提交了：用候选保存的计数提升为已确认签名，不读实时值
        // （否则会吞掉请求准备期间新发生的压缩变化）。
        state.hasInjected = true
        state.lastToday = pending.today
        state.lastCompactions = pending.compactions
        // 携带候选时刻的「计数是否可信」：降级锚点提交时计数是占位零值，
        // 之后恢复出历史压缩必须用历史措辞补报，不能拿零值做差量。
        state.lastCompactionsKnown = pending.compactionsKnown
        state.lastFirstDay = state.firstDay
        state.lastAnchorDay = pending.today
        state.pending = undefined
      }
      return
    }

    if (event.type === 'compaction/end' && event.data?.error === undefined) {
      state.compactions += 1
    }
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

    // 每轮只采样一次时钟：锚点时间、状态日期、跨度都必须出自同一时刻，
    // 否则恰好跨午夜时会出现「锚点 12-31 / 今天已是 01-01」。
    const now = new Date()

    const session =
      payload.agent?.session !== null && typeof payload.agent?.session === 'object'
        ? payload.agent.session
        : undefined
    let state = session === undefined ? undefined : states.get(session)
    if (state === undefined && session !== undefined) {
      // 新进程视角：从日志恢复「首日 + 最近锚点日期 + 历史压缩次数」，
      // 避免重启后首个轮次丢失跨日/压缩信号。整份快照只读这一次。
      const facts = await loadFacts(session)
      // 并发防护：await 期间别的轮次可能已经建立了 state 并确认了签名——
      // 那时不能整体覆盖，只能补齐未恢复的事实。
      const existing = states.get(session)
      if (existing !== undefined) {
        if (!existing.factsResolved && facts.resolved) {
          existing.firstDay = facts.firstDay
          existing.lastAnchorDay = facts.lastAnchorDay
          existing.compactions = facts.compactions
          existing.factsResolved = true
        }
        state = existing
      } else {
        state = {
          lastToday: undefined,
          lastCompactions: 0,
          lastCompactionsKnown: facts.resolved, // 未恢复成功时计数是占位零值，不可作差量基准
          lastFirstDay: undefined,
          lastAnchorDay: facts.lastAnchorDay,
          compactions: facts.compactions,
          firstDay: facts.firstDay,
          // 读取失败不算「历史为空」：留着重试，别把一次异常永久缓存成无首日。
          factsResolved: facts.resolved,
          hasInjected: false,
          pending: undefined,
        }
        states.set(session, state)
      }
    } else if (state !== undefined && !state.factsResolved) {
      // 上一轮读取失败过：本轮重试一次（同轮不重试，避免一次失败读两遍）。
      // 恢复必须应用**全部**事实——首日、最近锚点日期、历史压缩次数——缺一项
      // 都会让跨日/压缩说明永久丢失（标记成功后不再重试）。
      const facts = await loadFacts(session)
      if (facts.resolved) {
        state.firstDay = facts.firstDay
        state.lastAnchorDay = facts.lastAnchorDay
        // 压缩总数从完整快照**覆盖**，不累加：监听期间收到并已计入的结束事件
        // 本就包含在这份快照里，再累加会重复统计。
        state.compactions = facts.compactions
        state.factsResolved = true
        // 注意：这里只恢复事实，不动 hasInjected/lastToday/lastCompactions——
        // 「事实读到」不等于「锚点已提交」，已确认签名必须原样保留。
      }
    }

    let today
    let statusNote
    try {
      today = localDayString(now.getTime(), formatter)
      statusNote = buildStatusNote({
        today,
        previous: state?.hasInjected
          ? {
              today: state.lastToday,
              compactions: state.lastCompactions,
              firstDay: state.lastFirstDay,
              compactionsKnown: state.lastCompactionsKnown,
            }
          : undefined,
        lastAnchorDay: state?.lastAnchorDay,
        firstDay: state?.firstDay,
        compactions: state?.compactions ?? 0,
      })
    } catch (error) {
      // 状态说明故障不阻断常规锚点。
      ctx.logger?.warn?.(`time-feeling: status note skipped: ${String(error)}`)
      statusNote = undefined
      today = today ?? localDayString(now.getTime(), formatter)
    }

    try {
      const anchorText = buildAnchorText({
        time: formatIsoTimestamp(now, formatter),
        zone: zoneLabel,
        template: options.template,
        note: statusNote === undefined ? options.note : `${options.note ?? ''}${options.note === undefined ? '' : '\n'}${statusNote}`,
      })
      const anchor = createAnchorMessage(anchorText)
      if (state !== undefined) {
        // 只登记候选，不推进已确认签名：等 session/event 看到这条 id 落盘再提升。
        // 宿主在返回决策后仍可能因请求准备失败而不提交该消息。
        state.pending = {
          id: anchor.id,
          today,
          compactions: state.compactions,
          compactionsKnown: state.factsResolved,
        }
      }
      return { ...decision, messages: [...messages, anchor] }
    } catch (error) {
      // 锚点故障绝不能拖垮轮次本身：放弃本次注入即可。
      ctx.logger?.warn?.(`time-feeling: skipped anchor injection: ${String(error)}`)
      return decision
    }
  })
}
