// 시간대 선택 목록과 표시 이름. 이름 번역은 Intl에 맡긴다(언어별 사전을 따로 두지 않는다).
import { DEFAULT_TIME_ZONE, isValidTimeZone, timeZoneOffsetMs } from './time'

// 표준시·서머타임 규칙별 대표 도시. 여기 없는 시간대도 기기에서 감지되거나 이미 저장돼 있으면 목록에 함께 나온다.
const TIME_ZONES = [
  'Pacific/Honolulu', 'America/Anchorage', 'America/Los_Angeles', 'America/Phoenix', 'America/Denver',
  'America/Chicago', 'America/Mexico_City', 'America/New_York', 'America/Bogota', 'America/Lima',
  'America/Halifax', 'America/Santiago', 'America/St_Johns', 'America/Sao_Paulo', 'America/Argentina/Buenos_Aires',
  'Atlantic/Azores', 'UTC', 'Europe/London', 'Africa/Lagos', 'Europe/Paris', 'Europe/Berlin',
  'Africa/Johannesburg', 'Africa/Cairo', 'Europe/Athens', 'Europe/Kyiv', 'Asia/Jerusalem',
  'Europe/Istanbul', 'Europe/Moscow', 'Asia/Riyadh', 'Africa/Nairobi', 'Asia/Tehran', 'Asia/Dubai',
  'Asia/Kabul', 'Asia/Karachi', 'Asia/Tashkent', 'Asia/Kolkata', 'Asia/Kathmandu', 'Asia/Dhaka',
  'Asia/Yangon', 'Asia/Bangkok', 'Asia/Ho_Chi_Minh', 'Asia/Jakarta', 'Asia/Shanghai', 'Asia/Hong_Kong',
  'Asia/Taipei', 'Asia/Singapore', 'Asia/Manila', 'Australia/Perth', 'Asia/Seoul', 'Asia/Tokyo',
  'Australia/Adelaide', 'Australia/Brisbane', 'Australia/Sydney', 'Pacific/Auckland',
]

// 브라우저가 아직 옛 이름을 돌려주는 시간대 → 목록의 이름
const RENAMED: Record<string, string> = {
  'Asia/Calcutta': 'Asia/Kolkata',
  'Asia/Katmandu': 'Asia/Kathmandu',
  'Asia/Rangoon': 'Asia/Yangon',
  'Asia/Saigon': 'Asia/Ho_Chi_Minh',
  'America/Buenos_Aires': 'America/Argentina/Buenos_Aires',
  'Europe/Kiev': 'Europe/Kyiv',
}

// 이 기기의 시간대. 감지하지 못하면 한국 시간.
export function detectTimeZone(): string {
  try {
    const detected = Intl.DateTimeFormat().resolvedOptions().timeZone
    const zone = RENAMED[detected] ?? detected
    if (isValidTimeZone(zone)) return zone
    if (isValidTimeZone(detected)) return detected
  } catch {}
  return DEFAULT_TIME_ZONE
}

function offsetLabel(offsetMs: number): string {
  const minutes = Math.round(offsetMs / 60_000)
  if (minutes === 0) return 'UTC'
  const abs = Math.abs(minutes)
  const rest = abs % 60
  return `UTC${minutes < 0 ? '-' : '+'}${Math.floor(abs / 60)}${rest ? `:${String(rest).padStart(2, '0')}` : ''}`
}

function zoneName(timeZone: string, dateLocale: string, at: Date): string {
  const part = new Intl.DateTimeFormat(dateLocale, { timeZone, timeZoneName: 'long' })
    .formatToParts(at)
    .find(p => p.type === 'timeZoneName')
  return part?.value ?? ''
}

// 예: "New York · 미 동부 표준시 (UTC-5)"
export function timeZoneLabel(timeZone: string, dateLocale: string, at: Date): string {
  const offset = offsetLabel(timeZoneOffsetMs(at, timeZone))
  if (timeZone === 'UTC') return 'UTC'
  const city = (timeZone.split('/').pop() ?? timeZone).replace(/_/g, ' ')
  const name = zoneName(timeZone, dateLocale, at)
  // 이름이 없는 시간대는 Intl이 "GMT+03:00"처럼 돌려준다 — 뒤의 오프셋과 겹치므로 뺀다.
  const named = name && !/^(GMT|UTC)/.test(name) ? ` · ${name}` : ''
  return `${city}${named} (${offset})`
}

// 선택 목록 — 서쪽에서 동쪽 순. extra(저장된 값·기기 값)가 목록에 없으면 넣는다.
export function timeZoneOptions(
  extra: string[],
  dateLocale: string,
  at: Date
): { value: string; label: string }[] {
  return [...new Set([...TIME_ZONES, ...extra])]
    .filter(isValidTimeZone) // 오래된 브라우저가 모르는 이름 제외
    .map(value => ({ value, label: timeZoneLabel(value, dateLocale, at), offset: timeZoneOffsetMs(at, value) }))
    .sort((a, b) => a.offset - b.offset || a.label.localeCompare(b.label))
    .map(({ value, label }) => ({ value, label }))
}
