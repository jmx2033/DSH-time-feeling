import test from 'node:test'
import assert from 'node:assert/strict'

import { buildStatusNote } from '../lib/state.js'

test('状态无变化：undefined（不附加说明）', () => {
  const note = buildStatusNote({
    today: '2026-11-23',
    previous: { today: '2026-11-23', compactions: 3 },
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

test('同日发生压缩：只有压缩句', () => {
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
    previous: { today: '2026-11-23', compactions: 0 },
    lastAnchorDay: '2026-11-22',
    firstDay: '2026-11-22',
    compactions: 0,
  })
  assert.equal(note, undefined)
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