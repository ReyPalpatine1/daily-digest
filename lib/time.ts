// 시각 처리 통합 유틸 (1단계).
//
// 기본 원칙:
//   - 저장/계산: UTC (Date 객체는 항상 UTC 시점을 나타냄)
//   - 발송 판정·표시: 회원의 시간대(settings.timezone). 결제·관리자 화면은 KST(기본값)
//   - DB에서 읽은 시간대는 반드시 resolveTimeZone을 거쳐 쓴다(잘못된 값이면 Intl이 예외를 던진다)
//
// 주의: 한국(KST)은 DST(서머타임)가 없어 항상 UTC+9 고정이지만,
//       아래 함수들은 Intl 기반이라 DST가 있는 타임존에서도 정확히 동작한다.

export const DEFAULT_TIME_ZONE = 'Asia/Seoul'
const KST = DEFAULT_TIME_ZONE

export function isValidTimeZone(timeZone: unknown): timeZone is string {
  if (typeof timeZone !== 'string' || !timeZone) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone })
    return true
  } catch {
    return false
  }
}

// settings.timezone → 쓸 수 있는 시간대. 비어 있거나 알 수 없는 값이면 KST.
// settings는 회원이 직접 쓸 수 있는 행이라, 거르지 않으면 한 명의 잘못된 값이 cron 전체를 멈춘다.
export function resolveTimeZone(timeZone: unknown): string {
  return isValidTimeZone(timeZone) ? timeZone : DEFAULT_TIME_ZONE
}

// 타임존의 벽시계 시각 구성요소
export type ZonedParts = {
  year: number
  month: number // 1~12
  day: number
  hour: number // 0~23
  minute: number
  second: number
}

// 현재 UTC 시각.
// new Date()를 직접 쓰지 말고 이 함수를 쓰면 의도가 드러나고 테스트도 쉬워진다.
export function nowUtc(): Date {
  return new Date()
}

// UTC Date → 특정 타임존의 "벽시계 시각" 구성요소로 변환.
// 예: 2026-06-07T00:30:00Z → KST { year:2026, month:6, day:7, hour:9, minute:30, second:0 }
export function toZoned(utc: Date, timeZone = KST): ZonedParts {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23', // 자정을 24시가 아닌 0시로 (일부 환경의 "24:00" 방지)
  }).formatToParts(utc)

  const map = Object.fromEntries(
    parts.filter(p => p.type !== 'literal').map(p => [p.type, p.value])
  ) as Record<string, string>

  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour),
    minute: Number(map.minute),
    second: Number(map.second),
  }
}

function wallClockMs(p: ZonedParts): number {
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
}

// 해당 시점의 UTC 오프셋(ms). 예: KST → +9시간
export function timeZoneOffsetMs(utc: Date, timeZone = KST): number {
  const wholeSeconds = Math.floor(utc.getTime() / 1000) * 1000
  return wallClockMs(toZoned(utc, timeZone)) - wholeSeconds
}

// 특정 타임존의 "벽시계 시각"(year/month/day/hour/...)을 UTC 시점으로 변환.
// 벽시계 값을 UTC로 가정해 오프셋을 구하고, 그 결과 시점의 오프셋으로 한 번 더 확인한다.
// (한 번만 보정하면 서머타임이 바뀌는 날 시드니 등에서 자정이 1시간 어긋난다)
export function zonedToUtc(parts: ZonedParts, timeZone = KST): Date {
  const wall = wallClockMs(parts)
  const offset1 = timeZoneOffsetMs(new Date(wall), timeZone)
  const utc1 = wall - offset1
  const offset2 = timeZoneOffsetMs(new Date(utc1), timeZone)
  if (offset2 === offset1) return new Date(utc1)
  const utc2 = wall - offset2
  if (timeZoneOffsetMs(new Date(utc2), timeZone) === offset2) return new Date(utc2)
  // 서머타임 시작으로 존재하지 않는 시각(칠레 등은 자정이 없다) → 건너뛴 직후 시점
  return new Date(Math.max(utc1, utc2))
}

// 특정 타임존 기준 "오늘 자정(00:00)"을 UTC Date로.
// 예: KST 2026-06-07 00:00 → 2026-06-06T15:00:00Z
export function startOfDayUtc(timeZone = KST, baseUtc: Date = new Date()): Date {
  const z = toZoned(baseUtc, timeZone)
  return zonedToUtc(
    { year: z.year, month: z.month, day: z.day, hour: 0, minute: 0, second: 0 },
    timeZone
  )
}

// 날짜 키("YYYY-MM-DD")의 자정을 UTC Date로.
export function dateKeyStartUtc(key: string, timeZone = KST): Date {
  const [year, month, day] = key.split('-').map(Number)
  return zonedToUtc({ year, month, day, hour: 0, minute: 0, second: 0 }, timeZone)
}

// 날짜 키에 일수를 더한다. 예: ("2026-03-01", -1) → "2026-02-28"
export function addDaysToKey(key: string, days: number): string {
  const [year, month, day] = key.split('-').map(Number)
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10)
}

// 지구상 시간대 차이의 최댓값(UTC-12 ~ UTC+14)
const MAX_ZONE_SHIFT_MS = 26 * 3600_000

// 발송일(sendDate)의 다이제스트가 다룰 영상 범위 = 현지 "어제 0시 ~ 오늘 0시".
// 직전 정기 발송 이후 회원이 시간대를 바꿨으면 "어제"의 경계가 움직여 영상이 빠지거나 겹치므로,
// 직전 발송이 다룬 범위의 끝에서 이어서 시작한다. 시간대가 그대로면 직전 발송은 보지 않는다.
export function digestRangeUtc(
  sendDate: string,
  timeZone: string,
  lastSent: { sendDate: string; timeZone: string } | null = null
): { start: Date; end: Date } {
  const end = dateKeyStartUtc(sendDate, timeZone)
  const start = dateKeyStartUtc(addDaysToKey(sendDate, -1), timeZone)
  if (!lastSent || lastSent.timeZone === timeZone) return { start, end }

  const covered = dateKeyStartUtc(lastSent.sendDate, lastSent.timeZone).getTime()
  const from = Math.max(covered, start.getTime() - MAX_ZONE_SHIFT_MS)
  return { start: new Date(Math.min(from, end.getTime())), end }
}

// send_time("HH:MM", 사용자 타임존 기준)이 현재 cron 슬롯에 해당하는지 판정.
// slotMinutes: cron 주기(예: 15분). 예) "07:00", slot 15 → KST 07:00~07:14 에 true.
export function isSendTimeSlot(
  sendTime: string,
  timeZone = KST,
  slotMinutes = 15,
  baseUtc: Date = new Date()
): boolean {
  if (!/^\d{2}:\d{2}$/.test(sendTime.trim())) return false
  const [sendH, sendM] = sendTime.trim().split(':').map(Number)
  const sendMinutes = sendH * 60 + sendM

  const z = toZoned(baseUtc, timeZone)
  const nowMinutes = z.hour * 60 + z.minute

  return nowMinutes >= sendMinutes && nowMinutes < sendMinutes + slotMinutes
}

// 현재 시각(사용자 타임존)이 send_time을 "지났는지" (당일 기준).
// 좁은 슬롯 매칭(isSendTimeSlot) 대신 이 "경과 + 멱등성" 방식을 쓰면,
// GitHub Actions cron이 1~5시간 밀려 15분 슬롯을 놓쳐도 그날 처음 도는
// cron에서 발송된다. 하루 1회 보장은 호출부의 tryStartScheduled(send_log)가 담당.
// 예) send "11:00" → KST 11:00 이후 어떤 시각에도 true.
export function isSendTimePassed(
  sendTime: string,
  timeZone = KST,
  baseUtc: Date = new Date()
): boolean {
  if (!/^\d{2}:\d{2}$/.test(sendTime.trim())) return false
  const [sendH, sendM] = sendTime.trim().split(':').map(Number)
  const sendMinutes = sendH * 60 + sendM

  const z = toZoned(baseUtc, timeZone)
  const nowMinutes = z.hour * 60 + z.minute

  return nowMinutes >= sendMinutes
}

// send_time을 지난 지 maxLateMinutes를 "초과"했는지 (당일 기준).
// 아침 발송분이 cron 폭주로 저녁에 가는 것을 막는 안전장치. true면 너무 늦어 skip.
// (isSendTimePassed가 이미 true인 상황에서만 의미가 있다 — 둘 다 현지 당일 분 단위 비교)
export function isTooLateToSend(
  sendTime: string,
  maxLateMinutes: number,
  timeZone = KST,
  baseUtc: Date = new Date()
): boolean {
  if (!/^\d{2}:\d{2}$/.test(sendTime.trim())) return false
  const [sendH, sendM] = sendTime.trim().split(':').map(Number)
  const sendMinutes = sendH * 60 + sendM

  const z = toZoned(baseUtc, timeZone)
  const nowMinutes = z.hour * 60 + z.minute

  return nowMinutes - sendMinutes > maxLateMinutes
}

// 표시용: "N시간 전" 상대 시각.
export function timeAgo(utc: Date, locale = 'ko', baseUtc: Date = new Date()): string {
  const ms = baseUtc.getTime() - utc.getTime()
  const ko = locale === 'ko'

  if (ms < 60_000) return ko ? '방금 전' : 'just now'
  const min = Math.floor(ms / 60_000)
  if (min < 60) return ko ? `${min}분 전` : `${min} min ago`
  const hour = Math.floor(min / 60)
  if (hour < 24) return ko ? `${hour}시간 전` : `${hour} hr ago`
  const day = Math.floor(hour / 24)
  if (day < 7) return ko ? `${day}일 전` : `${day} day${day > 1 ? 's' : ''} ago`
  const week = Math.floor(day / 7)
  if (week < 4) return ko ? `${week}주 전` : `${week} week${week > 1 ? 's' : ''} ago`
  const month = Math.floor(day / 30)
  if (month < 12) return ko ? `${month}개월 전` : `${month} month${month > 1 ? 's' : ''} ago`
  const year = Math.floor(day / 365)
  return ko ? `${year}년 전` : `${year} year${year > 1 ? 's' : ''} ago`
}

// UTC → 특정 타임존의 날짜 키 "YYYY-MM-DD" (멱등성 키/날짜 비교용).
// 예: 2026-06-06T15:00:00Z → KST "2026-06-07"
export function dateKey(utc: Date, timeZone = KST): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(utc)
}
