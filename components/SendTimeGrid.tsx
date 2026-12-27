'use client'

import { useState } from 'react'
import { useTranslation } from '@/lib/i18n/useTranslation'

const HALF_DAYS = [0, 12] as const // 오전·오후의 시작 시

function timesFrom(startHour: number): string[] {
  return Array.from({ length: 24 }, (_, i) =>
    `${String(startHour + Math.floor(i / 2)).padStart(2, '0')}:${i % 2 ? '30' : '00'}`
  )
}

// 발송 시간 격자 — 오전/오후 탭 + 30분 단위. 오후도 24시간제(13:00)로 표시해 저장값과 맞춘다.
// 열릴 때마다 새로 마운트되어 현재 값이 있는 탭부터 보여준다.
export default function SendTimeGrid({ id, value, onChange, columns }: {
  id: string
  value: string
  onChange: (time: string) => void
  columns: number
}) {
  const { t } = useTranslation()
  const [startHour, setStartHour] = useState<number>(Number(value.slice(0, 2)) >= 12 ? 12 : 0)

  const buttonBase: React.CSSProperties = {
    border: 'none', borderRadius: 7, cursor: 'pointer',
    fontSize: 13, fontFamily: 'inherit', minWidth: 0,
  }

  return (
    <div id={id} role="group" aria-label={t('schedule.sendTime')} style={{
      marginTop: 10, padding: 12, borderRadius: 10, maxWidth: 520, boxSizing: 'border-box',
      border: '0.5px solid var(--border)', background: 'var(--bg-primary)',
    }}>
      <div style={{
        display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 4,
        padding: 3, marginBottom: 8, borderRadius: 8, border: '0.5px solid var(--border)',
      }}>
        {HALF_DAYS.map(h => {
          const active = h === startHour
          return (
            <button key={h} type="button" aria-pressed={active} onClick={() => setStartHour(h)}
              style={{
                ...buttonBase, padding: '7px 0',
                background: active ? 'var(--border)' : 'transparent',
                color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                fontWeight: active ? 600 : 500,
              }}>
              {t(h === 0 ? 'schedule.am' : 'schedule.pm')}
            </button>
          )
        })}
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`, gap: 4 }}>
        {timesFrom(startHour).map(time => {
          const selected = time === value
          return (
            <button key={time} type="button" aria-pressed={selected} onClick={() => onChange(time)}
              onMouseEnter={e => { if (!selected) e.currentTarget.style.background = 'var(--bg-subtle)' }}
              onMouseLeave={e => { if (!selected) e.currentTarget.style.background = 'transparent' }}
              style={{
                ...buttonBase, height: columns === 3 ? 40 : 34,
                background: selected ? 'var(--accent)' : 'transparent',
                color: selected ? 'var(--bg-card)' : 'var(--text-primary)',
                fontWeight: selected ? 600 : 400,
              }}>
              {time}
            </button>
          )
        })}
      </div>
    </div>
  )
}
