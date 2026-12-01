'use client'

import React, { useState, useEffect, useCallback } from 'react'
import { supabase } from '@/lib/supabase'
import { useRouter } from 'next/navigation'
import { useTranslation } from '@/lib/i18n/useTranslation'
import { AdminHeader } from '@/components/AdminHeader'
import ConfirmModal, { ModalText } from '@/components/ConfirmModal'
import { usePending } from '@/lib/use-pending'
import {
  CYCLE_LABEL,
  kstToday,
  type ExpenseCycle,
  type ExpenseRow,
  type ExpenseSummary,
  type MonthlyRecurring,
  type VendorAverage,
} from '@/lib/expenses'

// 관리자 지출 장부 — 엑셀 장부를 그대로 옮긴 표 + 정기 지출 그래프.
// 관리자 전용 화면이라 문구는 한국어 하드코딩(i18n 키 없음 — 기존 단건 요약 카드와 같은 방식).
// 계산(요약·그래프 집계)은 모두 서버(/api/admin/expenses → lib/expenses.ts)가 하고 여기선 표시만 한다.

type ApiData = {
  ok: true
  year: number | 'all'
  years: number[]
  rows: ExpenseRow[]
  summary: ExpenseSummary
  monthlyRecurring: MonthlyRecurring[]
  vendorAverages: VendorAverage[]
}

type View = 'table' | 'chart'
const VIEW_KEY = 'ddv_admin_expense_view'

// 표 정렬(화면에서만 — API 순서는 그대로). 기본 = 날짜 오름차순.
type SortKey = 'date' | 'krw'
type SortDir = 'asc' | 'desc'
type SortState = { key: SortKey; dir: SortDir }
const SORT_KEY = 'ddv_admin_expense_sort'
const DEFAULT_SORT: SortState = { key: 'date', dir: 'asc' }

// 동점은 날짜 → created_at 오름차순으로 고정(같은 날 여러 건이 흔들리지 않게).
function sortRows(rows: ExpenseRow[], sort: SortState): ExpenseRow[] {
  const sign = sort.dir === 'asc' ? 1 : -1
  return [...rows].sort((a, b) => {
    if (sort.key === 'krw') {
      const d = (Number(a.krw_amount) || 0) - (Number(b.krw_amount) || 0)
      if (d !== 0) return d * sign
    } else if (a.spent_on !== b.spent_on) {
      return (a.spent_on < b.spent_on ? -1 : 1) * sign
    }
    if (a.spent_on !== b.spent_on) return a.spent_on < b.spent_on ? -1 : 1
    return a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0
  })
}

const METHOD_OPTIONS = ['사업자카드', '개인 신용카드']
const EVIDENCE_OPTIONS = ['영수증', '세금계산서', '없음']
const CYCLE_OPTIONS: ExpenseCycle[] = ['monthly', 'yearly', 'once']

const ERROR_TEXT: Record<string, string> = {
  bad_date: '날짜를 확인해 주세요.',
  item_required: '항목을 입력해 주세요.',
  bad_krw: '원화 금액은 0 이상의 정수로 입력해 주세요.',
  bad_cycle: '주기를 선택해 주세요.',
  bad_foreign: '외화 금액을 확인해 주세요.',
  not_found: '이미 삭제된 항목입니다.',
}
const ERROR_FALLBACK = '저장하지 못했습니다. 잠시 후 다시 시도해 주세요.'

type Form = {
  spent_on: string
  item: string
  vendor: string
  purpose: string
  foreign_amount: string
  currency: string
  krw_amount: string
  method: string
  cycle: ExpenseCycle
  evidence: string
  note: string
}

function emptyForm(): Form {
  return {
    spent_on: kstToday(),
    item: '', vendor: '', purpose: '',
    foreign_amount: '', currency: 'USD', krw_amount: '',
    method: METHOD_OPTIONS[0], cycle: 'monthly', evidence: EVIDENCE_OPTIONS[0], note: '',
  }
}

function formFromRow(r: ExpenseRow): Form {
  return {
    spent_on: r.spent_on,
    item: r.item ?? '',
    vendor: r.vendor ?? '',
    purpose: r.purpose ?? '',
    foreign_amount: r.foreign_amount != null ? String(r.foreign_amount) : '',
    currency: r.currency ?? 'USD',
    krw_amount: String(r.krw_amount ?? ''),
    method: r.method ?? '',
    cycle: r.cycle,
    evidence: r.evidence ?? '',
    note: r.note ?? '',
  }
}

const nf = new Intl.NumberFormat('ko-KR')
const nf2 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 })
const CURRENCY_SYMBOL: Record<string, string> = { USD: '$', EUR: '€', GBP: '£', JPY: '¥' }

function fmtDate(d: string): string {
  return d.replace(/-/g, '.')
}
function fmtForeign(amount: number | null, currency: string | null): string {
  if (amount == null) return ''
  const cur = (currency ?? '').toUpperCase()
  const sym = CURRENCY_SYMBOL[cur]
  return sym ? `${sym}${nf2.format(amount)}` : `${nf2.format(amount)}${cur ? ` ${cur}` : ''}`
}
// 막대 위 금액 — 폭이 좁아 만 단위로 줄인다.
function fmtCompact(n: number): string {
  if (n >= 10000) return `${nf2.format(Math.round(n / 1000) / 10)}만`
  return nf.format(n)
}

export default function AdminExpensesPage() {
  const router = useRouter()
  const { t } = useTranslation()
  const [isAdmin, setIsAdmin] = useState(false)
  const [year, setYear] = useState<number | 'all' | null>(null) // null = 서버 기본(KST 올해)
  const [data, setData] = useState<ApiData | null>(null)
  const [loadError, setLoadError] = useState(false)
  const [view, setView] = useState<View>('table')
  const [sort, setSort] = useState<SortState>(DEFAULT_SORT)
  // 편집 중인 행: 'new' = 추가 줄, 그 외 = 수정 중인 행 id
  const [editingId, setEditingId] = useState<string | null>(null)
  const [form, setForm] = useState<Form>(emptyForm)
  const [formError, setFormError] = useState<string | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<ExpenseRow | null>(null)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const saveRun = usePending()
  const deleteRun = usePending()

  // 표/그래프 선택 기억 — 저장소 접근 실패 시 표.
  useEffect(() => {
    try {
      const v = localStorage.getItem(VIEW_KEY)
      if (v === 'chart' || v === 'table') setView(v)
    } catch { /* 무시 */ }
  }, [])
  // 마지막 정렬 기억 — 저장소 접근 실패·값 이상 시 기본.
  useEffect(() => {
    try {
      const raw = localStorage.getItem(SORT_KEY)
      if (!raw) return
      const v = JSON.parse(raw)
      if ((v?.key === 'date' || v?.key === 'krw') && (v?.dir === 'asc' || v?.dir === 'desc')) setSort({ key: v.key, dir: v.dir })
    } catch { /* 무시 */ }
  }, [])
  // 날짜: 오름↔내림 토글(처음 누르면 오름차순). 원화: 큰 순↔작은 순 토글(처음 누르면 큰 순).
  function toggleSort(key: SortKey) {
    setSort(prev => {
      const next: SortState = prev.key === key
        ? { key, dir: prev.dir === 'asc' ? 'desc' : 'asc' }
        : { key, dir: key === 'krw' ? 'desc' : 'asc' }
      try { localStorage.setItem(SORT_KEY, JSON.stringify(next)) } catch { /* 무시 */ }
      return next
    })
  }
  function changeView(v: View) {
    setView(v)
    try { localStorage.setItem(VIEW_KEY, v) } catch { /* 무시 */ }
  }

  const load = useCallback(async (y: number | 'all' | null) => {
    try {
      const res = await fetch(`/api/admin/expenses${y == null ? '' : `?year=${y}`}`, { cache: 'no-store' })
      const json = await res.json().catch(() => null)
      if (!res.ok || !json?.ok) { setLoadError(true); return }
      setLoadError(false)
      setData(json as ApiData)
    } catch (e) {
      console.error('[admin/expenses] load failed:', e)
      setLoadError(true)
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    async function checkAdmin() {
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
    }
    checkAdmin()
    return () => { cancelled = true }
  }, [router])

  useEffect(() => {
    if (isAdmin) load(year)
  }, [isAdmin, year, load])

  const ADMIN_BAR_BG = '#0A0A0A'

  // ── 기존 관리자 토큰(/admin/system과 같은 값) ──
  const cardStyle: React.CSSProperties = {
    background: 'var(--bg-card)',
    border: '0.5px solid var(--border)',
    borderRadius: 10,
    padding: 16,
  }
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
  const secondaryBtn: React.CSSProperties = {
    padding: '8px 14px', borderRadius: 8,
    border: '0.5px solid var(--border)', background: 'var(--bg-card)',
    color: 'var(--text-secondary)', cursor: 'pointer',
    fontSize: 13, fontWeight: 500, fontFamily: 'inherit', whiteSpace: 'nowrap',
    textDecoration: 'none', display: 'inline-flex', alignItems: 'center',
  }
  const inputStyle: React.CSSProperties = {
    width: '100%', minWidth: 0, boxSizing: 'border-box',
    background: 'var(--bg-subtle)', border: '0.5px solid var(--border)',
    borderRadius: 6, padding: '5px 7px',
    color: 'var(--text-primary)', fontSize: 12, fontFamily: 'inherit', outline: 'none',
  }
  const thStyle: React.CSSProperties = {
    textAlign: 'left', fontSize: 11, fontWeight: 500, color: 'var(--text-tertiary)',
    padding: '8px 10px', borderBottom: '0.5px solid var(--border)', whiteSpace: 'nowrap',
  }
  const tdStyle: React.CSSProperties = {
    fontSize: 13, color: 'var(--text-primary)', padding: '8px 10px',
    borderBottom: '0.5px solid var(--border)', whiteSpace: 'nowrap', verticalAlign: 'middle',
  }
  const linkBtn: React.CSSProperties = {
    background: 'transparent', border: 'none', padding: 0,
    fontSize: 11, color: 'var(--text-tertiary)', cursor: 'pointer', fontFamily: 'inherit',
  }

  function startAdd() {
    setEditingId('new')
    setForm(emptyForm())
    setFormError(null)
  }
  function startEdit(r: ExpenseRow) {
    setEditingId(r.id)
    setForm(formFromRow(r))
    setFormError(null)
  }
  function cancelEdit() {
    setEditingId(null)
    setFormError(null)
  }

  async function save() {
    if (!editingId) return
    setFormError(null)
    const hasForeign = form.foreign_amount.trim() !== ''
    const payload = {
      ...form,
      currency: hasForeign ? form.currency : '',
      ...(editingId !== 'new' ? { id: editingId } : {}),
    }
    try {
      const res = await fetch('/api/admin/expenses', {
        method: editingId === 'new' ? 'POST' : 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok || !json?.ok) {
        setFormError(ERROR_TEXT[json?.error] ?? ERROR_FALLBACK)
        return
      }
      setEditingId(null)
      await load(year)
    } catch (e) {
      console.error('[admin/expenses] save failed:', e)
      setFormError(ERROR_FALLBACK)
    }
  }

  async function confirmDelete() {
    if (!deleteTarget) return
    setDeleteError(null)
    try {
      const res = await fetch(`/api/admin/expenses?id=${encodeURIComponent(deleteTarget.id)}`, { method: 'DELETE' })
      const json = await res.json().catch(() => ({}))
      if (!res.ok || !json?.ok) {
        setDeleteError(ERROR_TEXT[json?.error] ?? '삭제하지 못했습니다. 잠시 후 다시 시도해 주세요.')
        return
      }
      if (editingId === deleteTarget.id) setEditingId(null)
      setDeleteTarget(null)
      await load(year)
    } catch (e) {
      console.error('[admin/expenses] delete failed:', e)
      setDeleteError('삭제하지 못했습니다. 잠시 후 다시 시도해 주세요.')
    }
  }

  if (!isAdmin || (!data && !loadError)) {
    return (
      <div style={{ minHeight: '100vh', background: 'var(--bg-primary)' }}>
        <div style={{ height: 56, background: ADMIN_BAR_BG }} />
        <div style={{ maxWidth: 1100, margin: '0 auto', padding: 24, color: 'var(--text-tertiary)', fontSize: 13, textAlign: 'center', marginTop: 40 }}>
          {t('admin.loading')}
        </div>
      </div>
    )
  }

  // 선택 연도: 서버가 돌려준 값(첫 로드 시 KST 올해)
  const selectedYear: number | 'all' = year ?? data?.year ?? 'all'
  const yearOptions: (number | 'all')[] = (() => {
    const ys = new Set<number>(data?.years ?? [])
    if (typeof selectedYear === 'number') ys.add(selectedYear)
    return [...[...ys].sort((a, b) => b - a), 'all']
  })()
  const rows = data?.rows ?? []
  const sortedRows = sortRows(rows, sort)
  // 추가 줄: 날짜 내림차순이면 맨 위, 그 외엔 맨 아래(합계 위).
  const newRowOnTop = sort.key === 'date' && sort.dir === 'desc'
  const total = rows.reduce((s, r) => s + (Number(r.krw_amount) || 0), 0)
  const csvHref = `/api/admin/expenses?year=${selectedYear}&format=csv`

  const setField = <K extends keyof Form>(k: K, v: Form[K]) => setForm(f => ({ ...f, [k]: v }))

  // 편집 줄(추가·수정 공용). 열 구성은 표와 같다.
  const renderEditRow = (key: string) => {
    const withCurrent = (opts: string[], cur: string) => (cur && !opts.includes(cur) ? [cur, ...opts] : opts)
    return (
      <React.Fragment key={key}>
        <tr style={{ background: 'var(--bg-subtle)' }}>
          <td style={tdStyle}>
            <input type="date" value={form.spent_on} onChange={e => setField('spent_on', e.target.value)} style={{ ...inputStyle, width: 130 }} />
          </td>
          <td style={tdStyle}><input value={form.item} onChange={e => setField('item', e.target.value)} placeholder="항목" style={{ ...inputStyle, width: 80 }} /></td>
          <td style={tdStyle}><input value={form.vendor} onChange={e => setField('vendor', e.target.value)} placeholder="거래처" style={{ ...inputStyle, width: 100 }} /></td>
          <td style={tdStyle}><input value={form.purpose} onChange={e => setField('purpose', e.target.value)} placeholder="용도" style={{ ...inputStyle, width: 140 }} /></td>
          <td style={tdStyle}>
            <div style={{ display: 'flex', gap: 4 }}>
              <input value={form.foreign_amount} onChange={e => setField('foreign_amount', e.target.value)} inputMode="decimal" placeholder="외화" style={{ ...inputStyle, width: 64 }} />
              <input value={form.currency} onChange={e => setField('currency', e.target.value)} placeholder="USD" style={{ ...inputStyle, width: 46 }} />
            </div>
          </td>
          <td style={tdStyle}>
            <input value={form.krw_amount} onChange={e => setField('krw_amount', e.target.value)} inputMode="numeric" placeholder="원화" style={{ ...inputStyle, width: 90, textAlign: 'right' }} />
          </td>
          <td style={tdStyle}>
            <select value={form.method} onChange={e => setField('method', e.target.value)} style={{ ...inputStyle, width: 110 }}>
              {withCurrent(METHOD_OPTIONS, form.method).map(o => <option key={o} value={o}>{o}</option>)}
            </select>
          </td>
          <td style={tdStyle}>
            <select value={form.cycle} onChange={e => setField('cycle', e.target.value as ExpenseCycle)} style={{ ...inputStyle, width: 70 }}>
              {CYCLE_OPTIONS.map(c => <option key={c} value={c}>{CYCLE_LABEL[c]}</option>)}
            </select>
          </td>
          <td style={tdStyle}>
            <select value={form.evidence} onChange={e => setField('evidence', e.target.value)} style={{ ...inputStyle, width: 96 }}>
              {withCurrent(EVIDENCE_OPTIONS, form.evidence).map(o => <option key={o} value={o}>{o}</option>)}
            </select>
          </td>
          <td style={tdStyle}><input value={form.note} onChange={e => setField('note', e.target.value)} placeholder="비고" style={{ ...inputStyle, width: 120 }} /></td>
          <td style={tdStyle}>
            <div style={{ display: 'flex', gap: 6 }}>
              <button onClick={() => saveRun.run(save)} disabled={saveRun.pending}
                style={{ ...(saveRun.pending ? pendingBtn : primaryBtn), padding: '5px 10px', fontSize: 12 }}>
                {saveRun.pending ? '저장 중…' : '저장'}
              </button>
              <button onClick={cancelEdit} disabled={saveRun.pending}
                style={{ ...secondaryBtn, padding: '5px 10px', fontSize: 12 }}>
                취소
              </button>
            </div>
          </td>
        </tr>
        {formError && (
          <tr>
            <td colSpan={11} style={{ ...tdStyle, fontSize: 12, color: 'var(--warning)' }}>{formError}</td>
          </tr>
        )}
      </React.Fragment>
    )
  }

  const COLS: { label: string; align?: 'right'; sortKey?: SortKey }[] = [
    { label: '날짜', sortKey: 'date' }, { label: '항목' }, { label: '거래처' }, { label: '용도' },
    { label: '외화' }, { label: '원화(원)', align: 'right', sortKey: 'krw' }, { label: '결제수단' },
    { label: '주기' }, { label: '증빙' }, { label: '비고' }, { label: '' },
  ]

  const tableView = (
    <div style={{ ...cardStyle, padding: 0, overflowX: 'auto' }}>
      <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 960 }}>
        <thead>
          <tr>
            {COLS.map((c, i) => {
              if (!c.sortKey) return <th key={i} style={{ ...thStyle, textAlign: c.align ?? 'left' }}>{c.label}</th>
              const active = sort.key === c.sortKey
              const sk = c.sortKey
              return (
                <th key={i} style={{ ...thStyle, textAlign: c.align ?? 'left', padding: 0 }}>
                  <button onClick={() => toggleSort(sk)}
                    style={{
                      background: 'transparent', border: 'none', cursor: 'pointer', fontFamily: 'inherit',
                      width: '100%', padding: '8px 10px', textAlign: c.align ?? 'left',
                      fontSize: 11, fontWeight: active ? 600 : 500,
                      color: active ? 'var(--text-primary)' : 'var(--text-tertiary)', whiteSpace: 'nowrap',
                    }}>
                    {c.label}{' '}
                    <span style={{ color: active ? 'var(--text-primary)' : 'var(--text-muted)' }}>
                      {active ? (sort.dir === 'asc' ? '▲' : '▼') : '⇅'}
                    </span>
                  </button>
                </th>
              )
            })}
          </tr>
        </thead>
        <tbody>
          {editingId === 'new' && newRowOnTop && renderEditRow('new')}
          {sortedRows.map(r =>
            editingId === r.id ? renderEditRow(r.id) : (
              <tr key={r.id}>
                <td style={{ ...tdStyle, fontVariantNumeric: 'tabular-nums' }}>{fmtDate(r.spent_on)}</td>
                <td style={tdStyle}>{r.item}</td>
                <td style={tdStyle}>{r.vendor ?? ''}</td>
                <td style={tdStyle}>{r.purpose ?? ''}</td>
                <td style={{ ...tdStyle, color: 'var(--text-tertiary)', fontVariantNumeric: 'tabular-nums' }}>{fmtForeign(r.foreign_amount, r.currency)}</td>
                <td style={{ ...tdStyle, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{nf.format(r.krw_amount)}</td>
                <td style={tdStyle}>{r.method ?? ''}</td>
                <td style={tdStyle}>{CYCLE_LABEL[r.cycle] ?? r.cycle}</td>
                <td style={tdStyle}>{r.evidence ?? ''}</td>
                <td style={{ ...tdStyle, color: 'var(--text-secondary)' }}>{r.note ?? ''}</td>
                <td style={tdStyle}>
                  <span style={{ display: 'inline-flex', gap: 4, alignItems: 'center', fontSize: 11, color: 'var(--text-muted)' }}>
                    <button style={linkBtn} onClick={() => startEdit(r)}>수정</button>
                    ·
                    <button style={linkBtn} onClick={() => { setDeleteError(null); setDeleteTarget(r) }}>삭제</button>
                  </span>
                </td>
              </tr>
            )
          )}
          {editingId === 'new' && !newRowOnTop && renderEditRow('new')}
          {rows.length === 0 && editingId !== 'new' && (
            <tr>
              <td colSpan={11} style={{ ...tdStyle, textAlign: 'center', color: 'var(--text-tertiary)', padding: '24px 10px' }}>
                지출 내역이 없습니다.
              </td>
            </tr>
          )}
          <tr>
            <td colSpan={5} style={{ ...tdStyle, borderTop: '1px solid var(--text-primary)', borderBottom: 'none', fontWeight: 600 }}>
              합계 ({nf.format(rows.length)}건)
            </td>
            <td style={{ ...tdStyle, borderTop: '1px solid var(--text-primary)', borderBottom: 'none', textAlign: 'right', fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>
              {nf.format(total)}
            </td>
            <td colSpan={5} style={{ ...tdStyle, borderTop: '1px solid var(--text-primary)', borderBottom: 'none' }} />
          </tr>
        </tbody>
      </table>
    </div>
  )

  const monthly = data?.monthlyRecurring ?? []
  const vendorAvgs = data?.vendorAverages ?? []

  const chartView = (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 420px), 1fr))', gap: 12 }}>
      <div style={cardStyle}>
        <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' }}>월별 지출</div>
        <div style={{ fontSize: 11, color: 'var(--text-tertiary)', marginTop: 2 }}>매월 항목 합계 · 막대에 마우스를 올리면 거래처별 내역</div>
        <MonthlyBars data={monthly} />
      </div>
      <div style={cardStyle}>
        <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' }}>거래처별 월평균</div>
        <div style={{ fontSize: 11, color: 'var(--text-tertiary)', marginTop: 2 }}>
          {selectedYear === 'all' ? '전체 기간' : `${selectedYear}년`} · 1회 지출 제외 · 매년 항목은 ÷12
        </div>
        <VendorAverageTable data={vendorAvgs} />
      </div>
    </div>
  )

  const segBtn = (active: boolean): React.CSSProperties => ({
    padding: '5px 12px', borderRadius: 6, border: 'none',
    background: active ? 'var(--bg-card)' : 'transparent',
    color: active ? 'var(--text-primary)' : 'var(--text-tertiary)',
    fontWeight: active ? 600 : 400,
    fontSize: 12, cursor: 'pointer', fontFamily: 'inherit',
  })

  return (
    <div style={{ minHeight: '100vh', background: 'var(--bg-primary)', fontFamily: 'var(--font-sans)' }}>
      <AdminHeader activeKey="expenses" />

      <main style={{ maxWidth: 1100, margin: '0 auto', padding: 24 }}>
        <div style={{ marginBottom: 20 }}>
          <h1 style={{ fontSize: 22, fontWeight: 600, margin: 0, color: 'var(--text-primary)', letterSpacing: -0.3 }}>
            지출
          </h1>
        </div>

        {/* 상단 한 줄: 연도 · 표/그래프 · (오른쪽) 엑셀 · 추가 */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
          <select
            value={String(selectedYear)}
            onChange={e => { setEditingId(null); setYear(e.target.value === 'all' ? 'all' : Number(e.target.value)) }}
            style={{
              background: 'var(--bg-card)', border: '0.5px solid var(--border)', borderRadius: 8,
              padding: '7px 10px', color: 'var(--text-primary)', fontSize: 13, fontFamily: 'inherit', outline: 'none',
            }}>
            {yearOptions.map(y => (
              <option key={String(y)} value={String(y)}>{y === 'all' ? '전체' : `${y}년`}</option>
            ))}
          </select>
          <div style={{ display: 'inline-flex', background: 'var(--bg-subtle)', borderRadius: 8, padding: 2 }}>
            <button style={segBtn(view === 'table')} onClick={() => changeView('table')}>표</button>
            <button style={segBtn(view === 'chart')} onClick={() => changeView('chart')}>그래프</button>
          </div>
          <div style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
            <a href={csvHref} download style={secondaryBtn}>엑셀로 내려받기</a>
            <button
              onClick={() => { if (view !== 'table') changeView('table'); startAdd() }}
              disabled={editingId === 'new'}
              style={editingId === 'new' ? pendingBtn : primaryBtn}>
              + 추가
            </button>
          </div>
        </div>

        {loadError && (
          <div style={{ fontSize: 12, color: 'var(--warning)', marginBottom: 12 }}>
            지출 내역을 불러오지 못했습니다. 새로고침해 주세요.
          </div>
        )}

        {view === 'table' ? tableView : chartView}
      </main>

      {deleteTarget && (
        <ConfirmModal
          title="이 지출을 삭제할까요?"
          cancelLabel="취소"
          confirmLabel="삭제"
          busy={deleteRun.pending}
          onCancel={() => setDeleteTarget(null)}
          onConfirm={() => deleteRun.run(confirmDelete)}>
          <ModalText>
            {fmtDate(deleteTarget.spent_on)} · {deleteTarget.vendor || deleteTarget.item} · {nf.format(deleteTarget.krw_amount)}원
          </ModalText>
          {deleteError && (
            <div style={{ fontSize: 12, color: 'var(--warning)', marginTop: 8 }}>{deleteError}</div>
          )}
        </ConfirmModal>
      )}
    </div>
  )
}

// 월별 지출(매월 항목 합계) — 세로 막대. 마우스(또는 탭)로 거래처별 내역 툴팁.
function MonthlyBars({ data }: { data: MonthlyRecurring[] }) {
  const [hover, setHover] = useState<number | null>(null)
  const max = Math.max(0, ...data.map(d => d.total))
  if (data.length === 0 || max === 0) {
    return <div style={{ fontSize: 12, color: 'var(--text-tertiary)', padding: '40px 0', textAlign: 'center' }}>정기 지출이 없습니다.</div>
  }
  const BAR_AREA = 160
  return (
    <div style={{ display: 'flex', alignItems: 'flex-end', gap: 4, marginTop: 16, position: 'relative' }}>
      {data.map((d, i) => {
        const [y, m] = d.month.split('-')
        const h = d.total > 0 ? Math.max(2, Math.round((d.total / max) * BAR_AREA)) : 0
        const active = hover === i
        // 툴팁이 카드 밖으로 나가지 않게 양 끝 막대는 안쪽으로 정렬
        const tipAlign: React.CSSProperties =
          i < 2 ? { left: 0 } : i >= data.length - 2 ? { right: 0 } : { left: '50%', transform: 'translateX(-50%)' }
        return (
          <div key={d.month}
            onMouseEnter={() => setHover(i)}
            onMouseLeave={() => setHover(h0 => (h0 === i ? null : h0))}
            onClick={() => setHover(h0 => (h0 === i ? null : i))}
            style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', position: 'relative', cursor: 'default' }}>
            <div style={{ fontSize: 10, color: 'var(--text-secondary)', marginBottom: 4, whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums', minHeight: 13 }}>
              {d.total > 0 ? fmtCompact(d.total) : ''}
            </div>
            <div style={{ width: '100%', maxWidth: 28, height: BAR_AREA, background: 'var(--bg-subtle)', borderRadius: 4, display: 'flex', alignItems: 'flex-end', overflow: 'hidden' }}>
              <div style={{ width: '100%', height: h, background: 'var(--text-primary)', opacity: hover == null || active ? 1 : 0.55, transition: 'opacity 0.15s' }} />
            </div>
            <div style={{ fontSize: 10.5, color: 'var(--text-tertiary)', marginTop: 6, whiteSpace: 'nowrap' }}>{Number(m)}월</div>
            {active && d.vendors.length > 0 && (
              <div style={{
                position: 'absolute', bottom: '100%', marginBottom: 6, zIndex: 5, ...tipAlign,
                background: 'var(--bg-card)', border: '0.5px solid var(--border)', borderRadius: 8,
                boxShadow: 'var(--shadow-lg)', padding: '8px 10px', minWidth: 150, pointerEvents: 'none',
              }}>
                <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 4, whiteSpace: 'nowrap' }}>
                  {y}년 {Number(m)}월 · {nf.format(d.total)}원
                </div>
                {d.vendors.map(v => (
                  <div key={v.vendor} style={{ display: 'flex', justifyContent: 'space-between', gap: 12, fontSize: 11, color: 'var(--text-secondary)', whiteSpace: 'nowrap', marginTop: 2 }}>
                    <span>{v.vendor}</span>
                    <span style={{ fontVariantNumeric: 'tabular-nums' }}>{nf.format(v.amount)}원</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

// 거래처별 월평균 — 작은 표(월평균 큰 순, 값은 서버 computeVendorAverages 그대로).
function VendorAverageTable({ data }: { data: VendorAverage[] }) {
  if (data.length === 0) {
    return <div style={{ fontSize: 12, color: 'var(--text-tertiary)', padding: '40px 0', textAlign: 'center' }}>정기 지출이 없습니다.</div>
  }
  const max = Math.max(0, ...data.map(d => d.monthlyAvg))
  const total = data.reduce((sum, d) => sum + d.monthlyAvg, 0)
  const th: React.CSSProperties = {
    fontSize: 11.5, fontWeight: 500, color: 'var(--text-tertiary)', textAlign: 'left',
    padding: '6px 8px', borderBottom: '0.5px solid var(--border-light)', whiteSpace: 'nowrap',
  }
  const td: React.CSSProperties = {
    fontSize: 12, color: 'var(--text-primary)', padding: '7px 8px',
    borderBottom: '0.5px solid var(--border-light)', whiteSpace: 'nowrap', verticalAlign: 'middle',
  }
  const grey: React.CSSProperties = { ...td, color: 'var(--text-tertiary)' }
  const totalTd: React.CSSProperties = { ...td, borderTop: '1px solid var(--text-primary)', borderBottom: 'none', fontWeight: 700 }
  const countText = (d: VendorAverage) =>
    [d.monthlyCount > 0 ? `매월 ${d.monthlyCount}회` : '', d.yearlyCount > 0 ? `매년 ${d.yearlyCount}회` : '']
      .filter(Boolean).join(' + ')
  return (
    <div style={{ marginTop: 12, overflowX: 'auto' }}>
      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
        <thead>
          <tr>
            <th style={th}>거래처</th>
            <th style={{ ...th, textAlign: 'right' }}>월평균(원)</th>
            <th style={{ ...th, textAlign: 'right' }}>최근 결제</th>
            <th style={th}>결제</th>
          </tr>
        </thead>
        <tbody>
          {data.map(d => (
            <tr key={d.vendor}>
              <td style={{ ...td, maxWidth: 120, overflow: 'hidden', textOverflow: 'ellipsis' }}>{d.vendor}</td>
              <td style={{ ...td, textAlign: 'right' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 8 }}>
                  <div style={{ width: 70, height: 6, borderRadius: 999, background: 'var(--bg-subtle)', overflow: 'hidden', flexShrink: 0 }}>
                    <div style={{ width: `${max > 0 ? (d.monthlyAvg / max) * 100 : 0}%`, height: '100%', background: 'var(--text-primary)', borderRadius: 999 }} />
                  </div>
                  <span style={{ fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>{nf.format(d.monthlyAvg)}</span>
                </div>
              </td>
              <td style={{ ...grey, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{nf.format(d.latest)}</td>
              <td style={grey}>{countText(d)}</td>
            </tr>
          ))}
          <tr>
            <td style={totalTd}>합계</td>
            <td style={{ ...totalTd, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{nf.format(total)}</td>
            <td style={totalTd} />
            <td style={totalTd} />
          </tr>
        </tbody>
      </table>
    </div>
  )
}
