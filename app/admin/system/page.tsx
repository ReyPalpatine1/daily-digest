'use client'

import { useState, useEffect, useCallback } from 'react'
import { supabase } from '@/lib/supabase'
import { useRouter } from 'next/navigation'
import { useTranslation } from '@/lib/i18n/useTranslation'
import { AdminHeader } from '@/components/AdminHeader'
import { usePending } from '@/lib/use-pending'
import type { ExpenseSummary } from '@/lib/expenses'

// /admin(대시보드)의 "시스템 상태" 섹션을 분리한 페이지.
// 데이터는 기존 /api/admin/usage 응답의 system/api를 재사용한다.
// 2단계: 외부 API 현황판 + 지출 요약 + 바로가기 링크 모음 추가.
// 시스템 상태(cron·발송 성공률·에러·DB 응답) 블록은 대시보드(/admin)로 복귀했다.
// 이 페이지는 외부 API 현황 + 지출 요약(/admin/expenses와 같은 서버 계산값) + 바로가기 링크 전용.
type ApiEntry = {
  today: { count: number }
  monthTotal?: number
  avg30d?: number // 최근 30일 하루평균 (gemini/youtube만)
  limit: number | null
  limitPeriod?: 'day' | 'month' | null
}
type SystemStats = {
  generatedAt: string
  api?: {
    gemini: ApiEntry
    youtube: ApiEntry
    supadata: ApiEntry
    transcriptapi: ApiEntry
  }
}
// 이메일 광고 클릭 집계 (/api/admin/ad-clicks 응답)
type AdClickStats = {
  proBanner: { today: number; total: number }
  partner: { today: number; total: number }
  bots: number
}
// 공유 기능 집계 (/api/admin/share-stats 응답)
type ShareStats = {
  alive: number
  total: number
  views: number
  signups: number
  recent7d: number
}

// 영상 단건 요약(/api/admin/summarize-one)의 실패 코드 → 화면 문구.
// 관리자 전용 내부 도구라 i18n 키를 만들지 않고 한국어로 둔다.
const SUMMARIZE_ONE_ERROR: Record<string, string> = {
  bad_url: '유튜브 주소를 인식하지 못했습니다.',
  no_video: '영상 정보를 가져오지 못했습니다.',
  no_transcript: '자막을 가져오지 못했습니다.',
  budget_reached: 'Gemini 비용 상한에 도달해 요약하지 않았습니다.',
}
const SUMMARIZE_ONE_ERROR_FALLBACK = '요약에 실패했습니다.'

export default function AdminSystemPage() {
  const router = useRouter()
  const { t, locale } = useTranslation()
  const [isAdmin, setIsAdmin] = useState(false)
  const [stats, setStats] = useState<SystemStats | null>(null)
  const [adStats, setAdStats] = useState<AdClickStats | null>(null)
  const [shareStats, setShareStats] = useState<ShareStats | null>(null)
  // 지출 요약 — /api/admin/expenses가 계산한 값을 그대로 쓴다(지출 화면과 같은 값).
  const [expenseSummary, setExpenseSummary] = useState<ExpenseSummary | null>(null)
  const [loading, setLoading] = useState(true)
  // 수동 발송 도구 — 본인(관리자) 계정 대상으로만 실행한다.
  const [adminUserId, setAdminUserId] = useState<string | null>(null)
  const [runResult, setRunResult] = useState<string | null>(null)
  const digestRun = usePending()
  // 영상 단건 요약 도구 — 관리자 본인이 가끔 쓰는 내부 도구라 i18n 없이 한국어로 둔다
  // (기존 관리자 화면과 같은 방식).
  const [oneUrl, setOneUrl] = useState('')
  const [oneResult, setOneResult] = useState<{ ok: boolean; text: string } | null>(null)
  const oneRun = usePending()

  const loadStats = useCallback(async () => {
    try {
      const res = await fetch('/api/admin/usage')
      if (res.ok) {
        setStats(await res.json())
      }
    } catch (e) {
      console.error('[admin/system] loadStats failed:', e)
    } finally {
      setLoading(false)
    }
  }, [])

  // 광고 클릭 집계 — 실패해도 페이지는 뜨고 0으로 표시(?? 0).
  const loadAdStats = useCallback(async () => {
    try {
      const res = await fetch('/api/admin/ad-clicks')
      if (res.ok) {
        setAdStats(await res.json())
      }
    } catch (e) {
      console.error('[admin/system] loadAdStats failed:', e)
    }
  }, [])

  // 공유 집계 — 광고 집계와 동일하게 실패해도 페이지는 뜨고 0으로 표시(?? 0).
  const loadShareStats = useCallback(async () => {
    try {
      const res = await fetch('/api/admin/share-stats')
      if (res.ok) {
        setShareStats(await res.json())
      }
    } catch (e) {
      console.error('[admin/system] loadShareStats failed:', e)
    }
  }, [])

  // 지출 요약 — 실패해도 페이지는 뜨고 0으로 표시(?? 0).
  const loadExpenseSummary = useCallback(async () => {
    try {
      const res = await fetch('/api/admin/expenses', { cache: 'no-store' })
      if (res.ok) {
        const data = await res.json()
        if (data?.summary) setExpenseSummary(data.summary)
      }
    } catch (e) {
      console.error('[admin/system] loadExpenseSummary failed:', e)
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    async function checkAdminAndLoad() {
      const { data: { user } } = await supabase.auth.getUser()
      if (cancelled) return
      if (!user) { router.push('/'); return }
      const adminEmails = (process.env.NEXT_PUBLIC_ADMIN_EMAILS ?? '')
        .split(',').map(e => e.trim().toLowerCase()).filter(Boolean)
      if (!adminEmails.includes((user.email ?? '').toLowerCase())) {
        router.push('/dashboard')
        return
      }
      setIsAdmin(true)
      setAdminUserId(user.id)
      await Promise.all([loadStats(), loadAdStats(), loadShareStats(), loadExpenseSummary()])
    }
    checkAdminAndLoad()
    return () => { cancelled = true }
  }, [router, loadStats, loadAdStats, loadShareStats, loadExpenseSummary])

  const nf = new Intl.NumberFormat(locale === 'ko' ? 'ko-KR' : 'en-US')
  const dateLocale = locale === 'ko' ? 'ko-KR' : 'en-US'

  // 로딩 스켈레톤의 상단바 자리 색 (실제 헤더는 AdminHeader가 렌더)
  const ADMIN_BAR_BG = '#0A0A0A'

  const cardStyle: React.CSSProperties = {
    background: 'var(--bg-card)',
    border: '0.5px solid var(--border)',
    borderRadius: 10,
    padding: 16,
  }
  const sectionTitleStyle: React.CSSProperties = {
    fontSize: 15, fontWeight: 600, margin: '0 0 12px', color: 'var(--text-primary)', letterSpacing: -0.2,
  }
  const gridStyle: React.CSSProperties = {
    display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 12,
  }
  // 사용률 색: 100%↑ 위험, 80%↑ 경고, 그 외 기본(흑백 accent). (--error는 없으므로 --danger 사용)
  const usageColor = (pct: number): string =>
    pct >= 100 ? 'var(--danger)' : pct >= 80 ? 'var(--warning)' : 'var(--accent)'
  const primaryBtn: React.CSSProperties = {
    padding: '8px 14px', borderRadius: 8, border: 'none',
    background: 'var(--accent)', color: 'var(--bg-card)',
    cursor: 'pointer', fontSize: 13, fontWeight: 600,
    fontFamily: 'inherit', whiteSpace: 'nowrap',
  }
  const pendingBtn: React.CSSProperties = {
    ...primaryBtn, cursor: 'not-allowed',
    background: 'var(--bg-subtle)', color: 'var(--text-muted)',
  }

  // 관리자 본인 계정으로 다이제스트 수동 발송 (다른 사용자 지정 불가).
  async function runDigestNow() {
    if (!adminUserId) return
    setRunResult(null)
    // 서버 maxDuration=60s + 네트워크/콜드스타트 여유 = 90s
    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), 90_000)
    try {
      const res = await fetch('/api/digest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: adminUserId, trigger: 'manual' }),
        signal: controller.signal,
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || !data.success) {
        setRunResult(t('adminSystem.runFailed'))
        return
      }
      if (data.empty) {
        setRunResult(t('adminSystem.runEmpty'))
        return
      }
      setRunResult(t('adminSystem.runResult', {
        processed: data.processed ?? data.succeeded ?? 0,
        total: data.total ?? 0,
      }))
    } catch (e: any) {
      console.error('[admin/system] runDigestNow failed:', e)
      setRunResult(e?.name === 'AbortError' ? t('adminSystem.runTimeout') : t('adminSystem.runFailed'))
    } finally {
      clearTimeout(timeoutId)
    }
  }

  // 유튜브 주소 하나를 요약해 관리자 메일로 발송 + 관리자 열람 기록에 추가.
  async function summarizeOne() {
    const url = oneUrl.trim()
    if (!url) return
    setOneResult(null)
    // 서버 maxDuration=60s + 네트워크/콜드스타트 여유 = 90s (수동 발송 도구와 같은 기준)
    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), 90_000)
    try {
      const res = await fetch('/api/admin/summarize-one', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url }),
        signal: controller.signal,
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || !data.ok) {
        setOneResult({ ok: false, text: SUMMARIZE_ONE_ERROR[data?.error] ?? SUMMARIZE_ONE_ERROR_FALLBACK })
        return
      }
      setOneResult({
        ok: true,
        text: `보냈습니다 · ${data.title ?? ''}${data.reused ? ' (기존 요약 재사용)' : ''} · ${
          data.added ? '열람 기록에 추가됨' : '열람 기록 추가 안 됨(이미 있음 또는 기록 실패)'
        }`,
      })
      setOneUrl('')
    } catch (e) {
      console.error('[admin/system] summarizeOne failed:', e)
      setOneResult({ ok: false, text: SUMMARIZE_ONE_ERROR_FALLBACK })
    } finally {
      clearTimeout(timeoutId)
    }
  }

  if (loading || !isAdmin || !stats) {
    return (
      <div style={{ minHeight: '100vh', background: 'var(--bg-primary)' }}>
        <div style={{ height: 56, background: ADMIN_BAR_BG }} />
        <div style={{ maxWidth: 1100, margin: '0 auto', padding: 24, color: 'var(--text-tertiary)', fontSize: 13, textAlign: 'center', marginTop: 40 }}>
          {t('admin.loading')}
        </div>
      </div>
    )
  }

  const s = stats // 위 가드로 여기서는 non-null이 보장됨

  return (
    <div style={{ minHeight: '100vh', background: 'var(--bg-primary)', fontFamily: 'var(--font-sans)' }}>
      <AdminHeader activeKey="system" />

      <main style={{ maxWidth: 1100, margin: '0 auto', padding: 24 }}>
        <div style={{ marginBottom: 20 }}>
          <h1 style={{ fontSize: 22, fontWeight: 600, margin: 0, color: 'var(--text-primary)', letterSpacing: -0.3 }}>
            {t('admin.sec4')}
          </h1>
          <div style={{ fontSize: 13, color: 'var(--text-tertiary)', marginTop: 6 }}>
            {new Date(s.generatedAt).toLocaleString(dateLocale)} · {t('admin.subtitle')}
          </div>
        </div>

        {/* ===== 외부 API 현황 ===== */}
        {s.api && (
          <section style={{ marginTop: 28 }}>
            <h2 style={sectionTitleStyle}>{t('adminSystem.apiSectionTitle')}</h2>
            <div style={gridStyle}>
              {([
                // secondMetric: 'avg30d'=최근 30일 하루평균(gemini/youtube), 'month'=이번 달 누적(supadata/transcriptapi)
                // 카드 전체가 각 대시보드로 이동하는 링크 → 인라인 링크·문구는 두지 않는다.
                { key: 'gemini', label: 'Gemini', desc: t('adminSystem.descGemini'), entry: s.api.gemini, secondMetric: 'avg30d' as const, dashUrl: 'https://aistudio.google.com' },
                { key: 'youtube', label: 'YouTube', desc: t('adminSystem.descYoutube'), entry: s.api.youtube, secondMetric: 'avg30d' as const, dashUrl: 'https://console.cloud.google.com' },
                { key: 'supadata', label: 'Supadata', desc: t('adminSystem.descSupadata'), entry: s.api.supadata, secondMetric: 'month' as const, dashUrl: 'https://supadata.ai' },
                { key: 'transcriptapi', label: 'TranscriptAPI', desc: t('adminSystem.descTranscript'), entry: s.api.transcriptapi, secondMetric: 'month' as const, dashUrl: 'https://transcriptapi.com' },
              ]).map(a => {
                const todayCount = a.entry?.today?.count ?? 0
                const monthCount = a.entry?.monthTotal ?? 0
                const avg30d = a.entry?.avg30d ?? 0
                const limit = a.entry?.limit ?? null
                const period = a.entry?.limitPeriod ?? null
                // 막대바 기준값: 월 한도면 이번 달 누적, 일일 한도면 오늘 사용량.
                const barCount = period === 'month' ? monthCount : todayCount
                const pct = limit && limit > 0 ? Math.round((barCount / limit) * 100) : 0
                const overColor = usageColor(pct)
                const barValueColor = pct >= 80 ? overColor : 'var(--text-primary)'
                const limitLabel = period === 'month' ? t('adminSystem.apiLimitMonthly') : t('adminSystem.apiLimitDaily')
                // 둘째 줄: gemini/youtube는 최근 30일 하루평균, 그 외는 이번 달 누적.
                const secondLabel = a.secondMetric === 'avg30d' ? t('adminSystem.apiUsageAvg30d') : t('adminSystem.apiUsageMonth')
                const secondValue = a.secondMetric === 'avg30d' ? nf.format(avg30d) : nf.format(monthCount)
                const rowStyle: React.CSSProperties = { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', marginTop: 6 }
                return (
                  <a key={a.key} href={a.dashUrl} target="_blank" rel="noopener noreferrer"
                    style={{ ...cardStyle, display: 'block', textDecoration: 'none', cursor: 'pointer' }}>
                    <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' }}>{a.label}</div>
                    <div style={{ fontSize: 11, color: 'var(--text-tertiary)', marginTop: 2 }}>{a.desc}</div>

                    {/* 오늘 사용량 + (하루평균 또는 이번 달 누적) */}
                    <div style={{ ...rowStyle, marginTop: 12 }}>
                      <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t('adminSystem.apiUsageToday')}</span>
                      <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' }}>{nf.format(todayCount)}</span>
                    </div>
                    <div style={rowStyle}>
                      <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>{secondLabel}</span>
                      <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' }}>{secondValue}</span>
                    </div>

                    {limit != null && (
                      <div style={{ marginTop: 10 }}>
                        <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between' }}>
                          <span style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>{limitLabel}</span>
                          <span style={{ fontSize: 11, fontWeight: 600, color: barValueColor }}>
                            {nf.format(barCount)} <span style={{ fontSize: 10.5, color: 'var(--text-muted)', fontWeight: 400 }}>/ {nf.format(limit)}</span>
                          </span>
                        </div>
                        <div style={{ height: 6, borderRadius: 999, background: 'var(--bg-subtle)', overflow: 'hidden', marginTop: 6 }}>
                          <div style={{ height: '100%', width: `${Math.min(pct, 100)}%`, background: overColor, borderRadius: 999 }} />
                        </div>
                      </div>
                    )}
                  </a>
                )
              })}
            </div>
          </section>
        )}

        {/* ===== 광고 클릭 현황 (다이제스트 메일 광고 슬롯) ===== */}
        <section style={{ marginTop: 28 }}>
          <h2 style={sectionTitleStyle}>{t('adminSystem.adSection')}</h2>
          <div style={gridStyle}>
            {([
              { key: 'proBanner', label: t('adminSystem.adProBanner'), stat: adStats?.proBanner },
              { key: 'partner', label: t('adminSystem.adPartner'), stat: adStats?.partner },
            ]).map(c => (
              <div key={c.key} style={cardStyle}>
                <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' }}>{c.label}</div>
                <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', marginTop: 12 }}>
                  <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t('adminSystem.adToday')}</span>
                  <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' }}>{nf.format(c.stat?.today ?? 0)}</span>
                </div>
                <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', marginTop: 6 }}>
                  <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t('adminSystem.adTotal')}</span>
                  <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' }}>{nf.format(c.stat?.total ?? 0)}</span>
                </div>
              </div>
            ))}
          </div>
        </section>

        {/* ===== 공유 현황 (공유 링크 생성·조회·유입) ===== */}
        <section style={{ marginTop: 28 }}>
          <h2 style={sectionTitleStyle}>{t('adminSystem.shareSection')}</h2>
          <div style={gridStyle}>
            {([
              { key: 'alive', label: t('adminSystem.shareAlive'), value: shareStats?.alive },
              { key: 'total', label: t('adminSystem.shareTotal'), value: shareStats?.total },
              { key: 'views', label: t('adminSystem.shareViews'), value: shareStats?.views },
              { key: 'signups', label: t('adminSystem.shareSignups'), value: shareStats?.signups },
              { key: 'recent7d', label: t('adminSystem.shareRecent7d'), value: shareStats?.recent7d },
            ]).map(c => (
              <div key={c.key} style={cardStyle}>
                <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' }}>{c.label}</div>
                <div style={{ fontSize: 20, fontWeight: 600, color: 'var(--text-primary)', marginTop: 10, letterSpacing: -0.3 }}>
                  {nf.format(c.value ?? 0)}
                </div>
              </div>
            ))}
          </div>
        </section>

        {/* ===== 지출 (값은 /api/admin/expenses 요약 — 지출 화면과 같은 계산) ===== */}
        <section style={{ marginTop: 28 }}>
          <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 12 }}>
            <h2 style={sectionTitleStyle}>지출</h2>
            <a href="/admin/expenses"
              onClick={e => { e.preventDefault(); router.push('/admin/expenses') }}
              style={{ fontSize: 12, color: 'var(--text-tertiary)', textDecoration: 'none', whiteSpace: 'nowrap' }}>
              지출 장부 열기 →
            </a>
          </div>
          <div style={gridStyle}>
            {([
              {
                key: 'month', label: '이번 달 지출',
                value: `${nf.format(expenseSummary?.thisMonth ?? 0)}원`,
                sub: expenseSummary ? `${expenseSummary.year}년 ${expenseSummary.month}월 · ${nf.format(expenseSummary.thisMonthCount)}건` : '',
              },
              {
                key: 'fixed', label: '월 고정비',
                value: `약 ${nf.format(expenseSummary?.monthlyFixed ?? 0)}원`,
                sub: '매월 항목 최근 금액 + 매년 항목 ÷ 12',
              },
              {
                key: 'year', label: '올해 누적',
                value: `${nf.format(expenseSummary?.yearTotal ?? 0)}원`,
                sub: expenseSummary ? `${expenseSummary.year}년 · ${nf.format(expenseSummary.yearCount)}건` : '',
              },
            ]).map(c => (
              <div key={c.key} style={cardStyle}>
                <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' }}>{c.label}</div>
                <div style={{ fontSize: 20, fontWeight: 600, color: 'var(--text-primary)', marginTop: 10, letterSpacing: -0.3 }}>
                  {c.value}
                </div>
                <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4, minHeight: 14 }}>{c.sub}</div>
              </div>
            ))}
          </div>
        </section>

        {/* ===== 실행 도구 (관리자 본인 계정 수동 발송) ===== */}
        <section style={{ marginTop: 28 }}>
          <h2 style={sectionTitleStyle}>{t('adminSystem.runSection')}</h2>
          <div style={cardStyle}>
            <div style={{ fontSize: 12, color: 'var(--text-tertiary)', marginBottom: 12, lineHeight: 1.6 }}>
              {t('adminSystem.runDesc')}
            </div>
            <button onClick={() => digestRun.run(runDigestNow)} disabled={digestRun.pending}
              style={digestRun.pending ? pendingBtn : primaryBtn}>
              {digestRun.pending ? t('adminSystem.runPending') : t('adminSystem.runCta')}
            </button>
            {runResult && (
              <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 10 }}>{runResult}</div>
            )}
          </div>

          {/* 영상 단건 요약 — 관리자 본인이 가끔 쓰는 내부 도구라 탭을 늘리지 않고 이 카드로 둔다.
              i18n 키 없이 한국어 하드코딩(기존 관리자 화면과 같은 방식). */}
          <div style={{ ...cardStyle, marginTop: 12 }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' }}>영상 단건 요약</div>
            <div style={{ fontSize: 12, color: 'var(--text-tertiary)', marginTop: 6, marginBottom: 12, lineHeight: 1.6 }}>
              유튜브 주소를 넣으면 요약해서 관리자 메일로 보내고 열람 기록에 추가합니다.
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <input
                value={oneUrl}
                onChange={e => setOneUrl(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter' && !oneRun.pending) oneRun.run(summarizeOne) }}
                placeholder="https://youtube.com/watch?v=..."
                style={{
                  flex: '1 1 240px', minWidth: 0,
                  background: 'var(--bg-subtle)', border: '0.5px solid var(--border)',
                  borderRadius: 8, padding: '8px 12px',
                  color: 'var(--text-primary)',
                  fontSize: 13, fontFamily: 'inherit', outline: 'none',
                }} />
              <button onClick={() => oneRun.run(summarizeOne)} disabled={oneRun.pending}
                style={oneRun.pending ? pendingBtn : primaryBtn}>
                {oneRun.pending ? '보내는 중…' : '요약 보내기'}
              </button>
            </div>
            {oneResult && (
              <div style={{ fontSize: 12, color: oneResult.ok ? 'var(--text-secondary)' : 'var(--warning)', marginTop: 10 }}>
                {oneResult.text}
              </div>
            )}
          </div>
        </section>

        {/* ===== 바로가기 링크 ===== */}
        <section style={{ marginTop: 28, marginBottom: 8 }}>
          <h2 style={sectionTitleStyle}>{t('adminSystem.linksSectionTitle')}</h2>
          <div style={gridStyle}>
            {([
              // 카드 클릭으로 이동 가능한 곳(Supadata·TranscriptAPI = 외부 API 카드)은 빼고, 카드가 없는 곳만 둔다.
              { url: 'https://console.cloud.google.com', label: t('adminSystem.linkGcp'), desc: t('adminSystem.linkGcpDesc') },
              { url: 'https://dash.cloudflare.com', label: t('adminSystem.linkCloudflare'), desc: t('adminSystem.linkCloudflareDesc') },
              { url: 'https://supabase.com/dashboard/project/rqoztfncbgxofxeyguxm', label: t('adminSystem.linkSupabase'), desc: t('adminSystem.linkSupabaseDesc') },
              { url: 'https://github.com/ReyPalpatine1/daily-digest', label: t('adminSystem.linkGithub'), desc: t('adminSystem.linkGithubDesc') },
              { url: 'https://dailyvideodigest.com', label: t('adminSystem.linkService'), desc: t('adminSystem.linkServiceDesc') },
            ]).map(l => (
              <a key={l.url} href={l.url} target="_blank" rel="noopener noreferrer"
                style={{ ...cardStyle, display: 'block', textDecoration: 'none' }}>
                <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' }}>{l.label}</div>
                <div style={{ fontSize: 11, color: 'var(--text-tertiary)', marginTop: 3 }}>{l.desc}</div>
              </a>
            ))}
          </div>
        </section>
      </main>
    </div>
  )
}
