'use client'

import { useEffect, useState } from 'react'
import { X } from 'lucide-react'

type TFn = (key: string, params?: Record<string, string | number>) => string

// 광고 서버 접속 확인을 포기하는 시간. 이보다 늦으면 빈 칸으로 보고 접는다.
const PROBE_TIMEOUT_MS = 8000
const AD_ORIGIN_URL = 'https://ads-partners.coupang.com/widgets.html'

type Props = {
  source: 'dashboard' | 'history'
  t: TFn
  // 닫기 버튼 핸들러. 숨김 상태는 호출부(대시보드) 한 곳에서 관리한다 —
  // 한 자리를 닫으면 모든 자리의 광고가 함께 사라져야 하기 때문.
  onClose?: () => void
  // 바깥 여백·배치. 광고를 접을 때 여백도 함께 사라지도록 호출부에서 감싸지 말고 여기로 넘긴다.
  style?: React.CSSProperties
}

// 웹 공용 광고 카드 (대시보드 하단·열람기록 탭).
// 무료 사용자에게만 노출 — 호출부에서 {!isPro && <AdCard .../>} 가드 필수.
// 쿠팡 다이나믹 배너(iframe, 캐러셀) — 뷰포트에 따라 728×90/320×100 중 1종만 렌더.
// 제휴 고지(ads.partnerDisclosure)는 라벨과 함께 항상 표시.
// ※ 배경·테두리로 감싸지 않는다 — 쿠팡 배너 자체가 흰 배경 + 테두리를 가진 상자라
//   우리 카드를 덧씌우면 테두리가 이중으로 보인다.
// ※ 클릭은 iframe 내부에서 발생 — 자체 /api/ad-click 카운터에는 잡히지 않음(의도된 변경).
//   이메일 쪽 정적 배너·카운터는 이 변경과 무관하게 불변.
// source는 시그니처 유지용(현재 미사용) — 호출부(대시보드·열람기록) 수정 불필요.
export default function AdCard({ source: _source, t, onClose, style }: Props) {
  // SSR 안전: 초기값 false, 마운트 후 뷰포트 폭으로 판정.
  const [isNarrow, setIsNarrow] = useState(false)

  useEffect(() => {
    const update = () => setIsNarrow(window.innerWidth < 768)
    update()
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [])

  // 광고를 불러오지 못하면(광고 차단·접속 실패) 고지 문구까지 통째로 접는다.
  // iframe은 차단돼도 onLoad가 불리고 onError는 불리지 않아 실패를 알 수 없다 → 같은 주소에 따로 접속해 본다.
  // HEAD + no-cors: 본문을 받지 않고 접속 여부만 본다. 광고 서버가 빈 광고를 주는 경우는 알 수 없다.
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let active = true
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS)
    fetch(AD_ORIGIN_URL, {
      method: 'HEAD', mode: 'no-cors', credentials: 'omit', cache: 'no-store', signal: controller.signal,
    })
      .catch(() => { if (active) setFailed(true) })
      .finally(() => clearTimeout(timer))
    return () => {
      active = false
      clearTimeout(timer)
      controller.abort()
    }
  }, [])

  if (failed) return null

  return (
    <div style={{ textAlign: 'center', ...style }}>
      {/* 배너 폭에 맞춰 줄어드는 래퍼 — 고지 줄이 배너 좌우 끝에 맞게 정렬되도록 한다. */}
      <div style={{ display: 'inline-block', maxWidth: '100%' }}>
        {/* 다이나믹 배너 — 뷰포트에 따라 1종만 렌더 */}
        {isNarrow ? (
          <iframe
            src="https://ads-partners.coupang.com/widgets.html?id=1007487&template=carousel&trackingCode=AF5185528&subId=&width=320&height=100&tsource="
            width="320"
            height="100"
            frameBorder="0"
            scrolling="no"
            referrerPolicy="unsafe-url"
            style={{ maxWidth: '100%', display: 'inline-block' }}
          />
        ) : (
          <iframe
            src="https://ads-partners.coupang.com/widgets.html?id=1007486&template=carousel&trackingCode=AF5185528&subId=&width=728&height=90&tsource="
            width="728"
            height="90"
            frameBorder="0"
            scrolling="no"
            referrerPolicy="unsafe-url"
            style={{ maxWidth: '100%', display: 'inline-block' }}
          />
        )}
        {/* 좌: 라벨 + 고지 / 우: 닫기 (배너 좌우 끝에 맞춤).
            fontSize 11 / text-muted / lineHeight 1.6 은 낮추지 말 것 — 공정위 추천·보증
            심사지침상 경제적 이해관계 고지는 소비자가 쉽게 인식할 수 있어야 하는데,
            위치가 배너 아래라 인식성이 이미 다소 떨어진다. 문구도 확정형 그대로 유지. */}
        <div style={{
          width: '100%', display: 'flex',
          justifyContent: 'space-between', alignItems: 'center', gap: 8,
          fontSize: 11, color: 'var(--text-muted)', lineHeight: 1.6, marginTop: 8,
        }}>
          <span style={{ textAlign: 'left' }}>
            {t('ads.label')} · {t('ads.partnerDisclosure')}
          </span>
          {onClose && (
            <button onClick={onClose}
              aria-label={t('ads.close')}
              style={{
                flexShrink: 0, background: 'transparent', border: 'none',
                padding: 2, cursor: 'pointer', color: 'var(--text-muted)',
                display: 'inline-flex', alignItems: 'center', lineHeight: 0,
              }}>
              <X size={13} />
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
