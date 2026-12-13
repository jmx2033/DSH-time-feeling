import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createZoneFormatter,
  daySpan,
  formatIsoTimestamp,
  isValidDay,
  localDayString,
  resolveTimeZone,
} from '../lib/time.js'

const ISO_SHAPE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/

const offsetOf = (date) => {
  const minutes = -date.getTimezoneOffset()
  const sign = minutes >= 0 ? '+' : '-'
  const abs = Math.abs(minutes)
  const hh = String(Math.floor(abs / 60)).padStart(2, '0')
  const mm = String(abs % 60).padStart(2, '0')
  return `${sign}${hh}:${mm}`
}

test('进程本地时区：日期时间字段取本地墙上时间，偏移与宿主一致', () => {
  const date = new Date(2026, 9, 25, 12, 13, 49)
  const text = formatIsoTimestamp(date)
  assert.match(text, ISO_SHAPE)
  assert.ok(text.startsWith('2026-10-25T12:13:49'), text)
  assert.ok(text.endsWith(offsetOf(date)), text)
})

test('显式时区：Asia/Shanghai 输出 +08:00', () => {
  const date = new Date(Date.UTC(2026, 9, 25, 4, 13, 49))
  const text = formatIsoTimestamp(date, createZoneFormatter('Asia/Shanghai'))
  assert.equal(text, '2026-10-25T12:13:49+08:00')
})

test('非整点时区：Asia/Kathmandu 输出 +05:45', () => {
  const date = new Date(Date.UTC(2026, 9, 25, 4, 13, 49))
  const text = formatIsoTimestamp(date, createZoneFormatter('Asia/Kathmandu'))
  assert.equal(text, '2026-10-25T09:58:49+05:45')
})

test('UTC 输出 +00:00（不带 Z 后缀）', () => {
  const date = new Date(Date.UTC(2026, 9, 25, 4, 13, 49))
  const text = formatIsoTimestamp(date, createZoneFormatter('UTC'))
  assert.equal(text, '2026-10-25T04:13:49+00:00')
})

test('跨日进位：UTC 前一天 20:00 在东八区已是次日 04:00', () => {
  const date = new Date(Date.UTC(2026, 9, 24, 20, 0, 0))
  const text = formatIsoTimestamp(date, createZoneFormatter('Asia/Shanghai'))
  assert.equal(text, '2026-10-25T04:00:00+08:00')
})

test('小时补零且用 24 小时制', () => {
  const date = new Date(Date.UTC(2026, 0, 1, 0, 5, 9))
  const text = formatIsoTimestamp(date, createZoneFormatter('UTC'))
  assert.equal(text, '2026-01-01T00:05:09+00:00')
})

test('非法时区在解析期就抛错', () => {
  assert.throws(() => resolveTimeZone('Mars/Olympus'), TypeError)
  assert.throws(() => resolveTimeZone(''), TypeError)
  assert.throws(() => resolveTimeZone(42), TypeError)
  assert.throws(() => resolveTimeZone('+08:00'), TypeError)
})

test('时区别名解析为 Intl 规范名', () => {
  assert.equal(resolveTimeZone('Asia/Shanghai'), 'Asia/Shanghai')
  assert.equal(resolveTimeZone('UTC'), 'UTC')
  assert.equal(resolveTimeZone('asia/shanghai'), 'Asia/Shanghai')
})

test('无效 Date 被拒绝', () => {
  assert.throws(() => formatIsoTimestamp(new Date(Number.NaN)), TypeError)
  assert.throws(() => formatIsoTimestamp('2026-10-25'), TypeError)
})

test('localDayString 与 formatIsoTimestamp 共用 formatter 时日期一致', () => {
  const cases = [
    ['UTC', Date.UTC(2026, 11, 31, 23, 30)],
    ['Asia/Shanghai', Date.UTC(2026, 11, 31, 16, 30)],
    ['America/Los_Angeles', Date.UTC(2026, 0, 1, 7, 30)],
    ['Asia/Kathmandu', Date.UTC(2026, 5, 15, 18, 20)],
  ]
  for (const [zone, ms] of cases) {
    const formatter = createZoneFormatter(zone)
    const stamp = formatIsoTimestamp(new Date(ms), formatter)
    assert.equal(stamp.slice(0, 10), localDayString(ms, formatter), `${zone}: ${stamp}`)
  }
})

test('未配置时区时，两者都走宿主时区且日期一致', () => {
  const ms = Date.UTC(2026, 11, 31, 16, 30)
  const stamp = formatIsoTimestamp(new Date(ms))
  assert.equal(stamp.slice(0, 10), localDayString(ms))
})

test('同一时刻在不同时区投影出不同日期（配置时区不能与宿主混用）', () => {
  // UTC 2026-12-31 16:30：上海已是 2027-01-01 00:30，洛杉矶还是 12-31 08:30。
  const ms = Date.UTC(2026, 11, 31, 16, 30)
  assert.equal(localDayString(ms, createZoneFormatter('Asia/Shanghai')), '2027-01-01')
  assert.equal(localDayString(ms, createZoneFormatter('America/Los_Angeles')), '2026-12-31')
})

test('localDayString 拒绝非有限与超范围数值', () => {
  assert.throws(() => localDayString(Number.NaN), TypeError)
  assert.throws(() => localDayString(Number.POSITIVE_INFINITY), TypeError)
  assert.throws(() => localDayString(8_640_000_000_000_001), TypeError)
})

test('daySpan 严格校验日期：非法日归一、非闰年 2-29、0-99 年', () => {
  assert.equal(daySpan('2026-02-30', '2026-03-02'), undefined)
  assert.equal(daySpan('2026-13-01', '2027-01-01'), undefined)
  assert.equal(daySpan('2026-02-29', '2026-03-01'), undefined)
  assert.equal(isValidDay('2024-02-29'), true)
  assert.equal(isValidDay('2026-2-3'), false, '形状必须是 YYYY-MM-DD')
  // 0-99 年不能被 Date.UTC 特殊解释成 19xx。
  assert.equal(daySpan('0099-12-31', '0100-01-01'), 1)
  assert.equal(isValidDay('0000-01-01'), true)
})

test('DST 切换日：同一本地日期内时间戳不同，日期投影不变', () => {
  const la = createZoneFormatter('America/Los_Angeles')
  // 2026-11-01 洛杉矶 DST 结束（25 小时日）：01:30 PDT 与 01:30 PST 落在同一天。
  const firstOneThirty = Date.parse('2026-11-01T08:30:00Z')
  const secondOneThirty = Date.parse('2026-11-01T09:30:00Z')
  assert.equal(localDayString(firstOneThirty, la), '2026-11-01')
  assert.equal(localDayString(secondOneThirty, la), '2026-11-01')
  // 差 24 小时未必是「前一天」：两个 01:30 之间只差 1 小时，但仍同日。
  assert.equal(localDayString(secondOneThirty + 86_400_000, la), '2026-11-02')
})
