/**
 * 本地时区 ISO 8601 时间格式化（纯函数，可单测）。
 *
 * 输出形如 `2026-10-25T12:13:49+08:00`：
 *   - 日期时间取「运行 dsh 的宿主机器」的本地墙上时间；
 *   - 偏移量取该时刻的本地 UTC 偏移（含夏令时），非整点时区同样正确（如 +05:45）；
 *   - 不带 `Z` 后缀与 IANA 尾注，与产品方案约定的锚点格式一致。
 *
 * 可选 `timeZone`（IANA Area/Location 或 UTC）用于覆盖宿主本地时区；
 * 缺省即「宿主本地时区」。
 */

const pad = (value) => String(value).padStart(2, '0')

/** `UTC` 或 `Area/Location` 形状；真正的合法性以 Intl 解析结果为准。 */
const IANA_ZONE = /^[A-Za-z][A-Za-z0-9_+.-]*(?:\/[A-Za-z0-9_+.-]+)*$/

/** `GMT+08:00`、`GMT+8`、`GMT` 等 longOffset 文本 → `+08:00`。 */
function formatOffset(zoneName) {
  if (zoneName === 'GMT' || zoneName === 'UTC') return '+00:00'
  const match = /^(?:GMT|UTC)([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(zoneName)
  if (match === null) {
    throw new TypeError(`time-feeling: unexpected time zone name ${JSON.stringify(zoneName)}`)
  }
  return `${match[1]}${pad(Number(match[2]))}:${match[3] ?? '00'}`
}

/**
 * 校验时区并返回 Intl 认可的规范名（别名会被归一，如 `Asia/Kathmandu` → `Asia/Katmandu`）。
 * @param {string} timeZone - IANA Area/Location 或 `UTC`。
 * @returns {string} 规范时区名。
 * @throws {TypeError} 时区缺失、形状非法或不受支持。
 */
export function resolveTimeZone(timeZone) {
  if (typeof timeZone !== 'string' || timeZone.length === 0) {
    throw new TypeError('time-feeling: timeZone must be a non-empty string')
  }
  if (timeZone !== 'UTC' && !IANA_ZONE.test(timeZone)) {
    throw new TypeError(
      `time-feeling: timeZone must be UTC or IANA Area/Location: ${JSON.stringify(timeZone)}`,
    )
  }
  let canonical
  try {
    canonical = new Intl.DateTimeFormat('en-US', { timeZone }).resolvedOptions().timeZone
  } catch (error) {
    throw new TypeError(`time-feeling: unsupported time zone ${JSON.stringify(timeZone)}`, {
      cause: error,
    })
  }
  return canonical
}

/**
 * 为显式时区创建可复用的格式化器。
 * @param {string} timeZone - 已校验的 IANA 时区。
 * @returns {Intl.DateTimeFormat} 稳定输出数字字段与长偏移的格式化器。
 */
export function createZoneFormatter(timeZone) {
  resolveTimeZone(timeZone)
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'longOffset',
  })
}

/** 宿主本地时区路径：直接用 Date 的本地字段，避免 Intl 的平台差异。 */
function formatProcessLocal(date) {
  const offsetMinutes = -date.getTimezoneOffset()
  const sign = offsetMinutes >= 0 ? '+' : '-'
  const abs = Math.abs(offsetMinutes)
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  )
}

/** 显式时区路径：由 Intl 给出目标时区的墙上时间与偏移。 */
function formatZoned(date, formatter) {
  /** @type {Record<string, string>} */
  const parts = {}
  for (const part of formatter.formatToParts(date)) parts[part.type] = part.value
  return (
    `${parts.year}-${parts.month}-${parts.day}` +
    `T${parts.hour}:${parts.minute}:${parts.second}` +
    formatOffset(parts.timeZoneName)
  )
}

/**
 * 按约定格式输出一个时刻。
 * @param {Date} [date] - 要格式化的时刻，缺省为当前时间。
 * @param {Intl.DateTimeFormat} [formatter] - 显式时区格式化器；缺省用宿主本地时区。
 * @returns {string} `YYYY-MM-DDTHH:mm:ss±HH:mm`。
 */
export function formatIsoTimestamp(date = new Date(), formatter = undefined) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new TypeError('time-feeling: formatIsoTimestamp needs a valid Date')
  }
  return formatter === undefined ? formatProcessLocal(date) : formatZoned(date, formatter)
}

/**
 * 把一个时刻转成本地日期字符串 `YYYY-MM-DD`。
 * 传入 formatter 时用该 formatter 的时区投影（与 `formatIsoTimestamp` 同一口径），
 * 否则用宿主本地时区。**锚点时间与状态日期必须共用同一个 formatter**，否则
 * 配置了 `timeZone` 时会得出两个「今天」。
 * @param {number} ms - epoch 毫秒。
 * @param {Intl.DateTimeFormat} [formatter] - 与锚点时间相同的格式化器。
 * @returns {string} 该时区下的日期。
 */
export function localDayString(ms, formatter = undefined) {
  if (!Number.isFinite(ms)) {
    throw new TypeError('time-feeling: localDayString needs a finite epoch-ms number')
  }
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) {
    throw new TypeError('time-feeling: localDayString received an epoch outside the Date range')
  }
  if (formatter === undefined) {
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
  }
  const parts = {}
  for (const part of formatter.formatToParts(date)) parts[part.type] = part.value
  return `${parts.year}-${parts.month}-${parts.day}`
}

/**
 * 严格解析 `YYYY-MM-DD`：形状、月日范围、真实存在、0–99 年都不含糊。
 * 正则只挡形状；`Date.UTC` 会把 2-30 归一成 3-02、把 0–99 年解释成 19xx，
 * 所以这里用 `setUTCFullYear` 构造后做 round-trip 比对。
 * @param {unknown} value - 待校验的日期字符串。
 * @returns {number | undefined} 该日 UTC 零点的 epoch 毫秒；非法时为 undefined。
 */
export function parseDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined
  const [year, month, day] = value.split('-').map(Number)
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined
  const date = new Date(0)
  date.setUTCFullYear(year, month - 1, day)
  date.setUTCHours(0, 0, 0, 0)
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return undefined
  }
  return date.getTime()
}

/**
 * 判断一个值是否为真实存在的 `YYYY-MM-DD` 日期。
 * @param {unknown} value - 待校验值。
 * @returns {boolean} 是否合法。
 */
export function isValidDay(value) {
  return parseDay(value) !== undefined
}

/**
 * 计算两个本地日期之间的天数差（toDay − fromDay）；用 UTC 锚点算术避免夏令时误差。
 * @param {string} fromDay - `YYYY-MM-DD`。
 * @param {string} toDay - `YYYY-MM-DD`。
 * @returns {number | undefined} 天数差；任一日期非法时为 undefined。
 */
export function daySpan(fromDay, toDay) {
  const from = parseDay(fromDay)
  const to = parseDay(toDay)
  if (from === undefined || to === undefined) return undefined
  return Math.round((to - from) / 86_400_000)
}
