/**
 * 时间状态签名与变化说明（纯函数）。
 *
 * v0.3.0 把 v0.2.0 的「压缩后补注」收敛为一个统一机制：每轮首步计算当前
 * 时间状态签名 { 今天, 压缩计数 }，与上一轮注入时记录的签名对比——签名
 * 没变就没有新信息，照常注入两行锚点；签名变了才附加状态说明。跨日、
 * 跨周、resume 长间隔、上下文压缩全部被「签名变化」覆盖，不再逐场景
 * 加触发器。
 *
 * 措辞原则（2026-11-18 自检定稿）：
 *   - 只陈述自然日变更与归属约束，不断言「总结体系」的日界（daily-summary
 *     按 04:00 切分，凌晨轮次两边说法会不同）；
 *   - 对压缩历史不承诺可精确定位（摘要不记日期），只说「属于各自日期」。
 */

import { daySpan, isValidDay } from './time.js'

/**
 * 计算本轮应附加的状态变化说明。
 * @param {object} input
 * @param {string} input.today - 今天的本地日期 `YYYY-MM-DD`。
 * @param {{ today: string, compactions: number, firstDay?: string, compactionsKnown?: boolean } | undefined} input.previous - 上一轮注入时记录的签名；undefined 表示本进程首次为该会话注入。compactionsKnown=false 表示该签名里的计数是「历史未知时的占位零值」，补报时必须用历史措辞而非差量。
 * @param {string | undefined} input.lastAnchorDay - 日志中最近一条锚点的日期；找不到时为 undefined。
 * @param {string | undefined} input.firstDay - 会话首条事件的日期；不可知时为 undefined。
 * @param {number} input.compactions - 本次运行期间该会话累计压缩次数。
 * @returns {string | undefined} 附加在锚点后的说明；状态无变化时 undefined。
 */
export function buildStatusNote({ today, previous, lastAnchorDay, firstDay, compactions }) {
  if (!isValidDay(today)) {
    throw new TypeError(`time-feeling: buildStatusNote needs a real YYYY-MM-DD today, got ${JSON.stringify(today)}`)
  }
  if (!Number.isInteger(compactions) || compactions < 0) {
    throw new TypeError('time-feeling: buildStatusNote needs a non-negative compaction count')
  }
  if (previous !== undefined) {
    if (typeof previous !== 'object' || !isValidDay(previous.today ?? '') || !Number.isInteger(previous.compactions)) {
      throw new TypeError('time-feeling: previous signature must be { today, compactions }')
    }
  }

  const firstInject = previous === undefined
  const notes = []

  // 日期基准变化。区分方向：向前跨日才有「更早的都归属各自日期」这层含义；
  // 日期回退（时钟校时、时区调整）若沿用同一句式，会把比今天更晚的那天也
  // 说成「更早」，给出错误归属。
  const baselineDay = firstInject ? lastAnchorDay : previous.today
  const shift = baselineDay === undefined ? 0 : (daySpan(baselineDay, today) ?? 0)

  if (shift > 0) {
    notes.push(
      `今天已是 ${today}：最近一条锚点在 ${baselineDay}，` +
        '那一天及更早的事件请归属到各自日期，不要并入今天。',
    )
  } else if (shift < 0) {
    notes.push(
      `时间基准日期由 ${baselineDay} 回退到 ${today}（可能有时钟或时区调整）：` +
        '此前事件的日期以各自锚点为准，不要按今天反推。',
    )
  }

  // 压缩：早期轮次的原始消息（连同其锚点）已由不记录日期的摘要替代。
  // previous.compactionsKnown=false 表示上一签名里的计数是历史未知时的占位值，
  // 此时恢复出的压缩都发生在那条降级锚点之前，必须用历史措辞补报——
  // 拿占位零值做差量会误称「自上一条锚点以来压缩 N 次」。
  const previousCountKnown = !firstInject && previous.compactionsKnown !== false
  if (!firstInject && previousCountKnown && compactions > previous.compactions) {
    notes.push(
      `自上一条锚点以来上下文已被压缩 ${compactions - previous.compactions} 次：` +
        '早期轮次的原始消息已由不记录日期的摘要替代。',
    )
  } else if ((firstInject || !previousCountKnown) && compactions > 0) {
    notes.push(
      `会话历史已记录 ${compactions} 次上下文压缩：` +
        '早期轮次的原始消息可能已由不记录日期的摘要替代。',
    )
  }

  // 跨度：只要这一轮会附加任何说明，就把「段」一并讲完整。压缩同样会吞掉
  // 早先的日期说明，所以同日压缩也必须重申首日，否则日期事实随摘要一起丢失。
  // 首日「刚解析出来」本身也算新信息（例如上一轮快照读取失败、本轮才拿到），
  // 否则这次唯一的声明机会会被「签名无变化」吞掉。
  const firstDayAppeared = firstDay !== undefined && firstDay !== previous?.firstDay
  if (
    (firstInject || shift !== 0 || notes.length > 0 || firstDayAppeared) &&
    firstDay !== undefined &&
    firstDay !== today
  ) {
    const span = (daySpan(firstDay, today) ?? 0) + 1
    if (span > 1) notes.push(`本会话自 ${firstDay} 起，已跨 ${span} 个自然日。`)
  }

  return notes.length > 0 ? notes.join('') : undefined
}
