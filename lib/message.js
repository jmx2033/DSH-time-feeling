/**
 * 锚点消息的构造与自识别（纯函数 + 一条消息工厂）。
 *
 * 锚点是一条普通的 `user` 角色消息：它随 `agent/pre-step` 的决策进入本轮首个
 * 模型请求，并由 agent loop 以 `user/message` 事件持久化进会话日志——满足
 * 「模型可见即已记录」不变量。`source.kind` 作为精确出处标记，前缀文本作为
 * 跨版本兜底识别。
 */

import { randomUUID } from 'node:crypto'

/** 模型可见文本前缀；改它等于改锚点语义，需同步 README 与测试。 */
export const ANCHOR_PREFIX = '[时间锚点]'

/** 时间线锚点前缀：上下文压缩后补注，标记摘要覆盖的历史跨度。 */
export const TIMELINE_PREFIX = '[时间线锚点]'

/** 锚点消息在 `source.kind` 中的出处标记。 */
export const ANCHOR_SOURCE_KIND = 'time-feeling'

/** 默认锚点文本；`{time}` 必填，`{zone}` 可缺省。两行精简版：省掉来源行与例句。 */
export const DEFAULT_TEMPLATE =
  '[时间锚点] 本轮对话的开始时刻：{time}（{zone}）。\n' +
  '请以此作为事件先后顺序的依据；相对时间表述请换算为该锚点的相对量。'

/**
 * 渲染模型可见的锚点文本。
 * @param {object} input
 * @param {string} input.time - 已格式化的时间戳。
 * @param {string} input.zone - 时区标签，如 `本地时区` 或 `Asia/Shanghai 时区`。
 * @param {string} [input.template] - 覆盖默认模板，须含 `{time}`。
 * @param {string} [input.note] - 追加在末行的自定义说明。
 * @returns {string} 锚点文本。
 */
export function buildAnchorText({ time, zone, template, note }) {
  if (typeof time !== 'string' || time.length === 0) {
    throw new TypeError('time-feeling: buildAnchorText needs a timestamp')
  }
  if (typeof zone !== 'string' || zone.length === 0) {
    throw new TypeError('time-feeling: buildAnchorText needs a zone label')
  }
  const body = (template ?? DEFAULT_TEMPLATE).replaceAll('{time}', time).replaceAll('{zone}', zone)
  if (typeof note === 'string' && note.length > 0) return `${body}\n${note}`
  return body
}

/**
 * 构造一条可进入 `agent/pre-step` 决策的锚点消息。
 * @param {string} text - 锚点文本。
 * @param {'anchor'|'timeline'} [form] - 出处子类型；常规锚点为 `anchor`。
 * @returns {object} 冻结的 `user` 消息，带稳定唯一 id 与出处标记。
 */
export function createAnchorMessage(text, form = 'anchor') {
  if (typeof text !== 'string' || text.length === 0) {
    throw new TypeError('time-feeling: createAnchorMessage needs non-empty text')
  }
  if (form !== 'anchor' && form !== 'timeline') {
    throw new TypeError(`time-feeling: unknown anchor form ${JSON.stringify(form)}`)
  }
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
    source: Object.freeze({ kind: ANCHOR_SOURCE_KIND, form }),
  })
}

/**
 * 渲染压缩后补注的时间线锚点文本。
 * @param {object} input
 * @param {string | undefined} input.firstDay - 会话首条事件的本地日期 `YYYY-MM-DD`；不可知时为 undefined。
 * @param {number | undefined} input.daySpan - 含首尾的自然日跨度；不可知时为 undefined。
 * @param {number} input.compactionCount - 本次启动以来该会话已发生的上下文压缩次数。
 * @param {string} input.lastCompaction - 最近一次压缩的本地时间戳。
 * @returns {string} 时间线锚点文本。
 */
export function buildTimelineText({ firstDay, daySpan, compactionCount, lastCompaction }) {
  if (!Number.isInteger(compactionCount) || compactionCount < 1) {
    throw new TypeError('time-feeling: buildTimelineText needs a positive compaction count')
  }
  if (typeof lastCompaction !== 'string' || lastCompaction.length === 0) {
    throw new TypeError('time-feeling: buildTimelineText needs the last compaction timestamp')
  }
  const opener =
    typeof firstDay === 'string' && firstDay.length > 0
      ? typeof daySpan === 'number' && Number.isFinite(daySpan) && daySpan > 1
        ? `${TIMELINE_PREFIX} 本会话自 ${firstDay} 起（跨 ${daySpan} 个自然日），本次启动以来已发生 ${compactionCount} 次上下文压缩，最近一次在 ${lastCompaction}。`
        : `${TIMELINE_PREFIX} 本会话自 ${firstDay} 起，本次启动以来已发生 ${compactionCount} 次上下文压缩，最近一次在 ${lastCompaction}。`
      : `${TIMELINE_PREFIX} 本次启动以来已发生 ${compactionCount} 次上下文压缩，最近一次在 ${lastCompaction}。`
  return (
    `${opener}\n` +
    '压缩摘要按“Turn N”组织且不记录日期：摘要中的历史并非都发生在今天或昨天，跨日事件不要合并为同一天；需要早期事件的确切日期时请向用户确认，不要推断。\n' +
    '本消息由 time-feeling 插件在上下文压缩后补注，无需回复。'
  )
}

/**
 * 判断一条消息是否为本插件的锚点（出处标记优先，前缀文本兜底）。
 * @param {unknown} message - 待检查消息。
 * @returns {boolean} 是否为锚点。
 */
export function isAnchorMessage(message) {
  if (message === null || typeof message !== 'object') return false
  if (message.role !== 'user') return false
  const source = message.source
  if (source !== null && typeof source === 'object' && source.kind === ANCHOR_SOURCE_KIND) {
    return true
  }
  const content = message.content
  if (!Array.isArray(content) || content.length === 0) return false
  const block = content[0]
  return (
    block !== null &&
    typeof block === 'object' &&
    block.type === 'text' &&
    typeof block.text === 'string' &&
    block.text.startsWith(ANCHOR_PREFIX)
  )
}
