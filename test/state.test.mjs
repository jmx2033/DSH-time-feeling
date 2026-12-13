import test from 'node:test'
import assert from 'node:assert/strict'

import { buildStatusNote } from '../lib/state.js'

test('状态无变化：undefined（不附加说明）', () => {
  const note = buildStatusNote({
    today: '2026-11-23',
    previous: { today: '2026-11-23', compactions: 3, firstDay: '2026-11-20' },
    lastAnchorDay: '2026-11-23',
    firstDay: '2026-11-20',
    compactions: 3,
  })
  assert.equal(note, undefined)
})

test('进程内首次注入且日志已有昨日锚点：跨日说明 + 跨度', () => {
  const note = buildStatusNote({
    today: '2026-11-23',
    previous: undefined,
    lastAnchorDay: '2026-11-22',
    firstDay: '2026-11-20',
    compactions: 2,
  })
  assert.ok(note !== undefined)
  assert.ok(note.includes('今天已是 2026-11-23'))
  assert.ok(note.includes('最近一条锚点在 2026-11-22'))
  assert.ok(note.includes('已跨 4 个自然日'))
  // 首次注入时的计数来自日志恢复，是会话历史总量，不能说成「本次运行期间」。
  assert.ok(note.includes('会话历史已记录 2 次'), note)
  assert.ok(!note.includes('本次运行期间'), note)
  // 压缩信号在首次注入时用「可能」措辞（摘要是否已含这些轮次未知）。
  assert.ok(note.includes('可能已由不记录日期的摘要替代'))
})

test('进程内首次注入且无历史锚点：不报跨日', () => {
  const note = buildStatusNote({
    today: '2026-11-23',
    previous: undefined,
    lastAnchorDay: undefined,
    firstDay: '2026-11-23',
    compactions: 0,
  })
  assert.equal(note, undefined)
})

test('轮次间跨日：跨日说明 + 跨度，无压缩句', () => {
  const note = buildStatusNote({
    today: '2026-11-24',
    previous: { today: '2026-11-23', compactions: 1 },
    lastAnchorDay: '2026-11-23',
    firstDay: '2026-11-22',
    compactions: 1,
  })
  assert.ok(note.includes('今天已是 2026-11-24'))
  assert.ok(note.includes('最近一条锚点在 2026-11-23'))
  assert.ok(note.includes('已跨 3 个自然日'))
  assert.ok(!note.includes('压缩'))
})

test('同日发生压缩：压缩句 + 重申首日跨度（04 修复）', () => {
  const note = buildStatusNote({
    today: '2026-11-23',
    previous: { today: '2026-11-23', compactions: 0 },
    lastAnchorDay: '2026-11-23',
    firstDay: '2026-11-22',
    compactions: 2,
  })
  assert.ok(note.includes('已被压缩 2 次'))
  assert.ok(note.includes('不记录日期的摘要替代'))
  assert.ok(!note.includes('今天已是'))
  // 压缩会吞掉早先的日期说明，所以同日压缩也要重申跨度。
  assert.ok(note.includes('本会话自 2026-11-22 起'), note)
  assert.ok(note.includes('2 个自然日'), note)
})

test('04：同日压缩且首日更早时，跨度按首日算', () => {
  const note = buildStatusNote({
    today: '2026-12-13',
    previous: { today: '2026-12-13', compactions: 0 },
    lastAnchorDay: '2026-12-13',
    firstDay: '2026-10-23',
    compactions: 1,
  })
  assert.ok(note.includes('本会话自 2026-10-23 起'), note)
  assert.ok(note.includes('52 个自然日'), note)
})

test('04：当日新会话压缩，不虚构跨日也不虚构跨度', () => {
  const note = buildStatusNote({
    today: '2026-12-13',
    previous: { today: '2026-12-13', compactions: 0 },
    lastAnchorDay: '2026-12-13',
    firstDay: '2026-12-13',
    compactions: 1,
  })
  assert.ok(note.includes('压缩'))
  assert.ok(!note.includes('今天已是'))
  assert.ok(!note.includes('自然日'))
})

test('04：首次无历史锚点但首日较早，仍提供跨度', () => {
  const note = buildStatusNote({
    today: '2026-12-13',
    previous: undefined,
    lastAnchorDay: undefined,
    firstDay: '2026-10-23',
    compactions: 0,
  })
  assert.ok(note.includes('本会话自 2026-10-23 起'), note)
})

test('06：日期回退不用「那一天及更早」的排除句', () => {
  const note = buildStatusNote({
    today: '2026-12-12',
    previous: { today: '2026-12-13', compactions: 0 },
    lastAnchorDay: '2026-12-13',
    firstDay: '2026-10-23',
    compactions: 0,
  })
  assert.ok(note.includes('回退'), note)
  assert.ok(note.includes('2026-12-12'), note)
  assert.ok(!note.includes('那一天及更早'), note)
})

test('跨日同时压缩：两段都出现', () => {
  const note = buildStatusNote({
    today: '2026-11-25',
    previous: { today: '2026-11-23', compactions: 1 },
    lastAnchorDay: '2026-11-23',
    firstDay: '2026-11-22',
    compactions: 3,
  })
  assert.ok(note.includes('今天已是 2026-11-25'))
  assert.ok(note.includes('已被压缩 2 次'))
})

test('firstDay 等于 today 或不可知：省跨度句', () => {
  const same = buildStatusNote({
    today: '2026-11-23',
    previous: { today: '2026-11-22', compactions: 0 },
    lastAnchorDay: '2026-11-22',
    firstDay: '2026-11-23',
    compactions: 0,
  })
  assert.ok(same.includes('今天已是'))
  assert.ok(!same.includes('自然日'))
  const unknown = buildStatusNote({
    today: '2026-11-23',
    previous: { today: '2026-11-22', compactions: 0 },
    lastAnchorDay: '2026-11-22',
    firstDay: undefined,
    compactions: 0,
  })
  assert.ok(!unknown.includes('自然日'))
})

test('previous.today 与 today 同值但 lastAnchorDay 不同：不触发（签名以 previous 为准）', () => {
  const note = buildStatusNote({
    today: '2026-11-23',
    previous: { today: '2026-11-23', compactions: 0, firstDay: '2026-11-22' },
    lastAnchorDay: '2026-11-22',
    firstDay: '2026-11-22',
    compactions: 0,
  })
  assert.equal(note, undefined)
})

test('R1：previous.compactionsKnown=false 时用历史措辞，不拿占位零值做差量', () => {
  const note = buildStatusNote({
    today: '2026-11-24',
    previous: { today: '2026-11-24', compactions: 0, compactionsKnown: false },
    lastAnchorDay: '2026-11-24',
    firstDay: '2026-10-23',
    compactions: 2,
  })
  assert.ok(note.includes('会话历史已记录 2 次'), note)
  assert.ok(!note.includes('自上一条锚点以来'), note)
})

test('R1：计数可信时仍用差量措辞', () => {
  const note = buildStatusNote({
    today: '2026-11-24',
    previous: { today: '2026-11-24', compactions: 2, compactionsKnown: true },
    lastAnchorDay: '2026-11-24',
    firstDay: '2026-10-23',
    compactions: 3,
  })
  assert.ok(note.includes('自上一条锚点以来上下文已被压缩 1 次'), note)
})

test('非法输入抛 TypeError', () => {
  assert.throws(() => buildStatusNote({ today: '11-23', previous: undefined, compactions: 0 }), TypeError)
  assert.throws(() => buildStatusNote({ today: '2026-11-23', previous: undefined, compactions: -1 }), TypeError)
  assert.throws(
    () => buildStatusNote({ today: '2026-11-23', previous: { today: 'bad', compactions: 0 }, compactions: 0 }),
    TypeError,
  )
  assert.throws(
    () => buildStatusNote({ today: '2026-11-23', previous: { today: '2026-11-22' }, compactions: 0 }),
    TypeError,
  )
})