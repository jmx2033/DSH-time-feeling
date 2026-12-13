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
 * @returns {object} 冻结的 `user` 消息，带稳定唯一 id 与出处标记。
 */
export function createAnchorMessage(text) {
  if (typeof text !== 'string' || text.length === 0) {
    throw new TypeError('time-feeling: createAnchorMessage needs non-empty text')
  }
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
    source: Object.freeze({ kind: ANCHOR_SOURCE_KIND, form: 'anchor' }),
  })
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
