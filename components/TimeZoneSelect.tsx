'use client'

import { useMemo } from 'react'
import { ChevronDown } from 'lucide-react'
import { useTranslation } from '@/lib/i18n/useTranslation'
import { nowUtc } from '@/lib/time'
import { detectTimeZone, timeZoneLabel, timeZoneOptions } from '@/lib/time-zones'

// 시간대 선택. 이 기기의 시간대를 맨 위에 따로 보여준다.
// 로그인 후 클라이언트에서만 그려지는 화면(발송 설정)용 — 렌더 중에 기기 시간대를 읽는다.
export default function TimeZoneSelect({ value, onChange, style }: {
  value: string
  onChange: (timeZone: string) => void
  style?: React.CSSProperties
}) {
  const { t, locale } = useTranslation()
  const dateLocale = ({ ko: 'ko-KR', en: 'en-US', zh: 'zh-CN', ja: 'ja-JP' } as Record<string, string>)[locale] ?? 'en-US'

  const { device, options } = useMemo(() => {
    const now = nowUtc()
    const zone = detectTimeZone()
    return {
      device: { value: zone, label: timeZoneLabel(zone, dateLocale, now) },
      options: timeZoneOptions([value], dateLocale, now).filter(o => o.value !== zone),
    }
  }, [value, dateLocale])

  // 브라우저 기본 화살표 대신 발송 시간 버튼과 같은 아이콘을 쓴다.
  return (
    <span style={{ position: 'relative', display: 'inline-flex', minWidth: 0, maxWidth: '100%' }}>
      <select aria-label={t('schedule.timezone')} value={value} onChange={e => onChange(e.target.value)}
        style={{ ...style, appearance: 'none', WebkitAppearance: 'none', paddingRight: 34, textOverflow: 'ellipsis', cursor: 'pointer' }}>
        <optgroup label={t('schedule.timezoneDevice')}>
          <option value={device.value}>{device.label}</option>
        </optgroup>
        <optgroup label={t('schedule.timezone')}>
          {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
        </optgroup>
      </select>
      <ChevronDown size={14} aria-hidden style={{
        position: 'absolute', right: 12, top: '50%', transform: 'translateY(-50%)',
        color: 'var(--text-primary)', pointerEvents: 'none',
      }} />
    </span>
  )
}
