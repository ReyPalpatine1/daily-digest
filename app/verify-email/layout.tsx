import type { Metadata } from 'next'
import type { ReactNode } from 'react'

// 수신 이메일 변경 인증 페이지 — 일회용 링크라 검색에 노출하지 않고, 주소를 다른 사이트에 넘기지 않는다.
export const metadata: Metadata = {
  robots: { index: false, follow: false },
  referrer: 'no-referrer',
}

export default function VerifyEmailLayout({ children }: { children: ReactNode }) {
  return children
}
