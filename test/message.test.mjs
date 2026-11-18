import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ANCHOR_PREFIX,
  ANCHOR_SOURCE_KIND,
  TIMELINE_PREFIX,
  buildAnchorText,
  buildTimelineText,
  createAnchorMessage,
  isAnchorMessage,
} from '../lib/message.js'

const TIME = '2026-10-25T12:13:49+08:00'

test('默认文本带前缀、时间与本地时区标注（两行精简版）', () => {
  const text = buildAnchorText({ time: TIME, zone: '本地时区' })
  assert.ok(text.startsWith(ANCHOR_PREFIX))
  assert.ok(text.includes(TIME))
  assert.ok(text.includes('本地时区'))
  assert.ok(text.includes('相对时间'))
  // 精简后不再有来源行与例句。
  assert.ok(!text.includes('无需回复'))
  assert.ok(!text.includes('“昨天”'))
  assert.equal(text.split('\n').length, 2)
})

test('显式时区标签替换 {zone}', () => {
  const text = buildAnchorText({ time: TIME, zone: 'Asia/Shanghai 时区' })
  assert.ok(text.includes('Asia/Shanghai 时区'))
  assert.ok(!text.includes('{zone}'))
})

test('自定义模板与追加说明', () => {
  const text = buildAnchorText({
    time: TIME,
    zone: '本地时区',
    template: '现在时间是 {time}。',
    note: '补充提示。',
  })
  assert.equal(text, `现在时间是 ${TIME}。\n补充提示。`)
})

test('缺少时间或时区标签时抛错', () => {
  assert.throws(() => buildAnchorText({ time: '', zone: '本地时区' }), TypeError)
  assert.throws(() => buildAnchorText({ time: TIME, zone: '' }), TypeError)
})

test('锚点消息的形状：user 角色、单条文本块、出处标记、唯一 id', () => {
  const first = createAnchorMessage(buildAnchorText({ time: TIME, zone: '本地时区' }))
  const second = createAnchorMessage(buildAnchorText({ time: TIME, zone: '本地时区' }))
  assert.equal(first.role, 'user')
  assert.equal(first.source.kind, ANCHOR_SOURCE_KIND)
  assert.equal(first.content.length, 1)
  assert.equal(first.content[0].type, 'text')
  assert.ok(first.content[0].text.startsWith(ANCHOR_PREFIX))
  assert.notEqual(first.id, second.id)
  assert.ok(Object.isFrozen(first))
})

test('自识别：出处标记命中', () => {
  assert.equal(isAnchorMessage(createAnchorMessage('x')), true)
})

test('自识别：前缀文本兜底命中（无出处标记时）', () => {
  const message = {
    id: 'm1',
    role: 'user',
    content: [{ type: 'text', text: `${ANCHOR_PREFIX} 手工构造` }],
    source: { kind: 'user' },
  }
  assert.equal(isAnchorMessage(message), true)
})

test('自识别：普通用户消息、助手消息、无效值都不命中', () => {
  assert.equal(
    isAnchorMessage({ id: 'm2', role: 'user', content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } }),
    false,
  )
  assert.equal(
    isAnchorMessage({ id: 'm3', role: 'assistant', content: [{ type: 'text', text: ANCHOR_PREFIX }], source: { kind: 'model' } }),
    false,
  )
  assert.equal(isAnchorMessage(null), false)
  assert.equal(isAnchorMessage(undefined), false)
  assert.equal(isAnchorMessage({ role: 'user', content: [] }), false)
})

test('时间线锚点：带首日与跨度', () => {
  const text = buildTimelineText({
    firstDay: '2026-10-23',
    daySpan: 19,
    compactionCount: 11,
    lastCompaction: TIME,
  })
  assert.ok(text.startsWith(TIMELINE_PREFIX))
  assert.ok(text.includes('自 2026-10-23'))
  assert.ok(text.includes('19 个自然日'))
  assert.ok(text.includes('11 次上下文压缩'))
  assert.ok(text.includes(TIME))
  assert.ok(text.includes('不要合并为同一天'))
})

test('时间线锚点：首日不可知时降级', () => {
  const text = buildTimelineText({
    firstDay: undefined,
    daySpan: undefined,
    compactionCount: 1,
    lastCompaction: TIME,
  })
  assert.ok(text.startsWith(TIMELINE_PREFIX))
  assert.ok(!text.includes('本会话自'))
  assert.ok(text.includes('1 次上下文压缩'))
})

test('时间线锚点：跨度不足两天时不提自然日', () => {
  const text = buildTimelineText({
    firstDay: '2026-11-10',
    daySpan: 1,
    compactionCount: 2,
    lastCompaction: TIME,
  })
  assert.ok(text.includes('自 2026-11-10'))
  assert.ok(!text.includes('自然日'))
})

test('时间线锚点：非法次数或时间戳抛错', () => {
  assert.throws(() => buildTimelineText({ compactionCount: 0, lastCompaction: TIME }), TypeError)
  assert.throws(() => buildTimelineText({ compactionCount: 1, lastCompaction: '' }), TypeError)
})

test('消息 form：timeline 子类型可构造且被自识别命中', () => {
  const message = createAnchorMessage('时间线', 'timeline')
  assert.equal(message.source.kind, ANCHOR_SOURCE_KIND)
  assert.equal(message.source.form, 'timeline')
  assert.equal(isAnchorMessage(message), true)
  assert.throws(() => createAnchorMessage('x', 'bogus'), TypeError)
})
