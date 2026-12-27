'use client'

import { useEffect, useRef, useState } from 'react'
import { Globe } from 'lucide-react'
import { localeOptions } from '@/lib/i18n/translations'
import { useTranslation } from '@/lib/i18n/useTranslation'

// 로그인 전 화면(랜딩) 상단의 언어 선택 버튼.
// 로그인 후에는 설정 메뉴의 LanguageSubmenu가 같은 역할을 한다.
export default function LanguageButton({ compact = false }: { compact?: boolean }) {
  const { t, locale, changeLocale } = useTranslation()
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onPointerDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  const current = localeOptions.find(o => o.code === locale)?.label

  return (
    <div ref={rootRef} style={{ position: 'relative' }}>
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        aria-label={`${t('settings.language')}: ${current}`}
        aria-expanded={open}
        style={{
          display: 'inline-flex', alignItems: 'center', gap: 6,
          padding: compact ? 8 : '8px 12px', borderRadius: 8,
          border: '0.5px solid var(--border)', background: 'transparent',
          color: 'var(--text-secondary)', fontSize: 13, fontWeight: 500,
          cursor: 'pointer', fontFamily: 'inherit', whiteSpace: 'nowrap',
        }}>
        <Globe size={16} />
        {!compact && current}
      </button>
      {open && (
        <div style={{
          position: 'absolute', top: 'calc(100% + 6px)', right: 0, zIndex: 70,
          background: 'var(--bg-card)', border: '1px solid var(--border)',
          borderRadius: 12, boxShadow: 'var(--shadow-lg)', padding: 6, minWidth: 150,
        }}>
          {localeOptions.map(opt => (
            <button
              key={opt.code}
              type="button"
              aria-current={locale === opt.code}
              onClick={() => { setOpen(false); changeLocale(opt.code) }}
              style={{
                display: 'flex', alignItems: 'center', width: '100%',
                padding: '8px 12px', borderRadius: 8, border: 'none',
                background: 'transparent', color: 'var(--text-primary)',
                fontSize: 13, textAlign: 'left', cursor: 'pointer', fontFamily: 'inherit',
              }}>
              <span style={{ flex: 1 }}>{opt.label}</span>
              {locale === opt.code && <span style={{ color: 'var(--accent)' }}>✓</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
