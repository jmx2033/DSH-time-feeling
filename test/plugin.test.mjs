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
    feed(event) {
      const entry = listeners.find((item) => item.event === 'session/event')
      entry?.listener({ id: event.sessionId }, event)
    },
  }
}

const basePayload = (step, turn = 1, agent = undefined) => ({
  step,
  turn,
  signal: { aborted: false },
  agent,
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
  // 保留决策上的其它字段（如 startsRequestSeries），不越权删除。
  assert.equal(decision.startsRequestSeries, true)
})

test('首轮无历史锚点：纯两行锚点，无状态说明', async () => {
  const { run } = harness({})
  const agent = { id: 'fresh', session: { snapshotEvents: () => [] } }
  const decision = await run(basePayload(1, 1, agent), enter([userMessage('你好')]))
  const text = decision.messages[1].content[0].text
  assert.equal(text.split('\n').length, 2)
  assert.ok(!text.includes('今天已是'))
  assert.ok(!text.includes('压缩'))
})

test('重启恢复：日志里最近锚点是昨天 → 首轮带跨日说明', async () => {
  const { run } = harness({})
  const now = new Date()
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  const yesterdayMs = Date.now() - 86_400_000
  const yd = new Date(yesterdayMs)
  const yesterday = `${yd.getFullYear()}-${String(yd.getMonth() + 1).padStart(2, '0')}-${String(yd.getDate()).padStart(2, '0')}`
  const agent = {
    id: 'resumed',
    session: {
      snapshotEvents: () => [
        { type: 'turn/start', time: yesterdayMs, data: { turn: 1 } },
        { type: 'user/message', time: yesterdayMs, data: { id: 'a1', role: 'user', content: [{ type: 'text', text: '昨天的消息' }], source: { kind: 'user' } } },
        { type: 'user/message', time: yesterdayMs, data: { id: 'a2', role: 'user', content: [{ type: 'text', text: `[时间锚点] 昨日锚点 ${today === yesterday ? '占位' : ''}` }], source: { kind: 'time-feeling', form: 'anchor' } } },
        { type: 'compaction/end', time: yesterdayMs },
      ],
    },
  }
  const decision = await run(basePayload(1, 2, agent), enter([userMessage('继续')]))
  const text = decision.messages[1].content[0].text
  if (today !== yesterday) {
    assert.ok(text.includes(`今天已是 ${today}`), text)
    assert.ok(text.includes(`最近一条锚点在 ${yesterday}`), text)
  }
  assert.ok(text.includes('压缩'), text)
})

test('同日连续轮次：第二条起仍是纯两行锚点', async () => {
  const { run } = harness({})
  const agent = { id: 'same-day', session: { snapshotEvents: () => [] } }
  const first = await run(basePayload(1, 1, agent), enter([userMessage('第一轮')]))
  assert.equal(first.messages[1].content[0].text.split('\n').length, 2)
  const second = await run(basePayload(1, 2, agent), enter([userMessage('第二轮')]))
  assert.equal(second.messages[1].content[0].text.split('\n').length, 2)
})

test('轮内后续 step 原样放行，不重复注入', async () => {
  const { run } = harness({})
  const decision = enter([userMessage('继续')])
  const result = await run(basePayload(2), decision)
  assert.equal(result, decision)
})

test('决策被拒绝、轮次中止、空输入时都不注入', async () => {
  const { run } = harness({})
  const rejected = { kind: 'reject' }
  assert.equal(await run(basePayload(1), rejected), rejected)
  const decision = enter([userMessage('x')])
  assert.equal(await run({ step: 1, turn: 1, signal: { aborted: true } }, decision), decision)
  const empty = enter([])
  assert.equal(await run(basePayload(1), empty), empty)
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

test('非法配置在激活期抛错', () => {
  assert.throws(() => harness({ enabled: 'yes' }), TypeError)
  assert.throws(() => harness({ timeZone: 'Mars/Olympus' }), TypeError)
  assert.throws(() => harness({ template: '没有占位符' }), TypeError)
  assert.throws(() => harness([]), TypeError)
})

test('压缩计数经 session/event 增量维护，签名变化后附加压缩说明', async () => {
  const { run, feed } = harness({})
  const agent = { id: 'compacted', session: { snapshotEvents: () => [] } }
  const first = await run(basePayload(1, 1, agent), enter([userMessage('第一轮')]))
  assert.ok(!first.messages[1].content[0].text.includes('压缩'))
  feed({ sessionId: 'compacted', type: 'compaction/end', time: Date.now() })
  const second = await run(basePayload(1, 2, agent), enter([userMessage('第二轮')]))
  const text = second.messages[1].content[0].text
  assert.ok(text.includes('已被压缩 1 次'), text)
  // 第三轮（无新压缩）回到纯两行。
  const third = await run(basePayload(1, 3, agent), enter([userMessage('第三轮')]))
  assert.ok(!third.messages[1].content[0].text.includes('压缩'))
})
