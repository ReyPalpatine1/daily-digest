// 발송 상태 관리 (멱등성 + 동시성 방어 + 죽은 프로세스 복구).
// ⚠️ SUPABASE_SERVICE_KEY 사용 → 서버(라우트 핸들러)에서만 import.
//    (lib/supabase.ts는 브라우저/anon 클라이언트라 send_log 쓰기에 부적합)
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { DEFAULT_TIME_ZONE, dateKey, dateKeyStartUtc, nowUtc } from './time'

// Cloudflare Workers는 모듈 로드 시점에 process.env가 비어 있으므로(요청 처리 시점에 채워짐)
// service client를 최상단이 아니라 첫 사용 시점에 lazy 생성한다.
let _supabase: SupabaseClient | null = null
function getSupabase(): SupabaseClient {
  if (!_supabase) {
    _supabase = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_KEY!
    )
  }
  return _supabase
}

// 기존 `supabase.from(...)` 사용처를 그대로 두기 위해 Proxy로 인터페이스 유지.
const supabase: SupabaseClient = new Proxy({} as SupabaseClient, {
  get(_target, prop, receiver) {
    const client = getSupabase()
    const value = Reflect.get(client as object, prop, receiver)
    return typeof value === 'function' ? value.bind(client) : value
  },
})

// sending 상태가 이 시간을 넘기면 죽은 프로세스로 간주하고 재시도
const STALE_MINUTES = 5

// 정각 발송 시작 시도 (멱등성 + 동시실행 방어).
// 하루의 기준은 회원 시간대(timeZone)의 날짜다.
// 문자열 → 발송 진행 가능. 이 발송의 현지 날짜(sendDate) — 완료·실패 처리에 그대로 넘긴다.
// null   → 이미 완료(sent)이거나 다른 프로세스가 처리 중(sending, 5분 이내)
export async function tryStartScheduled(userId: string, timeZone: string): Promise<string | null> {
  const today = dateKey(nowUtc(), timeZone)

  // timezone 컬럼이 아직 없는 DB에서도 발송이 멈추지 않도록 '*'로 읽고,
  // 쓸 때는 DB 기본값(KST)과 다를 때만 timezone을 넣는다.
  const { data: existing } = await supabase
    .from('send_log')
    .select('*')
    .eq('user_id', userId)
    .eq('type', 'scheduled')
    .eq('send_date', today)
    .maybeSingle()

  if (existing) {
    if (existing.status === 'sent') return null // 이미 완료
    // 재시도 사이에 회원이 시간대를 바꿨으면 기록도 맞춘다
    const zonePatch = (existing.timezone ?? DEFAULT_TIME_ZONE) !== timeZone ? { timezone: timeZone } : {}
    if (existing.status === 'sending') {
      const elapsed = Date.now() - new Date(existing.started_at).getTime()
      if (elapsed < STALE_MINUTES * 60 * 1000) return null // 살아있음 → skip
      // 5분 초과 = 죽은 것 → sending 갱신 후 재시도
      await supabase
        .from('send_log')
        .update({ status: 'sending', started_at: nowUtc().toISOString(), ...zonePatch })
        .eq('id', existing.id)
      return today
    }
    // failed → 재시도
    await supabase
      .from('send_log')
      .update({ status: 'sending', started_at: nowUtc().toISOString(), error_message: null, ...zonePatch })
      .eq('id', existing.id)
    return today
  }

  // 서쪽 시간대로 바꾸면 현지 날짜가 하루 되돌아갈 수 있다. 더 뒤 날짜를 이미 보냈으면
  // 그 발송이 다룬 영상을 다시 보내게 되므로 건너뛴다.
  const { data: later } = await supabase
    .from('send_log')
    .select('id')
    .eq('user_id', userId)
    .eq('type', 'scheduled')
    .eq('status', 'sent')
    .gt('send_date', today)
    .limit(1)
  if (later?.length) return null

  // 신규 insert — partial unique index(user_id, send_date)가 동시성 방어
  const { error } = await supabase.from('send_log').insert({
    user_id: userId,
    type: 'scheduled',
    send_date: today,
    status: 'sending',
    ...(timeZone !== DEFAULT_TIME_ZONE ? { timezone: timeZone } : {}),
  })

  // unique 충돌 = 다른 cron이 먼저 시작 → skip
  if (error) return null
  return today
}

export type LastScheduledSent = { sendDate: string; timeZone: string; completedAt: string | null }

// sendDate 이전에 마지막으로 완료된 정기 발송. 없거나 조회에 실패하면 null.
export async function getLastScheduledSent(userId: string, sendDate: string): Promise<LastScheduledSent | null> {
  const { data, error } = await supabase
    .from('send_log')
    .select('*')
    .eq('user_id', userId)
    .eq('type', 'scheduled')
    .eq('status', 'sent')
    .lt('send_date', sendDate)
    .order('send_date', { ascending: false })
    .limit(1)
  if (error) console.error('[send-guard] 직전 발송 조회 실패:', error)
  const row = data?.[0]
  if (!row) return null
  return {
    sendDate: row.send_date,
    timeZone: row.timezone ?? DEFAULT_TIME_ZONE,
    completedAt: row.completed_at ?? null,
  }
}

// 정각 발송 완료 처리. sendDate는 tryStartScheduled가 돌려준 날짜
// (여기서 다시 계산하면 처리 중 자정을 넘겼을 때 다른 날을 마감하게 된다).
export async function markScheduledSent(userId: string, sendDate: string): Promise<void> {
  await supabase
    .from('send_log')
    .update({ status: 'sent', completed_at: nowUtc().toISOString() })
    .eq('user_id', userId)
    .eq('type', 'scheduled')
    .eq('send_date', sendDate)
}

// 정각 발송 실패 처리 (다음 cron 슬롯에서 재시도됨)
export async function markScheduledFailed(userId: string, sendDate: string, error: string): Promise<void> {
  await supabase
    .from('send_log')
    .update({ status: 'failed', error_message: error.slice(0, 500), completed_at: nowUtc().toISOString() })
    .eq('user_id', userId)
    .eq('type', 'scheduled')
    .eq('send_date', sendDate)
}

// ── 속보 발송 멱등성 (user_id, video_id) ─────────────────────
// 정각과 동일한 3단계 상태 + 5분 타임아웃 패턴. send_log type='breaking'.
export async function tryStartBreaking(userId: string, videoId: string): Promise<boolean> {
  const { data: existing } = await supabase
    .from('send_log')
    .select('id, status, started_at')
    .eq('user_id', userId)
    .eq('type', 'breaking')
    .eq('video_id', videoId)
    .maybeSingle()

  if (existing) {
    if (existing.status === 'sent') return false
    if (existing.status === 'sending') {
      const elapsed = Date.now() - new Date(existing.started_at).getTime()
      if (elapsed < STALE_MINUTES * 60 * 1000) return false
      await supabase
        .from('send_log')
        .update({ status: 'sending', started_at: nowUtc().toISOString() })
        .eq('id', existing.id)
      return true
    }
    // failed → 재시도
    await supabase
      .from('send_log')
      .update({ status: 'sending', started_at: nowUtc().toISOString(), error_message: null })
      .eq('id', existing.id)
    return true
  }

  // partial unique index (user_id, video_id) WHERE type='breaking'가 동시성 방어
  const { error } = await supabase.from('send_log').insert({
    user_id: userId,
    type: 'breaking',
    video_id: videoId,
    status: 'sending',
  })
  if (error) return false
  return true
}

export async function markBreakingSent(userId: string, videoId: string): Promise<void> {
  await supabase
    .from('send_log')
    .update({ status: 'sent', completed_at: nowUtc().toISOString() })
    .eq('user_id', userId)
    .eq('type', 'breaking')
    .eq('video_id', videoId)
}

export async function markBreakingFailed(userId: string, videoId: string, error: string): Promise<void> {
  await supabase
    .from('send_log')
    .update({ status: 'failed', error_message: error.slice(0, 500), completed_at: nowUtc().toISOString() })
    .eq('user_id', userId)
    .eq('type', 'breaking')
    .eq('video_id', videoId)
}

// 수동("지금 실행하기") 발송 기록 — 통계용, 멱등성과 무관(unique 제약 없음).
// 실패해도 발송 흐름을 막지 않도록 best-effort.
export async function logManualSend(userId: string): Promise<void> {
  try {
    await supabase.from('send_log').insert({
      user_id: userId,
      type: 'manual',
      status: 'sent',
      completed_at: nowUtc().toISOString(),
    })
  } catch (e) {
    console.error('[send-guard] manual 로그 기록 실패:', e)
  }
}

// 이 발송일(회원 현지 날짜)에 이 유저에게 다이제스트가 실제 발송(성공)됐는지 email_logs로 확인.
// send_log 'sending' 재선점 복구가 "발송 후 마킹 전 사망" 케이스에서 중복 발송하는 것을 막는 교차 확인용.
// 이메일/텔레그램 다이제스트 모두 email_logs에 type='digest'로 기록되므로 이 한 쿼리로 둘 다 잡는다(속보 'breaking'은 제외).
// 시간대를 바꾸면 직전 발송이 새 시간대의 "오늘"에 들어올 수 있으므로, 직전 발송 완료 이후만 센다.
export async function hasDigestSentToday(
  userId: string,
  sendDate: string,
  timeZone: string,
  last: LastScheduledSent | null
): Promise<boolean> {
  const midnightMs = dateKeyStartUtc(sendDate, timeZone).getTime()
  const lastMs = last?.completedAt ? new Date(last.completedAt).getTime() : 0
  const sinceIso = new Date(Math.max(midnightMs, lastMs)).toISOString()
  const { data, error } = await getSupabase()
    .from('email_logs')
    .select('id')
    .eq('user_id', userId)
    .eq('type', 'digest')
    .eq('status', 'success')
    .gt('sent_at', sinceIso)
    .limit(1)
  if (error) {
    // 조회 실패 시 false(발송 진행) — 이 가드는 보강 장치이므로 조회 장애가 발송 자체를 막으면 안 됨.
    console.error('[send-guard] hasDigestSentToday 조회 실패(발송 진행):', error)
    return false
  }
  return (data?.length ?? 0) > 0
}
