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

import { daySpan } from './time.js'

const DAY_SHAPE = /^\d{4}-\d{2}-\d{2}$/

/**
 * 计算本轮应附加的状态变化说明。
 * @param {object} input
 * @param {string} input.today - 今天的本地日期 `YYYY-MM-DD`。
 * @param {{ today: string, compactions: number } | undefined} input.previous - 上一轮注入时记录的签名；undefined 表示本进程首次为该会话注入。
 * @param {string | undefined} input.lastAnchorDay - 日志中最近一条锚点的日期；找不到时为 undefined。
 * @param {string | undefined} input.firstDay - 会话首条事件的日期；不可知时为 undefined。
 * @param {number} input.compactions - 本次运行期间该会话累计压缩次数。
 * @returns {string | undefined} 附加在锚点后的说明；状态无变化时 undefined。
 */
export function buildStatusNote({ today, previous, lastAnchorDay, firstDay, compactions }) {
  if (typeof today !== 'string' || !DAY_SHAPE.test(today)) {
    throw new TypeError(`time-feeling: buildStatusNote needs a YYYY-MM-DD today, got ${JSON.stringify(today)}`)
  }
  if (!Number.isInteger(compactions) || compactions < 0) {
    throw new TypeError('time-feeling: buildStatusNote needs a non-negative compaction count')
  }
  if (previous !== undefined) {
    if (typeof previous !== 'object' || !DAY_SHAPE.test(previous.today ?? '') || !Number.isInteger(previous.compactions)) {
      throw new TypeError('time-feeling: previous signature must be { today, compactions }')
    }
  }

  const firstInject = previous === undefined
  const dayChanged = !firstInject && previous.today !== today
  const notes = []

  // 跨日：上一轮注入在今天之外（含 resume 长间隔后的首轮）。
  if (dayChanged || (firstInject && lastAnchorDay !== undefined && lastAnchorDay !== today)) {
    notes.push(
      `今天已是 ${today}：最近一条锚点在 ${lastAnchorDay ?? '未知日期'}，` +
        '那一天及更早的事件请归属到各自日期，不要并入今天。',
    )
  }

  // 压缩：早期轮次的原始消息（连同其锚点）已由不记录日期的摘要替代。
  if (!firstInject && compactions > previous.compactions) {
    notes.push(
      `自上一条锚点以来上下文已被压缩 ${compactions - previous.compactions} 次：` +
        '早期轮次的原始消息已由不记录日期的摘要替代。',
    )
  } else if (firstInject && compactions > 0) {
    notes.push(
      `本次运行期间上下文已被压缩 ${compactions} 次：` +
        '早期轮次的原始消息可能已由不记录日期的摘要替代。',
    )
  }

  // 跨度：状态行出现时顺带声明会话首日，一次把「段」讲完整。
  if ((dayChanged || firstInject) && firstDay !== undefined && firstDay !== today) {
    const span = (daySpan(firstDay, today) ?? 0) + 1
    if (span > 1) notes.push(`本会话自 ${firstDay} 起，已跨 ${span} 个自然日。`)
  }

  return notes.length > 0 ? notes.join('') : undefined
}
