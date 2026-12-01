// 관리자 지출 장부(expenses) 계산 규칙 — 서버(/api/admin/expenses)에서만 계산하고,
// 지출 화면(/admin/expenses)과 시스템 탭(/admin/system)은 그 응답을 그대로 쓴다.
// 화면마다 계산이 갈라지지 않도록 규칙은 이 파일 하나에만 둔다.
//
// 날짜 기준은 모두 KST다(spent_on은 date 컬럼 — 시간대 없는 'YYYY-MM-DD').

export const EXPENSE_CYCLES = ['monthly', 'yearly', 'once'] as const
export type ExpenseCycle = (typeof EXPENSE_CYCLES)[number]

export const CYCLE_LABEL: Record<ExpenseCycle, string> = {
  monthly: '매월',
  yearly: '매년',
  once: '1회',
}

export type ExpenseRow = {
  id: string
  spent_on: string // 'YYYY-MM-DD'
  item: string
  vendor: string | null
  purpose: string | null
  foreign_amount: number | null
  currency: string | null
  krw_amount: number
  method: string | null
  cycle: ExpenseCycle
  evidence: string | null
  note: string | null
  created_at: string
  updated_at: string
}

export type ExpenseSummary = {
  year: number // KST 올해
  month: number // KST 이번 달(1~12)
  thisMonth: number
  thisMonthCount: number
  yearTotal: number
  yearCount: number
  monthlyFixed: number
}

// 거래처별 월평균(지출 화면 그래프 보기의 오른쪽 카드).
export type VendorAverage = {
  vendor: string
  monthlyAvg: number // 매월 평균 + 매년 평균÷12, 반올림 정수
  latest: number // 가장 최근 1건 금액
  monthlyCount: number
  yearlyCount: number
}

export type MonthlyRecurring = {
  month: string // 'YYYY-MM'
  total: number
  vendors: { vendor: string; amount: number }[] // 큰 순
}

// 해지된 구독이 고정비에 계속 잡히지 않게 하는 기간 조건(가장 최근 1건이 이 일수 이내일 때만 반영).
const MONTHLY_WINDOW_DAYS = 62
const YEARLY_WINDOW_DAYS = 400
const NO_VENDOR = '(거래처 없음)'

const KST_OFFSET_MS = 9 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

// KST 기준 오늘 'YYYY-MM-DD'
export function kstToday(now: Date = new Date()): string {
  return new Date(now.getTime() + KST_OFFSET_MS).toISOString().slice(0, 10)
}

// 'YYYY-MM-DD' 두 날짜 사이 일수(b - a). 시간대 영향 없이 UTC 자정끼리 비교한다.
function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS)
}

function vendorName(v: string | null): string {
  const s = (v ?? '').trim()
  return s || NO_VENDOR
}

function sortedVendors(map: Map<string, number>): { vendor: string; amount: number }[] {
  return [...map.entries()]
    .map(([vendor, amount]) => ({ vendor, amount }))
    .sort((a, b) => b.amount - a.amount || a.vendor.localeCompare(b.vendor))
}

// 최근(spent_on, created_at) 순 비교 — 같은 날이면 나중에 넣은 것이 최근.
function isNewer(a: ExpenseRow, b: ExpenseRow): boolean {
  if (a.spent_on !== b.spent_on) return a.spent_on > b.spent_on
  return a.created_at > b.created_at
}

// 요약 3개 + 거래처별 월 고정비 구성.
//  - thisMonth: KST 이번 달 spent_on 합계(모든 주기)
//  - yearTotal: KST 올해 합계(모든 주기)
//  - monthlyFixed: (vendor+purpose)별 가장 최근 1건 기준. monthly면 금액(최근 62일 이내만),
//    yearly면 금액/12(최근 400일 이내만), once 제외. 항목별로 반올림한 정수를 더한다.
export function computeExpenseSummary(rows: ExpenseRow[], now: Date = new Date()): ExpenseSummary {
  const today = kstToday(now)
  const yearStr = today.slice(0, 4)
  const monthStr = today.slice(0, 7)

  let thisMonth = 0, thisMonthCount = 0, yearTotal = 0, yearCount = 0
  for (const r of rows) {
    const amt = Number(r.krw_amount) || 0
    if (r.spent_on.startsWith(monthStr)) { thisMonth += amt; thisMonthCount++ }
    if (r.spent_on.startsWith(yearStr)) { yearTotal += amt; yearCount++ }
  }

  // (vendor+purpose)별 가장 최근 정기(monthly/yearly) 1건. 미래 날짜는 아직 나가지 않은 돈이라 제외.
  const latest = new Map<string, ExpenseRow>()
  for (const r of rows) {
    if (r.cycle !== 'monthly' && r.cycle !== 'yearly') continue
    if (r.spent_on > today) continue
    const key = `${(r.vendor ?? '').trim()}\u0000${(r.purpose ?? '').trim()}`
    const prev = latest.get(key)
    if (!prev || isNewer(r, prev)) latest.set(key, r)
  }

  let monthlyFixed = 0
  for (const r of latest.values()) {
    const age = daysBetween(r.spent_on, today)
    const amt = Number(r.krw_amount) || 0
    let monthly = 0
    if (r.cycle === 'monthly' && age <= MONTHLY_WINDOW_DAYS) monthly = Math.round(amt)
    else if (r.cycle === 'yearly' && age <= YEARLY_WINDOW_DAYS) monthly = Math.round(amt / 12)
    if (monthly <= 0) continue
    monthlyFixed += monthly
  }

  return {
    year: Number(yearStr),
    month: Number(today.slice(5, 7)),
    thisMonth,
    thisMonthCount,
    yearTotal,
    yearCount,
    monthlyFixed,
  }
}

// 거래처별 월평균 — 선택 연도('all'이면 전체)의 행 중 once 제외.
//  - 거래처(vendor, 없으면 item)별로 monthly 행 평균(합/건수) + yearly 행 평균(합/건수)/12, 반올림 정수.
//  - latest: 그 거래처 행 중 spent_on 최신(같은 날이면 나중에 넣은 것) 1건의 금액.
//  ※ monthlyFixed와 달리 62일·400일 기간 조건을 쓰지 않는다 — 입력이 밀려도 0으로 떨어지지 않게.
export function computeVendorAverages(rows: ExpenseRow[], year: number | 'all'): VendorAverage[] {
  type Acc = { mSum: number; mCnt: number; ySum: number; yCnt: number; latest: ExpenseRow }
  const map = new Map<string, Acc>()
  for (const r of rows) {
    if (r.cycle === 'once') continue
    if (year !== 'all' && !r.spent_on.startsWith(`${year}-`)) continue
    const key = (r.vendor ?? '').trim() || (r.item ?? '').trim() || NO_VENDOR
    const amt = Number(r.krw_amount) || 0
    const acc = map.get(key) ?? { mSum: 0, mCnt: 0, ySum: 0, yCnt: 0, latest: r }
    if (r.cycle === 'monthly') { acc.mSum += amt; acc.mCnt++ }
    else if (r.cycle === 'yearly') { acc.ySum += amt; acc.yCnt++ }
    if (isNewer(r, acc.latest)) acc.latest = r
    map.set(key, acc)
  }
  return [...map.entries()]
    .map(([vendor, a]) => ({
      vendor,
      monthlyAvg: Math.round((a.mCnt ? a.mSum / a.mCnt : 0) + (a.yCnt ? a.ySum / a.yCnt / 12 : 0)),
      latest: Number(a.latest.krw_amount) || 0,
      monthlyCount: a.mCnt,
      yearlyCount: a.yCnt,
    }))
    .sort((a, b) => b.monthlyAvg - a.monthlyAvg || a.vendor.localeCompare(b.vendor))
}

// 월별 정기 지출 — cycle='monthly'만 월별 합계 + 그 달의 거래처별 내역.
//  - 연도 지정: 그 해 1월~12월(올해면 1월~이번 달)
//  - 'all': 최근 12개월(이번 달 포함)
export function computeMonthlyRecurring(
  rows: ExpenseRow[],
  year: number | 'all',
  now: Date = new Date()
): MonthlyRecurring[] {
  const today = kstToday(now)
  const curY = Number(today.slice(0, 4))
  const curM = Number(today.slice(5, 7))

  const months: string[] = []
  const pad = (m: number) => String(m).padStart(2, '0')
  if (year === 'all') {
    for (let i = 11; i >= 0; i--) {
      const idx = curY * 12 + (curM - 1) - i
      months.push(`${Math.floor(idx / 12)}-${pad((idx % 12) + 1)}`)
    }
  } else {
    const last = year === curY ? curM : 12
    if (year <= curY) for (let m = 1; m <= last; m++) months.push(`${year}-${pad(m)}`)
  }

  const buckets = new Map<string, Map<string, number>>(months.map(m => [m, new Map()]))
  for (const r of rows) {
    if (r.cycle !== 'monthly') continue
    const b = buckets.get(r.spent_on.slice(0, 7))
    if (!b) continue
    const v = vendorName(r.vendor)
    b.set(v, (b.get(v) ?? 0) + (Number(r.krw_amount) || 0))
  }

  return months.map(m => {
    const vendors = sortedVendors(buckets.get(m) ?? new Map())
    return { month: m, total: vendors.reduce((s, x) => s + x.amount, 0), vendors }
  })
}

// CSV(엑셀용) — UTF-8 BOM을 붙여 엑셀에서 한글이 깨지지 않게 한다.
// DB에 "내용" 컬럼이 없어 열은 11개다.
export const CSV_HEADERS = ['날짜', '항목', '거래처', '용도', '외화금액', '통화', '원화금액(원)', '결제수단', '주기', '증빙', '비고']

function csvCell(v: unknown): string {
  let s = v == null ? '' : String(v)
  // 엑셀 수식 주입 방지 — 문자열이 =,+,-,@로 시작하면 앞에 '를 붙인다(숫자 칸은 해당 없음).
  if (typeof v === 'string' && /^[=+\-@]/.test(s)) s = `'${s}`
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

const csvKrw = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 })
const csvForeignInt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 })
const csvForeignDec = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

// 외화: 정수면 소수점 없이, 아니면 소수 둘째 자리까지 + 천 단위 쉼표("22", "10.46", "1,234.50").
function csvForeign(v: number | null): string {
  if (v == null) return ''
  const n = Number(v)
  if (!Number.isFinite(n)) return ''
  return Number.isInteger(n) ? csvForeignInt.format(n) : csvForeignDec.format(n)
}

// 금액 칸은 쉼표가 든 숫자 문자열이라 csvCell이 따옴표로 감싼다(열 밀림 방지).
// 수식 방지는 문자열 칸 대상인데, 금액 문자열은 숫자·쉼표·점뿐이라 해당 없다.
export function toExpenseCsv(rows: ExpenseRow[]): string {
  const lines = [CSV_HEADERS.map(csvCell).join(',')]
  for (const r of rows) {
    lines.push([
      r.spent_on.replace(/-/g, '.'), r.item, r.vendor, r.purpose,
      csvForeign(r.foreign_amount), r.currency, csvKrw.format(Number(r.krw_amount) || 0),
      r.method, CYCLE_LABEL[r.cycle] ?? r.cycle, r.evidence, r.note,
    ].map(csvCell).join(','))
  }
  return '﻿' + lines.join('\r\n') + '\r\n'
}
