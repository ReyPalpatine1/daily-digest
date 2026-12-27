'use client'

// Cloudflare Turnstile 위젯. 대부분의 방문자에게는 아무것도 보이지 않고, 확인이 필요할 때만 나타난다.
// 토큰은 5분 동안 한 번만 쓸 수 있다 → 제출에 실패하면 부모가 key를 바꿔 다시 그린다.
import { useEffect, useRef, useState } from 'react'
import type { Locale } from '@/lib/i18n/translations'

type TurnstileApi = {
  render: (el: HTMLElement, options: Record<string, unknown>) => string
  remove: (id: string) => void
}
declare global {
  interface Window { turnstile?: TurnstileApi }
}

const SCRIPT_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'
const LANGUAGE: Record<Locale, string> = { ko: 'ko', en: 'en', zh: 'zh-cn', ja: 'ja' }

let scriptPromise: Promise<TurnstileApi> | null = null
function loadTurnstile(): Promise<TurnstileApi> {
  if (window.turnstile) return Promise.resolve(window.turnstile)
  scriptPromise ??= new Promise<TurnstileApi>((resolve, reject) => {
    const script = document.createElement('script')
    const fail = () => {
      scriptPromise = null // 다음에 열 때 다시 시도한다
      script.remove()
      reject(new Error('turnstile load failed'))
    }
    script.src = SCRIPT_SRC
    script.async = true
    script.onload = () => (window.turnstile ? resolve(window.turnstile) : fail())
    script.onerror = fail
    document.head.appendChild(script)
  })
  return scriptPromise
}

export default function Turnstile({ siteKey, action, locale, onToken, onError }: {
  siteKey: string
  action: string
  locale: Locale
  onToken: (token: string | null) => void
  onError: () => void
}) {
  // 확인이 필요해 위젯이 보일 때만 아래 버튼과 간격을 둔다.
  const [visible, setVisible] = useState(false)
  const boxRef = useRef<HTMLDivElement>(null)
  const handlers = useRef({ onToken, onError })
  useEffect(() => { handlers.current = { onToken, onError } })

  useEffect(() => {
    let widgetId: string | null = null
    let cancelled = false
    loadTurnstile().then(api => {
      if (cancelled || !boxRef.current) return
      widgetId = api.render(boxRef.current, {
        sitekey: siteKey,
        action,
        language: LANGUAGE[locale],
        theme: document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light',
        size: 'flexible',
        appearance: 'interaction-only',
        callback: (token: string) => handlers.current.onToken(token),
        'before-interactive-callback': () => setVisible(true),
        'expired-callback': () => handlers.current.onToken(null),
        'error-callback': () => { handlers.current.onToken(null); handlers.current.onError(); return true },
      })
    }).catch(() => { if (!cancelled) handlers.current.onError() })
    return () => {
      cancelled = true
      if (widgetId) window.turnstile?.remove(widgetId)
    }
  }, [siteKey, action, locale])

  return <div ref={boxRef} style={{ marginBottom: visible ? 12 : 0 }} />
}
