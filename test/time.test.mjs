import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createZoneFormatter,
  formatIsoTimestamp,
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
