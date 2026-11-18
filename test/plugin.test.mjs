import test from 'node:test'
import assert from 'node:assert/strict'

import { apply } from '../index.js'

const ISO_SHAPE = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}/

const userMessage = (text) => ({
  id: `user-${text}`,
  role: 'user',
  content: [{ type: 'text', text }],
  source: { kind: 'user' },
})

const enter = (messages, extra = {}) => ({ kind: 'enter', messages, ...extra })

/** 最小假上下文：只记录注册的监听器并驱动一次 pre-step waterfall。 */
function harness(config) {
  const listeners = []
  const ctx = {
    on(event, listener) {
      listeners.push({ event, listener })
      return () => {}
    },
    logger: { warn() {} },
  }
  apply(ctx, config)
  return {
    listeners,
    async run(payload, decision) {
      const entry = listeners.find((item) => item.event === 'agent/pre-step')
      if (entry === undefined) return decision
      return entry.listener(payload, async () => decision)
    },
  }
}

const basePayload = (step, turn = 1) => ({
  step,
  turn,
  signal: { aborted: false },
})

test('轮次首个 step 恰好注入一条锚点，追加在末尾', async () => {
  const { run } = harness({})
  const decision = await run(basePayload(1), enter([userMessage('你好')], { startsRequestSeries: true }))
  assert.equal(decision.kind, 'enter')
  assert.equal(decision.messages.length, 2)
  const anchor = decision.messages[1]
  assert.equal(anchor.role, 'user')
  assert.equal(anchor.source.kind, 'time-feeling')
  assert.ok(anchor.content[0].text.startsWith('[时间锚点]'))
  assert.match(anchor.content[0].text, ISO_SHAPE)
  assert.ok(anchor.content[0].text.includes('本地时区'))
  // 保留决策上的其它字段（如 startsRequestSeries），不越权删除。
  assert.equal(decision.startsRequestSeries, true)
})

test('轮内后续 step 原样放行，不重复注入', async () => {
  const { run } = harness({})
  const decision = enter([userMessage('继续')])
  const result = await run(basePayload(2), decision)
  assert.equal(result, decision)
})

test('同一轮内多个 step 合计只有首步一条锚点', async () => {
  const { run } = harness({})
  const first = await run(basePayload(1), enter([userMessage('第一步')]))
  const anchorCount = first.messages.filter((m) => m.source?.kind === 'time-feeling').length
  assert.equal(anchorCount, 1)
  for (const step of [2, 3, 4]) {
    const later = await run(basePayload(step), enter([userMessage(`第${step}步`)]))
    assert.equal(later.messages.filter((m) => m.source?.kind === 'time-feeling').length, 0)
  }
  // 下一个轮次的首步重新注入：每轮各一条。
  const nextTurn = await run(basePayload(1, 2), enter([userMessage('下一轮')]))
  assert.equal(nextTurn.messages.filter((m) => m.source?.kind === 'time-feeling').length, 1)
})

test('决策被拒绝时不注入', async () => {
  const { run } = harness({})
  const rejected = { kind: 'reject' }
  const result = await run(basePayload(1), rejected)
  assert.equal(result, rejected)
})

test('轮次已中止时不注入', async () => {
  const { run } = harness({})
  const decision = enter([userMessage('x')])
  const result = await run({ step: 1, turn: 1, signal: { aborted: true } }, decision)
  assert.equal(result, decision)
})

test('本轮没有任何模型可见输入时不注入（不制造空请求）', async () => {
  const { run } = harness({})
  const decision = enter([])
  const result = await run(basePayload(1), decision)
  assert.equal(result, decision)
})

test('同批消息里已有锚点时不叠加（兜底防重复）', async () => {
  const { run } = harness({})
  const existing = {
    id: 'anchor-existing',
    role: 'user',
    content: [{ type: 'text', text: '[时间锚点] 已有' }],
    source: { kind: 'time-feeling', form: 'anchor' },
  }
  const decision = enter([existing, userMessage('你好')])
  const result = await run(basePayload(1), decision)
  assert.equal(result.messages.length, 2)
})

test('enabled=false 时不注册任何监听', () => {
  const { listeners } = harness({ enabled: false })
  assert.equal(listeners.length, 0)
})

test('显式时区配置生效', async () => {
  const { run } = harness({ timeZone: 'Asia/Shanghai' })
  const decision = await run(basePayload(1), enter([userMessage('你好')]))
  const text = decision.messages[1].content[0].text
  assert.ok(text.includes('+08:00'), text)
  assert.ok(text.includes('Asia/Shanghai 时区'), text)
})

test('自定义模板与追加说明生效', async () => {
  const { run } = harness({ template: '现在是 {time}。', note: '补充一句。' })
  const decision = await run(basePayload(1), enter([userMessage('你好')]))
  const text = decision.messages[1].content[0].text
  assert.ok(text.startsWith('现在是 '))
  assert.ok(text.includes('补充一句。'))
})

test('非法配置在激活期抛错', () => {
  assert.throws(() => harness({ enabled: 'yes' }), TypeError)
  assert.throws(() => harness({ timeZone: 'Mars/Olympus' }), TypeError)
  assert.throws(() => harness({ template: '没有占位符' }), TypeError)
  assert.throws(() => harness([]), TypeError)
})

test('未声明 enabled 时默认启用', () => {
  const { listeners } = harness({})
  assert.deepEqual(
    listeners.map((item) => item.event).sort(),
    ['agent/pre-step', 'session/event'],
  )
})

test('压缩事件后，下一轮首步同时补注时间线锚点与常规锚点', async () => {
  const { listeners, run } = harness({})
  const sessionFeed = listeners.find((item) => item.event === 'session/event')
  assert.ok(sessionFeed, '应注册 session/event 监听')
  // 2026-11-10 11:27:44 +08:00
  const lastCompaction = Date.UTC(2026, 10, 10, 3, 27, 44)
  sessionFeed.listener({ id: 's1' }, { type: 'compaction/end', time: lastCompaction })

  // 会话首事件：2026-10-23 21:13:47 +08:00
  const firstStart = Date.UTC(2026, 9, 23, 13, 13, 47)
  const agent = { id: 's1', session: { snapshotEvents: () => [{ time: firstStart }] } }
  const decision = await run({ ...basePayload(1), agent }, enter([userMessage('继续')]))

  assert.equal(decision.messages.length, 3)
  const timeline = decision.messages[1]
  assert.equal(timeline.source.kind, 'time-feeling')
  assert.equal(timeline.source.form, 'timeline')
  const timelineText = timeline.content[0].text
  assert.ok(timelineText.startsWith('[时间线锚点]'), timelineText)
  assert.ok(timelineText.includes('自 2026-10-23'))
  // 跨度相对「今天」动态计算：用独立算术得出期望值，避免测试绑死运行日期。
  const now = new Date()
  const todayUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())
  const expectedSpan = Math.round((todayUtc - Date.UTC(2026, 9, 23)) / 86_400_000) + 1
  assert.ok(timelineText.includes(`${expectedSpan} 个自然日`), timelineText)
  assert.ok(timelineText.includes('1 次上下文压缩'))
  assert.ok(timelineText.includes('2026-11-10T11:27:44+08:00'))
  assert.equal(decision.messages[2].source.form, 'anchor')
})

test('时间线锚点只补注一次', async () => {
  const { listeners, run } = harness({})
  const sessionFeed = listeners.find((item) => item.event === 'session/event')
  sessionFeed.listener({ id: 's1' }, { type: 'compaction/end', time: Date.now() })
  const agent = { id: 's1' }
  const first = await run({ ...basePayload(1), agent }, enter([userMessage('第一轮')]))
  assert.equal(first.messages.length, 3)
  const second = await run({ ...basePayload(1), agent }, enter([userMessage('第二轮')]))
  assert.equal(second.messages.length, 2)
})

test('snapshotEvents 不可用时时间线锚点降级', async () => {
  const { listeners, run } = harness({})
  const sessionFeed = listeners.find((item) => item.event === 'session/event')
  sessionFeed.listener({ id: 's2' }, { type: 'compaction/end', time: Date.now() })
  const agent = {
    id: 's2',
    session: {
      snapshotEvents() {
        throw new Error('boom')
      },
    },
  }
  const decision = await run({ ...basePayload(1), agent }, enter([userMessage('你好')]))
  assert.equal(decision.messages.length, 3)
  const text = decision.messages[1].content[0].text
  assert.ok(text.startsWith('[时间线锚点]'))
  assert.ok(text.includes('1 次上下文压缩'))
  assert.ok(!text.includes('本会话自'))
})

test('非压缩类会话事件不触发补注', async () => {
  const { listeners, run } = harness({})
  const sessionFeed = listeners.find((item) => item.event === 'session/event')
  sessionFeed.listener({ id: 's3' }, { type: 'compaction/prune', time: Date.now() })
  sessionFeed.listener({ id: 's3' }, { type: 'turn/start', time: Date.now() })
  const decision = await run(
    { ...basePayload(1), agent: { id: 's3' } },
    enter([userMessage('你好')]),
  )
  assert.equal(decision.messages.length, 2)
})
