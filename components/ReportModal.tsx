'use client'

// 공유 페이지(/s/[token]) 문제 신고 모달.
// 오버레이 구조·z-index는 HelpPopup/ShareSheet와 동일 규칙(fixed inset 0 / zIndex 200 / 배경 클릭 시 닫힘).
// 문구는 보는 사람이 아니라 공유자가 고른 언어(locale)로 낸다 — 공유 페이지와 같은 언어.
// 서버로 보내는 reason 값('abuse' 등)은 언어와 무관하게 고정이다.
import { useState } from 'react'
import type { CSSProperties } from 'react'
import { X } from 'lucide-react'
import { usePending } from '@/lib/use-pending'
import ConfirmModal, { ModalText } from '@/components/ConfirmModal'
import Turnstile from '@/components/Turnstile'
import { getT } from '@/lib/i18n/server-t'
import type { Locale } from '@/lib/i18n/translations'

type Reason = 'abuse' | 'privacy' | 'other'

const REASON_OPTIONS: { value: Reason; labelKey: string }[] = [
  { value: 'abuse', labelKey: 'share.reasonAbuse' },
  { value: 'privacy', labelKey: 'share.reasonPrivacy' },
  { value: 'other', labelKey: 'share.reasonOther' },
]

const DETAIL_MAX = 300

// 입력 섹션 라벨 — 라벨 줄 오른쪽에 카운터를 두므로 줄 자체는 flex.
const labelRowStyle: CSSProperties = {
  display: 'flex', alignItems: 'center', justifyContent: 'space-between',
  marginBottom: 8,
}
const labelStyle: CSSProperties = {
  fontSize: 12, fontWeight: 600, color: 'var(--text-muted)',
}
const counterStyle: CSSProperties = {
  fontSize: 11, color: 'var(--text-muted)',
}

// 사유 선택지 — 세로 목록. 의견 보내기(app/feedback)의 유형 선택과 같은 규칙을 쓴다.
function optionStyle(selected: boolean): CSSProperties {
  return {
    display: 'block', width: '100%', textAlign: 'left', boxSizing: 'border-box',
    padding: '11px 13px', borderRadius: 8, fontSize: 13, fontWeight: 500,
    cursor: 'pointer', fontFamily: 'inherit', marginBottom: 7,
    background: selected ? 'var(--text-primary)' : 'var(--bg-subtle)',
    color: selected ? 'var(--bg-card)' : 'var(--text-secondary)',
    border: selected ? 'none' : '0.5px solid var(--border)',
  }
}

export default function ReportModal({
  token, locale, siteKey, onClose,
}: { token: string; locale: Locale; siteKey: string | null; onClose: () => void }) {
  const t = getT(locale)
  const [reason, setReason] = useState<Reason | null>(null)
  const [detail, setDetail] = useState('')
  const [done, setDone] = useState(false)
  // 실패 안내 문구의 번역 키(없으면 null)
  const [failedKey, setFailedKey] = useState<string | null>(null)
  // 자동 등록 방지 토큰 — 한 번만 쓸 수 있어 제출할 때마다 위젯을 새로 그린다(key 증가).
  const [humanToken, setHumanToken] = useState<string | null>(null)
  const [widgetKey, setWidgetKey] = useState(0)
  // 제출 진행 표시 — 200ms 이내 응답에선 켜지지 않는다(lib/use-pending.ts)
  const { pending: submitting, run: runSubmit } = usePending()

  const canSubmit = reason !== null && !submitting && (!siteKey || humanToken !== null)

  async function handleSubmit() {
    if (!canSubmit) return
    setFailedKey(null)
    await runSubmit(async () => {
      const res = await fetch('/api/share-report', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, reason, detail: detail.trim() || undefined, turnstileToken: humanToken ?? undefined }),
      })
      const data = await res.json().catch(() => ({}))
      if (res.ok && data.ok) {
        setDone(true)
        return
      }
      setFailedKey(res.status === 429 ? 'common.tooManyRequests' : 'share.reportFailed')
    }).catch(() => {
      setFailedKey('share.reportFailed')
    })
    setHumanToken(null)
    setWidgetKey(k => k + 1)
  }

  // 접수 완료 — 입력 폼이 아니라 확인창이므로 공용 ConfirmModal로 그린다(공유 언어).
  if (done) {
    return (
      <ConfirmModal title={t('share.reportDoneTitle')} cancelLabel={t('common.close')} onCancel={onClose}>
        <ModalText>{t('share.reportDoneBody')}</ModalText>
      </ConfirmModal>
    )
  }

  return (
    <div
      onClick={onClose}
      style={{
        position: 'fixed', inset: 0, zIndex: 200,
        background: 'rgba(0,0,0,0.5)',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        padding: 14,
      }}>
      <div
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        style={{
          width: '100%', maxWidth: 420,
          maxHeight: 'calc(100dvh - 28px)', overflowY: 'auto',
          background: 'var(--bg-card)',
          border: '0.5px solid var(--border)',
          borderRadius: 14,
          padding: 24,
          boxSizing: 'border-box',
          boxShadow: 'var(--shadow-lg)',
        }}>
          <>
            {/* 헤더 */}
            <div style={{
              display: 'flex', alignItems: 'center', justifyContent: 'space-between',
              marginBottom: 20,
            }}>
              <span style={{ fontSize: 16, fontWeight: 600, color: 'var(--text-primary)' }}>
                {t('share.report')}
              </span>
              <button
                type="button"
                onClick={onClose}
                aria-label={t('common.close')}
                style={{
                  width: 32, height: 32, borderRadius: '50%',
                  display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                  background: 'transparent', border: 'none', cursor: 'pointer',
                  color: 'var(--text-tertiary)', fontFamily: 'inherit',
                }}>
                <X size={19} />
              </button>
            </div>

            {/* 신고 사유 — 단일 선택 */}
            <div style={{ marginBottom: 20 }}>
              <div style={labelRowStyle}>
                <span style={labelStyle}>{t('share.reportReason')}</span>
              </div>
              {REASON_OPTIONS.map(opt => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setReason(opt.value)}
                  aria-pressed={reason === opt.value}
                  style={optionStyle(reason === opt.value)}>
                  {t(opt.labelKey)}
                </button>
              ))}
            </div>

            {/* 상세 내용(선택) */}
            <div style={{ marginBottom: 20 }}>
              <div style={labelRowStyle}>
                <span style={labelStyle}>{t('share.reportDetail')}</span>
                <span style={counterStyle}>{detail.length}/{DETAIL_MAX}</span>
              </div>
              <textarea
                value={detail}
                onChange={(e) => setDetail(e.target.value.slice(0, DETAIL_MAX))}
                maxLength={DETAIL_MAX}
                placeholder={t('share.reportPlaceholder')}
                style={{
                  width: '100%', minHeight: 96, resize: 'vertical', boxSizing: 'border-box',
                  background: 'var(--bg-card)', border: '0.5px solid var(--border)', borderRadius: 8,
                  padding: '11px 12px', color: 'var(--text-primary)', fontSize: 13, lineHeight: 1.6,
                  fontFamily: 'inherit', outline: 'none',
                }}
              />
            </div>

            {siteKey && (
              <Turnstile
                key={widgetKey}
                siteKey={siteKey}
                action="share_report"
                locale={locale}
                onToken={setHumanToken}
                onError={() => setFailedKey('share.reportCheckFailed')}
              />
            )}

            {/* 신고하기 */}
            <button
              type="button"
              onClick={handleSubmit}
              disabled={!canSubmit}
              style={{
                width: '100%', height: 42, borderRadius: 8, border: 'none',
                background: 'var(--text-primary)', color: 'var(--bg-card)',
                fontSize: 14, fontWeight: 600, fontFamily: 'inherit',
                cursor: canSubmit ? 'pointer' : 'default',
                opacity: canSubmit ? 1 : 0.5,
              }}>
              {submitting ? t('common.processing') : t('share.reportSubmit')}
            </button>

            {failedKey && (
              <div style={{
                marginTop: 10, textAlign: 'center',
                fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.6,
              }}>
                {t(failedKey)}
              </div>
            )}
          </>
      </div>
    </div>
  )
}
