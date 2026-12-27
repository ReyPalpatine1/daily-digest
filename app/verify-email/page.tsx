'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { Check, Link2Off, MailCheck } from 'lucide-react'
import LogoMark from '@/components/LogoMark'
import { useTranslation } from '@/lib/i18n/useTranslation'
import { usePending } from '@/lib/use-pending'

// 수신 이메일 변경 인증 페이지 (로그인 불필요 · 일회용 링크 ?t=).
// ★ 여는 것만으로는 바뀌지 않는다. 메일 보안 검사기의 링크 미리 열기를 소유자의 확인으로 보지 않도록
//   사람이 확인 버튼을 눌러야 처리한다.
type State = { kind: 'ready' } | { kind: 'done'; email: string } | { kind: 'invalid' }

export default function VerifyEmailPage() {
  const { t } = useTranslation()
  const [token, setToken] = useState<string | null>(null)
  const [state, setState] = useState<State>({ kind: 'ready' })
  const [failed, setFailed] = useState(false)
  const confirm = usePending()

  useEffect(() => {
    const value = new URLSearchParams(window.location.search).get('t')
    if (value) setToken(value)
    else setState({ kind: 'invalid' })
  }, [])

  async function submit() {
    setFailed(false)
    try {
      const res = await fetch('/api/email-change/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ t: token }),
      })
      const data = await res.json().catch(() => ({}))
      if (res.status === 400) setState({ kind: 'invalid' })
      else if (res.ok && data.success) setState({ kind: 'done', email: data.email })
      else setFailed(true)
    } catch {
      setFailed(true)
    }
  }

  const title = state.kind === 'done' ? t('verifyEmail.doneTitle')
    : state.kind === 'invalid' ? t('verifyEmail.invalidTitle') : t('verifyEmail.title')
  const body = state.kind === 'done' ? t('verifyEmail.doneBody', { email: state.email })
    : state.kind === 'invalid' ? t('verifyEmail.invalidBody') : t('verifyEmail.body')

  const Icon = state.kind === 'done' ? Check : state.kind === 'invalid' ? Link2Off : MailCheck
  const mainBtn: React.CSSProperties = {
    padding: '8px 14px', borderRadius: 8, border: 'none',
    background: 'var(--text-primary)', color: 'var(--bg-card)',
    fontSize: 13, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit',
  }

  return (
    <div style={{
      minHeight: '100dvh', background: 'var(--bg-primary)',
      display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
      padding: '32px 16px', boxSizing: 'border-box',
    }}>
      <a href="/" style={{ display: 'inline-flex', alignItems: 'center', gap: 8, marginBottom: 20, textDecoration: 'none', color: 'var(--text-primary)' }}>
        <LogoMark />
        <span style={{ fontSize: 15, fontWeight: 600 }}>Daily Video Digest</span>
      </a>
      <div style={{
        width: '100%', maxWidth: 420, boxSizing: 'border-box',
        background: 'var(--bg-card)', border: '0.5px solid var(--border)', borderRadius: 14,
        padding: '28px 24px', textAlign: 'center',
      }}>
        <div style={{
          width: 52, height: 52, borderRadius: '50%', background: 'var(--bg-subtle)',
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
          color: 'var(--text-secondary)', marginBottom: 16,
        }}>
          <Icon size={26} />
        </div>
        <div style={{ fontSize: 18, fontWeight: 600, marginBottom: 8, color: 'var(--text-primary)' }}>{title}</div>
        <div style={{ fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.7, overflowWrap: 'anywhere' }}>{body}</div>
        {state.kind === 'ready' ? (
          <div style={{ marginTop: 20 }}>
            <button type="button" onClick={() => confirm.run(submit)} disabled={!token || confirm.pending}
              style={{ ...mainBtn, ...(confirm.pending ? { opacity: 0.5, cursor: 'default' } : {}) }}>
              {confirm.pending ? t('common.processing') : t('verifyEmail.confirm')}
            </button>
            {failed && (
              <div role="alert" style={{ marginTop: 12, fontSize: 12, color: 'var(--danger)' }}>{t('verifyEmail.failed')}</div>
            )}
          </div>
        ) : (
          <Link href="/dashboard" style={{ ...mainBtn, display: 'inline-block', marginTop: 20, textDecoration: 'none' }}>
            {t('subscribeSuccess.goDashboard')}
          </Link>
        )}
      </div>
    </div>
  )
}
