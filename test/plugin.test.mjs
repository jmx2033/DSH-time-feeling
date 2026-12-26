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

/**
 * 固定测试时钟与显示时区：两者一起固定，断言才不依赖运行机器的时区与真实日期。
 * 否则在午夜边界或 DST 切换日，夹具与插件可能取到不同日期（甚至静默跳过断言）。
 */
const TZ = 'Asia/Shanghai'
const FIXED_NOW = Date.parse('2026-11-24T10:00:00+08:00')
const TODAY = '2026-11-24'
const YESTERDAY = '2026-11-23'

/** 冻结 Date 到 FIXED_NOW，测试结束自动恢复。 */
function freezeClock(t) {
  t.mock.timers.enable({ apis: ['Date'], now: FIXED_NOW })
  t.after(() => t.mock.timers.reset())
}

/** 某日上海 10:00 的 epoch 毫秒（用 UTC 表达，不依赖宿主时区）。 */
const dayAt10 = (day) => {
  const [year, month, date] = day.split('-').map(Number)
  return Date.UTC(year, month - 1, date, 2, 0, 0)
}

const anchorEventAt = (day) => ({
  type: 'user/message',
  time: dayAt10(day),
  data: {
    id: `old-anchor-${day}`,
    role: 'user',
    content: [{ type: 'text', text: `[时间锚点] 旧锚点 ${day}` }],
    source: { kind: 'time-feeling', form: 'anchor' },
  },
})

/**
 * 最小假宿主：记录监听器、驱动 pre-step、并可模拟「消息真正落盘」与压缩事件。
 * `commit()` 是关键——签名只有在 post-commit 确认后才推进。
 */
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

  // 状态以 Session 对象为键，所以这里必须复用同一个对象，不能拿 id 字符串代替。
  let lastSession
  const emit = (event) => {
    if (lastSession === undefined) return
    listeners.find((item) => item.event === 'session/event')?.listener(lastSession, event)
  }

  return {
    listeners,
    async run(payload, decision) {
      lastSession = payload.agent?.session
      const entry = listeners.find((item) => item.event === 'agent/pre-step')
      if (entry === undefined) return decision
      return entry.listener(payload, async () => decision)
    },
    /** 模拟宿主把决策里的锚点写入 Session 日志（post-commit）。 */
    commit(decision) {
      const messages = decision?.messages
      if (!Array.isArray(messages) || messages.length === 0) return
      emit({ type: 'user/message', data: messages[messages.length - 1] })
    },
    /** 模拟一次压缩结束事件；failed=true 表示该次压缩失败。 */
    feedCompaction(failed = false) {
      emit({
        type: 'compaction/end',
        time: Date.now(),
        ...(failed ? { data: { error: 'compaction failed' } } : {}),
      })
    },
  }
}

const basePayload = (step, turn = 1, agent = undefined) => ({
  step,
  turn,
  signal: { aborted: false },
  agent,
})

const sessionWith = (days) => ({
  id: 'agent',
  session: { snapshotEvents: () => days.map(anchorEventAt) },
})

const anchorText = (decision) => decision.messages[decision.messages.length - 1].content[0].text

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
  assert.equal(decision.startsRequestSeries, true)
})

test('首轮无历史锚点：纯两行锚点，无状态说明', async () => {
  const { run } = harness({})
  const decision = await run(basePayload(1, 1, sessionWith([])), enter([userMessage('你好')]))
  const text = anchorText(decision)
  assert.equal(text.split('\n').length, 2)
  assert.ok(!text.includes('今天已是'))
  assert.ok(!text.includes('压缩'))
})

test('01-a：候选未提交时，下一轮仍带同样的跨日说明', async (t) => {
  freezeClock(t)
  const { run } = harness({ timeZone: TZ })
  const agent = sessionWith([YESTERDAY])
  const first = await run(basePayload(1, 1, agent), enter([userMessage('第一轮')]))
  assert.ok(anchorText(first).includes(`今天已是 ${TODAY}`), anchorText(first))
  // 不调用 commit：模拟宿主请求准备失败、消息未落盘。
  const second = await run(basePayload(1, 2, agent), enter([userMessage('第二轮')]))
  assert.ok(anchorText(second).includes(`今天已是 ${TODAY}`), anchorText(second))
})

test('01-b：提交确认后，下一轮回到常规两行', async (t) => {
  freezeClock(t)
  const { run, commit } = harness({ timeZone: TZ })
  const agent = sessionWith([YESTERDAY])
  const first = await run(basePayload(1, 1, agent), enter([userMessage('第一轮')]))
  assert.ok(anchorText(first).includes('今天已是'))
  commit(first)
  const second = await run(basePayload(1, 2, agent), enter([userMessage('第二轮')]))
  assert.equal(anchorText(second).split('\n').length, 2, anchorText(second))
})

test('01-c：候选生成后新增压缩，提交后下一轮仍能检测该压缩', async (t) => {
  freezeClock(t)
  const { run, commit, feedCompaction } = harness({ timeZone: TZ })
  const agent = sessionWith([TODAY])
  const first = await run(basePayload(1, 1, agent), enter([userMessage('第一轮')]))
  assert.ok(!anchorText(first).includes('压缩'))
  // 请求准备期间发生了一次压缩，随后候选才落盘。
  feedCompaction()
  commit(first)
  const second = await run(basePayload(1, 2, agent), enter([userMessage('第二轮')]))
  assert.ok(anchorText(second).includes('已被压缩 1 次'), anchorText(second))
})

test('同日连续轮次：提交后第二条起仍是纯两行锚点', async () => {
  const { run, commit } = harness({})
  const agent = sessionWith([])
  const first = await run(basePayload(1, 1, agent), enter([userMessage('第一轮')]))
  assert.equal(anchorText(first).split('\n').length, 2)
  commit(first)
  const second = await run(basePayload(1, 2, agent), enter([userMessage('第二轮')]))
  assert.equal(anchorText(second).split('\n').length, 2)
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
  const text = anchorText(decision)
  assert.ok(text.includes('+08:00'), text)
  assert.ok(text.includes('Asia/Shanghai 时区'), text)
})

test('非法配置在激活期抛错', () => {
  assert.throws(() => harness({ enabled: 'yes' }), TypeError)
  assert.throws(() => harness({ timeZone: 'Mars/Olympus' }), TypeError)
  assert.throws(() => harness({ template: '没有占位符' }), TypeError)
  assert.throws(() => harness([]), TypeError)
})

test('压缩计数增量维护：提交后下一轮出压缩说明，再下一轮回到两行', async () => {
  const { run, commit, feedCompaction } = harness({})
  const agent = sessionWith([])
  const first = await run(basePayload(1, 1, agent), enter([userMessage('第一轮')]))
  assert.ok(!anchorText(first).includes('压缩'))
  commit(first)
  feedCompaction()
  const second = await run(basePayload(1, 2, agent), enter([userMessage('第二轮')]))
  assert.ok(anchorText(second).includes('已被压缩 1 次'), anchorText(second))
  commit(second)
  const third = await run(basePayload(1, 3, agent), enter([userMessage('第三轮')]))
  assert.ok(!anchorText(third).includes('压缩'), anchorText(third))
})

test('03：失败的压缩不计入计数', async () => {
  const { run, commit, feedCompaction } = harness({})
  const agent = sessionWith([])
  const first = await run(basePayload(1, 1, agent), enter([userMessage('第一轮')]))
  commit(first)
  feedCompaction(true)
  const second = await run(basePayload(1, 2, agent), enter([userMessage('第二轮')]))
  assert.ok(!anchorText(second).includes('压缩'), anchorText(second))
})

test('05：状态按 Session 对象隔离，同 ID 的新 Session 重走恢复', async (t) => {
  freezeClock(t)
  const { run, commit } = harness({ timeZone: TZ })
  const sessionA = { id: 'same-id', snapshotEvents: () => [anchorEventAt(YESTERDAY)] }
  const sessionB = { id: 'same-id', snapshotEvents: () => [anchorEventAt(YESTERDAY)] }
  const a1 = await run(basePayload(1, 1, { id: 'same-id', session: sessionA }), enter([userMessage('A1')]))
  assert.ok(anchorText(a1).includes('今天已是'), anchorText(a1))
  commit(a1)
  // B 与 A 同 ID 但不是同一个 Session 对象：应重新从日志恢复，而不是继承 A 的签名。
  const b1 = await run(basePayload(1, 1, { id: 'same-id', session: sessionB }), enter([userMessage('B1')]))
  assert.ok(anchorText(b1).includes('今天已是'), anchorText(b1))
})

test('09：会话事实只读一次快照，稳定后不再全量扫日志', async (t) => {
  freezeClock(t)
  const { run, commit } = harness({ timeZone: TZ })
  let calls = 0
  const agent = {
    id: 'counted',
    session: {
      snapshotEvents: () => {
        calls += 1
        return [anchorEventAt(YESTERDAY)]
      },
    },
  }
  const first = await run(basePayload(1, 1, agent), enter([userMessage('第一轮')]))
  commit(first)
  const afterFirst = calls
  assert.equal(afterFirst, 1, `初始化应只读一次快照，实际 ${afterFirst} 次`)
  const second = await run(basePayload(1, 2, agent), enter([userMessage('第二轮')]))
  commit(second)
  await run(basePayload(1, 3, agent), enter([userMessage('第三轮')]))
  assert.equal(calls, afterFirst, `后续轮次不应再读快照，实际 ${calls} 次`)
})

test('09：快照读取失败不被缓存成「历史为空」，下一轮重试', async (t) => {
  freezeClock(t)
  const { run, commit } = harness({ timeZone: TZ })
  let attempt = 0
  const agent = {
    id: 'flaky',
    session: {
      snapshotEvents: () => {
        attempt += 1
        if (attempt === 1) throw new Error('snapshot unavailable')
        return [anchorEventAt('2026-11-20')]
      },
    },
  }
  const first = await run(basePayload(1, 1, agent), enter([userMessage('第一轮')]))
  assert.ok(!anchorText(first).includes('自然日'), anchorText(first))
  commit(first)
  const second = await run(basePayload(1, 2, agent), enter([userMessage('第二轮')]))
  assert.ok(anchorText(second).includes('本会话自 2026-11-20 起'), anchorText(second))
})

/** 昨日锚点 + N 次成功压缩的会话历史夹具（DST 安全，用固定 epoch）。 */
const historyWith = (compactionCount) => {
  const events = [anchorEventAt(YESTERDAY)]
  for (let index = 0; index < compactionCount; index += 1) {
    events.push({ type: 'compaction/end', time: dayAt10(YESTERDAY) + index * 1000 })
  }
  return events
}

/** 第一次快照抛错、之后返回完整历史。 */
const flakySession = (history, state) => ({
  id: 'r1',
  session: {
    snapshotEvents: () => {
      state.attempts += 1
      if (state.attempts === 1) throw new Error('snapshot unavailable')
      return history
    },
  },
})

test('R1-a：首次快照失败、候选未提交，恢复后含跨日与历史压缩说明', async (t) => {
  freezeClock(t)
  const { run } = harness({ timeZone: TZ })
  const state = { attempts: 0 }
  const agent = flakySession(historyWith(2), state)
  const first = await run(basePayload(1, 1, agent), enter([userMessage('第一轮')]))
  // 降级轮：既无跨度也无压缩说明（历史未知）。
  assert.ok(!anchorText(first).includes('压缩'), anchorText(first))
  // 不提交：模拟请求准备失败。
  const second = await run(basePayload(1, 2, agent), enter([userMessage('第二轮')]))
  const text = anchorText(second)
  assert.ok(text.includes(`今天已是 ${TODAY}`), text)
  assert.ok(text.includes('本会话自'), text)
  assert.ok(text.includes('会话历史已记录 2 次'), text)
  assert.ok(!text.includes('自上一条锚点以来'), text)
})

test('R1-b：降级候选已提交，恢复后用历史措辞补报，不误报为锚点后增量', async (t) => {
  freezeClock(t)
  const { run, commit } = harness({ timeZone: TZ })
  const state = { attempts: 0 }
  const agent = flakySession(historyWith(2), state)
  const first = await run(basePayload(1, 1, agent), enter([userMessage('第一轮')]))
  commit(first) // 降级锚点已落盘，签名里的计数是占位零值。
  const second = await run(basePayload(1, 2, agent), enter([userMessage('第二轮')]))
  const text = anchorText(second)
  // 这 2 次压缩发生在降级锚点之前，不能用「自锚点以来 2 次」的差量措辞。
  assert.ok(text.includes('会话历史已记录 2 次'), text)
  assert.ok(!text.includes('自上一条锚点以来'), text)
})

test('R1-c：恢复补报未提交，下一轮仍补报', async (t) => {
  freezeClock(t)
  const { run, commit } = harness({ timeZone: TZ })
  const state = { attempts: 0 }
  const agent = flakySession(historyWith(1), state)
  await run(basePayload(1, 1, agent), enter([userMessage('第一轮')])) // 失败降级
  const second = await run(basePayload(1, 2, agent), enter([userMessage('第二轮')]))
  assert.ok(anchorText(second).includes('会话历史已记录 1 次'), anchorText(second))
  // 补报轮未提交：下一轮必须仍带补报。
  const third = await run(basePayload(1, 3, agent), enter([userMessage('第三轮')]))
  assert.ok(anchorText(third).includes('会话历史已记录 1 次'), anchorText(third))
  // 提交补报后，才回到正常两行。
  commit(third)
  const fourth = await run(basePayload(1, 4, agent), enter([userMessage('第四轮')]))
  assert.equal(anchorText(fourth).split('\n').length, 2, anchorText(fourth))
})

test('R1-d：失败期间收到成功压缩，完整快照恢复后不重复计数', async (t) => {
  freezeClock(t)
  const { run, feedCompaction } = harness({ timeZone: TZ })
  const state = { attempts: 0 }
  // 快照里有 2 次历史压缩；失败期间监听又收到 1 次成功事件。
  const agent = flakySession(historyWith(2), state)
  const first = await run(basePayload(1, 1, agent), enter([userMessage('第一轮')]))
  feedCompaction() // 失败窗口内到达，state.compactions 由监听 +1（此时仍是占位基线）。
  const second = await run(basePayload(1, 2, agent), enter([userMessage('第二轮')]))
  const text = anchorText(second)
  // 恢复用快照覆盖计数，监听期间的那次已被快照包含，不能累加成 3。
  assert.ok(text.includes('会话历史已记录 2 次'), text)
  assert.ok(!text.includes('3 次'), text)
})

test('readEvents：优先用异步 readEvents，不调用已废弃的 snapshotEvents', async (t) => {
  freezeClock(t)
  const { run } = harness({ timeZone: TZ })
  let readEventsCalls = 0
  let snapshotCalls = 0
  const history = [anchorEventAt(YESTERDAY), { type: 'compaction/end', time: dayAt10(YESTERDAY) + 1 }]
  const agent = {
    id: 'modern',
    session: {
      readEvents: async () => {
        readEventsCalls += 1
        return history
      },
      snapshotEvents: () => {
        snapshotCalls += 1
        throw new Error('snapshotEvents must not be called')
      },
    },
  }
  const decision = await run(basePayload(1, 1, agent), enter([userMessage('继续')]))
  assert.equal(snapshotCalls, 0, '不应调用 snapshotEvents')
  assert.equal(readEventsCalls, 1)
  const text = anchorText(decision)
  assert.ok(text.includes(`今天已是 ${TODAY}`), text)
  assert.ok(text.includes('会话历史已记录 1 次'), text)
})

test('readEvents：宿主没有 readEvents 时回退 snapshotEvents', async (t) => {
  freezeClock(t)
  const { run } = harness({ timeZone: TZ })
  const agent = sessionWith([YESTERDAY])
  assert.equal(agent.session.readEvents, undefined)
  const decision = await run(basePayload(1, 1, agent), enter([userMessage('继续')]))
  assert.ok(anchorText(decision).includes(`今天已是 ${TODAY}`), anchorText(decision))
})

test('readEvents：并发 pre-step 共享同一次日志读取', async (t) => {
  freezeClock(t)
  const { run } = harness({ timeZone: TZ })
  let calls = 0
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const agent = {
    id: 'conc',
    session: {
      readEvents: async () => {
        calls += 1
        await gate
        return [anchorEventAt(YESTERDAY)]
      },
    },
  }
  const first = run(basePayload(1, 1, agent), enter([userMessage('甲')]))
  const second = run(basePayload(1, 1, agent), enter([userMessage('乙')]))
  release()
  const [a, b] = await Promise.all([first, second])
  assert.equal(calls, 1, `并发应只读一次日志，实际 ${calls} 次`)
  assert.equal(a.messages[a.messages.length - 1].role, 'user')
  assert.equal(b.messages[b.messages.length - 1].role, 'user')
})

test('readEvents：reject 时不污染轮次，留待下轮重试', async (t) => {
  freezeClock(t)
  const { run } = harness({ timeZone: TZ })
  let calls = 0
  const agent = {
    id: 'rejecting',
    session: {
      readEvents: async () => {
        calls += 1
        if (calls === 1) throw new Error('readEvents failed')
        return [anchorEventAt(YESTERDAY)]
      },
    },
  }
  const first = await run(basePayload(1, 1, agent), enter([userMessage('第一轮')]))
  assert.equal(first.messages.length, 2)
  assert.ok(!anchorText(first).includes('今天已是'))
  const second = await run(basePayload(1, 2, agent), enter([userMessage('第二轮')]))
  assert.ok(anchorText(second).includes(`今天已是 ${TODAY}`), anchorText(second))
})

test('03：恢复路径同样只数成功的压缩', async () => {
  const { run } = harness({})
  const agent = {
    id: 'agent',
    session: {
      snapshotEvents: () => [
        { type: 'compaction/end', time: Date.now() },
        { type: 'compaction/end', time: Date.now(), data: { error: 'boom' } },
        { type: 'compaction/end', time: Date.now() },
      ],
    },
  }
  const decision = await run(basePayload(1, 1, agent), enter([userMessage('继续')]))
  const text = anchorText(decision)
  assert.ok(text.includes('2 次'), text)
  assert.ok(!text.includes('3 次'), text)
})
