import { NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { getAuthedUser, isAdminEmail } from '@/lib/route-auth'
import {
  EXPENSE_CYCLES,
  computeExpenseSummary,
  computeMonthlyRecurring,
  computeVendorAverages,
  kstToday,
  toExpenseCsv,
  type ExpenseCycle,
  type ExpenseRow,
} from '@/lib/expenses'

// 관리자 지출 장부 API (expenses 테이블 — RLS 켜짐·정책 없음 = service_role 전용).
//  GET    ?year=2026|all            목록 + 요약(시스템 탭도 같은 값을 씀) + 그래프용 집계
//  GET    ?year=...&format=csv      선택 연도 CSV(UTF-8 BOM)
//  POST   {…}                       추가
//  PATCH  { id, … }                 수정
//  DELETE ?id=…  또는 { id }        삭제
// 계산 규칙은 lib/expenses.ts 한 곳에만 둔다.

const COLUMNS =
  'id, spent_on, item, vendor, purpose, foreign_amount, currency, krw_amount, method, cycle, evidence, note, created_at, updated_at'

// Cloudflare 호환: env는 함수 내부에서 읽는다.
function serviceClient() {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!
  const supabaseServiceRoleKey = process.env.SUPABASE_SERVICE_KEY!
  return createClient(supabaseUrl, supabaseServiceRoleKey)
}

async function requireAdmin(): Promise<NextResponse | null> {
  const user = await getAuthedUser()
  if (!user?.email) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!isAdminEmail(user.email)) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  return null
}

// RFC 5987 filename* 값 — encodeURIComponent가 남기는 ( ) ' * ! 도 퍼센트 인코딩한다
// (attr-char에 포함되지 않는 문자라 일부 브라우저가 이름을 버리고 폴백을 쓰지 않게).
function encodeRfc5987(s: string): string {
  return encodeURIComponent(s).replace(/['()*!]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
}

function bad(code: string) {
  return NextResponse.json({ ok: false, error: code }, { status: 400 })
}

// 'YYYY-MM-DD'이고 실제 존재하는 날짜인지.
function isValidDate(s: unknown): s is string {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false
  const d = new Date(`${s}T00:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s
}

function optText(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const s = v.trim()
  return s ? s : null
}

type ExpenseInput = Omit<ExpenseRow, 'id' | 'created_at' | 'updated_at'>

// 입력 검증·정규화. 실패하면 오류 코드 문자열을 돌려준다.
function parseInput(body: any): ExpenseInput | string {
  if (!isValidDate(body?.spent_on)) return 'bad_date'
  const item = optText(body?.item)
  if (!item) return 'item_required'

  const krwRaw = typeof body?.krw_amount === 'string' ? body.krw_amount.replace(/,/g, '').trim() : body?.krw_amount
  const krw = typeof krwRaw === 'number' ? krwRaw : krwRaw === '' || krwRaw == null ? NaN : Number(krwRaw)
  if (!Number.isInteger(krw) || krw < 0) return 'bad_krw'

  const cycle = body?.cycle
  if (!EXPENSE_CYCLES.includes(cycle)) return 'bad_cycle'

  let foreign: number | null = null
  const fRaw = typeof body?.foreign_amount === 'string' ? body.foreign_amount.replace(/,/g, '').trim() : body?.foreign_amount
  if (fRaw !== '' && fRaw != null) {
    const f = Number(fRaw)
    if (!Number.isFinite(f) || f < 0) return 'bad_foreign'
    foreign = f
  }
  const currency = optText(body?.currency)

  return {
    spent_on: body.spent_on,
    item,
    vendor: optText(body?.vendor),
    purpose: optText(body?.purpose),
    foreign_amount: foreign,
    currency: currency ? currency.toUpperCase() : null,
    krw_amount: krw,
    method: optText(body?.method),
    cycle: cycle as ExpenseCycle,
    evidence: optText(body?.evidence),
    note: optText(body?.note),
  }
}

export async function GET(request: Request) {
  const denied = await requireAdmin()
  if (denied) return denied

  const params = new URL(request.url).searchParams
  const now = new Date()
  const curYear = Number(kstToday(now).slice(0, 4))
  const yearParam = params.get('year')
  const year: number | 'all' =
    yearParam === 'all' ? 'all' : yearParam && /^\d{4}$/.test(yearParam) ? Number(yearParam) : curYear

  const { data, error } = await serviceClient()
    .from('expenses')
    .select(COLUMNS)
    .order('spent_on', { ascending: true })
    .order('created_at', { ascending: true })
  if (error) {
    console.error('[admin/expenses] 조회 실패:', error.message)
    return NextResponse.json({ ok: false, error: 'db_error' }, { status: 500 })
  }
  const all = ((data ?? []) as ExpenseRow[]).map(r => ({ ...r, krw_amount: Number(r.krw_amount) || 0 }))
  const rows = year === 'all' ? all : all.filter(r => r.spent_on.startsWith(`${year}-`))

  if (params.get('format') === 'csv') {
    // 파일 이름은 연도 선택과 무관하게 '내려받는 날(KST)' 기준. filename=은 ASCII 폴백,
    // filename*(RFC 5987)가 실제 한글 이름 — 브라우저는 filename*를 우선한다.
    const today = kstToday(now)
    const asciiName = `Daily Video Digest expenses (${today}).csv`
    const utf8Name = `Daily Video Digest 사업지출 장부 (${today}).csv`
    return new NextResponse(toExpenseCsv(rows), {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeRfc5987(utf8Name)}`,
        'Cache-Control': 'no-store',
      },
    })
  }

  // 데이터가 있는 연도들(내림차순)
  const years = [...new Set(all.map(r => Number(r.spent_on.slice(0, 4))))].sort((a, b) => b - a)

  return NextResponse.json({
    ok: true,
    year,
    years,
    rows,
    summary: computeExpenseSummary(all, now),
    monthlyRecurring: computeMonthlyRecurring(all, year, now),
    vendorAverages: computeVendorAverages(all, year),
  })
}

export async function POST(request: Request) {
  const denied = await requireAdmin()
  if (denied) return denied

  const body = await request.json().catch(() => null)
  const input = parseInput(body)
  if (typeof input === 'string') return bad(input)

  const { data, error } = await serviceClient().from('expenses').insert(input).select(COLUMNS).single()
  if (error) {
    console.error('[admin/expenses] 추가 실패:', error.message)
    return NextResponse.json({ ok: false, error: 'db_error' }, { status: 500 })
  }
  return NextResponse.json({ ok: true, row: data })
}

export async function PATCH(request: Request) {
  const denied = await requireAdmin()
  if (denied) return denied

  const body = await request.json().catch(() => null)
  const id = typeof body?.id === 'string' ? body.id : ''
  if (!id) return bad('id_required')
  const input = parseInput(body)
  if (typeof input === 'string') return bad(input)

  const { data, error } = await serviceClient()
    .from('expenses')
    .update({ ...input, updated_at: new Date().toISOString() })
    .eq('id', id)
    .select(COLUMNS)
    .maybeSingle()
  if (error) {
    console.error('[admin/expenses] 수정 실패:', error.message)
    return NextResponse.json({ ok: false, error: 'db_error' }, { status: 500 })
  }
  if (!data) return NextResponse.json({ ok: false, error: 'not_found' }, { status: 404 })
  return NextResponse.json({ ok: true, row: data })
}

export async function DELETE(request: Request) {
  const denied = await requireAdmin()
  if (denied) return denied

  let id = new URL(request.url).searchParams.get('id') ?? ''
  if (!id) {
    const body = await request.json().catch(() => null)
    id = typeof body?.id === 'string' ? body.id : ''
  }
  if (!id) return bad('id_required')

  const { data, error } = await serviceClient().from('expenses').delete().eq('id', id).select('id')
  if (error) {
    console.error('[admin/expenses] 삭제 실패:', error.message)
    return NextResponse.json({ ok: false, error: 'db_error' }, { status: 500 })
  }
  if (!data || data.length === 0) return NextResponse.json({ ok: false, error: 'not_found' }, { status: 404 })
  return NextResponse.json({ ok: true })
}
