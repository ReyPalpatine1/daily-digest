// 관리자 오류 알림 디스패처 — admin_alert_settings(전역 단일 행)에 따라
// 이메일(기존 포맷 유지) / 텔레그램(간단 요약) 발송을 분기한다.
// 알림 실패가 주 흐름을 막지 않도록 모든 경로 try-catch.
// ⚠️ SUPABASE_SERVICE_KEY 사용 → 서버에서만 import.
import { createClient } from '@supabase/supabase-js'
import { sendAdminBillingIssueEmail, sendAdminBulkErrorEmail, sendAdminFeedbackEmail, sendAdminNewErrorsEmail, sendAdminServiceIssueEmail, sendAdminShareReportEmail, type FailedItem, type DigestTrigger } from './mailer'
import { sendTelegramMessage } from './telegram'
import { logErrorEvent } from './error-log'
import { claimEmailVolumeAlerts } from './email-quota'
import { claimApiBudgetAlerts, type ApiBudgetAlert } from './api-budget'
import { nowUtc } from './time'
import { adminUserIds } from './route-auth'

// Cloudflare Workers 호환: process.env는 요청 처리 시점에 채워지므로 lazy 생성.
function makeServiceClient() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_KEY!
  )
}
type ServiceClient = ReturnType<typeof makeServiceClient>
let _supabase: ServiceClient | null = null
function getSupabase(): ServiceClient {
  if (!_supabase) _supabase = makeServiceClient()
  return _supabase
}

export type AdminAlertSettings = {
  notify_email: boolean
  notify_telegram: boolean
  last_error_alert_at: string | null // 신규 오류 집계 워터마크 (마지막 알림 시각)
}

// 알림 설정 조회 — 행/테이블이 없거나 조회 실패 시 기본값(이메일 on / 텔레그램 off)으로
// 기존 동작(이메일 보고)을 유지한다.
export async function getAdminAlertSettings(): Promise<AdminAlertSettings> {
  try {
    const { data } = await getSupabase()
      .from('admin_alert_settings')
      .select('notify_email, notify_telegram, last_error_alert_at')
      .maybeSingle()
    if (data) {
      return {
        notify_email: (data as any).notify_email !== false,
        notify_telegram: (data as any).notify_telegram === true,
        last_error_alert_at: (data as any).last_error_alert_at ?? null,
      }
    }
  } catch (e) {
    console.error('[admin-alert] 설정 조회 실패:', e)
  }
  return { notify_email: true, notify_telegram: false, last_error_alert_at: null }
}

// 관리자 텔레그램 chat_id 조회: ADMIN_USER_IDS(없으면 ADMIN_EMAILS → profiles) → settings.telegram_chat_id.
// 여러 관리자 중 첫 번째로 연결된 chat_id를 사용. 없으면 null.
export async function findAdminTelegramChatId(): Promise<string | null> {
  try {
    // env는 함수 내부에서 읽는다 (Cloudflare 호환)
    const adminEmails = (process.env.ADMIN_EMAILS ?? '')
      .split(',').map(e => e.trim().toLowerCase()).filter(Boolean)
    const supabase = getSupabase()
    let ids = adminUserIds()
    if (!ids.length && adminEmails.length) {
      const { data: profiles } = await supabase
        .from('profiles')
        .select('id, email')
        .in('email', adminEmails)
      ids = (profiles ?? []).map(p => (p as any).id).filter(Boolean)
    }
    if (!ids.length) return null

    const { data: settings } = await supabase
      .from('settings')
      .select('user_id, telegram_chat_id')
      .in('user_id', ids)
    for (const s of settings ?? []) {
      const chatId = (s as any).telegram_chat_id
      if (chatId) return String(chatId)
    }
    return null
  } catch (e) {
    console.error('[admin-alert] 관리자 chat_id 조회 실패:', e)
    return null
  }
}

// 텔레그램 parse_mode=HTML 본문 이스케이프
function escapeTg(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

// 관리자 실패 알림 — 설정에 따라 이메일/텔레그램(중복 가능) 발송. 둘 다 꺼져 있으면 적재만.
// 어떤 실패도 throw하지 않는다 (발송 주 흐름 보호).
export async function sendAdminFailureAlert(
  userName: string,
  userEmail: string,
  userId: string,
  failedItems: FailedItem[],
  trigger: DigestTrigger
): Promise<void> {
  try {
    if (!failedItems.length) return
    const alertSettings = await getAdminAlertSettings()
    if (!alertSettings.notify_email && !alertSettings.notify_telegram) {
      console.log('[admin-alert] 이메일/텔레그램 알림 모두 꺼짐 → 발송 생략 (error_log 적재만)')
      return
    }

    if (alertSettings.notify_email) {
      try {
        await sendAdminBulkErrorEmail(userName, userEmail, userId, failedItems, trigger)
      } catch (e) {
        console.error('[admin-alert] 관리자 이메일 알림 실패:', e)
      }
    }

    if (alertSettings.notify_telegram) {
      try {
        const chatId = await findAdminTelegramChatId()
        if (!chatId) {
          console.log('[admin-alert] 관리자 telegram_chat_id 미연결 → 텔레그램 알림 skip')
          return
        }
        const appUrl = (process.env.NEXT_PUBLIC_APP_URL ?? '').replace(/\/+$/, '')
        const lines: string[] = [`⚠️ 요약 실패 ${failedItems.length}건`]
        for (const item of failedItems.slice(0, 5)) {
          lines.push(escapeTg(`- ${item.videoTitle} (${item.reason ?? item.errorInfo.split('\n')[0]})`))
        }
        if (failedItems.length > 5) lines.push(escapeTg(`… 외 ${failedItems.length - 5}건`))
        lines.push(appUrl ? `관리자 페이지에서 전체 확인: ${appUrl}/admin/errors` : '관리자 페이지에서 전체 확인')
        await sendTelegramMessage(chatId, lines.join('\n'))
      } catch (e) {
        console.error('[admin-alert] 관리자 텔레그램 알림 실패:', e)
      }
    }
  } catch (e) {
    console.error('[admin-alert] 알림 처리 예외:', e)
  }
}

export type FeedbackAlert = {
  userEmail: string
  rating: number | null
  type: string
  message: string
}

// 관리자 피드백 알림 — 설정에 따라 이메일/텔레그램(중복 가능) 발송. 둘 다 꺼져 있으면 발송 생략.
// 어떤 실패도 throw하지 않는다 (제출 주 흐름 보호).
export async function sendAdminFeedbackAlert(feedback: FeedbackAlert): Promise<void> {
  try {
    const alertSettings = await getAdminAlertSettings()
    if (!alertSettings.notify_email && !alertSettings.notify_telegram) {
      console.log('[admin-alert] 이메일/텔레그램 알림 모두 꺼짐 → 피드백 알림 발송 생략')
      return
    }

    if (alertSettings.notify_email) {
      try {
        await sendAdminFeedbackEmail(feedback)
      } catch (e) {
        console.error('[admin-alert] 피드백 이메일 알림 실패:', e)
      }
    }

    if (alertSettings.notify_telegram) {
      try {
        const chatId = await findAdminTelegramChatId()
        if (!chatId) {
          console.log('[admin-alert] 관리자 telegram_chat_id 미연결 → 피드백 텔레그램 알림 skip')
          return
        }
        const appUrl = (process.env.NEXT_PUBLIC_APP_URL ?? '').replace(/\/+$/, '')
        const ratingLabel = feedback.rating ? `${feedback.rating}★` : '-'
        const preview = feedback.message.length > 300 ? feedback.message.slice(0, 300) + '…' : feedback.message
        const lines: string[] = [
          '💬 새 의견 도착',
          escapeTg(`유형: ${feedback.type} · 별점: ${ratingLabel}`),
          escapeTg(`작성자: ${feedback.userEmail || '(알 수 없음)'}`),
          escapeTg(preview),
        ]
        lines.push(appUrl ? `관리자 페이지에서 확인: ${appUrl}/admin/feedback` : '관리자 페이지에서 확인')
        await sendTelegramMessage(chatId, lines.join('\n'))
      } catch (e) {
        console.error('[admin-alert] 피드백 텔레그램 알림 실패:', e)
      }
    }
  } catch (e) {
    console.error('[admin-alert] 피드백 알림 처리 예외:', e)
  }
}

export type ShareReportAlert = {
  token: string
  reasonLabel: string
  detail: string | null
  sharedBy: string | null
  commentSnapshot: string | null
  videoTitle: string | null
}

// 관리자 공유 신고 알림 — 설정에 따라 이메일/텔레그램(중복 가능) 발송. 둘 다 꺼져 있으면 발송 생략.
// 어떤 실패도 throw하지 않는다 (신고 접수 주 흐름 보호).
export async function sendAdminShareReportAlert(report: ShareReportAlert): Promise<void> {
  try {
    const alertSettings = await getAdminAlertSettings()
    if (!alertSettings.notify_email && !alertSettings.notify_telegram) {
      console.log('[admin-alert] 이메일/텔레그램 알림 모두 꺼짐 → 공유 신고 알림 발송 생략')
      return
    }

    if (alertSettings.notify_email) {
      try {
        await sendAdminShareReportEmail(report)
      } catch (e) {
        console.error('[admin-alert] 공유 신고 이메일 알림 실패:', e)
      }
    }

    if (alertSettings.notify_telegram) {
      try {
        const chatId = await findAdminTelegramChatId()
        if (!chatId) {
          console.log('[admin-alert] 관리자 telegram_chat_id 미연결 → 공유 신고 텔레그램 알림 skip')
          return
        }
        const appUrl = (process.env.NEXT_PUBLIC_APP_URL ?? '').replace(/\/+$/, '')
        const lines: string[] = [
          '🚨 공유 페이지 신고 접수',
          escapeTg(`사유: ${report.reasonLabel}`),
          escapeTg(`영상: ${report.videoTitle ?? '(알 수 없음)'}`),
          escapeTg(`상세: ${report.detail ?? '(없음)'}`),
          escapeTg(`공유자 메모: ${report.commentSnapshot ?? '(없음)'}`),
          escapeTg(`공유자 ID: ${report.sharedBy ?? '(알 수 없음)'}`),
          escapeTg(`토큰: ${report.token}`),
        ]
        lines.push(appUrl ? `공유 페이지 확인: ${appUrl}/s/${report.token}` : '공유 페이지 확인')
        await sendTelegramMessage(chatId, lines.join('\n'))
      } catch (e) {
        console.error('[admin-alert] 공유 신고 텔레그램 알림 실패:', e)
      }
    }
  } catch (e) {
    console.error('[admin-alert] 공유 신고 알림 처리 예외:', e)
  }
}

// 신규 오류 집계 알림 — 마지막 알림 시각(admin_alert_settings.last_error_alert_at 워터마크) 이후
// error_log에 쌓인 오류 수를 세어 1회만 알린다(도배 방지). 워터마크가 없으면 fallbackSinceIso
// (호출 시각)를 기준으로 삼아 과거 오류 폭탄을 방지한다.
// collect 라우트에서 run 시작 "전"에 호출 → run이 도중에 죽어도 이전 run의 오류 알림이 유실되지 않는다.
// 어떤 실패도 throw하지 않는다.
export async function sendAdminNewErrorsAlert(fallbackSinceIso: string): Promise<void> {
  try {
    const alertSettings = await getAdminAlertSettings()
    const sinceIso = alertSettings.last_error_alert_at ?? fallbackSinceIso

    const { count, error } = await getSupabase()
      .from('error_log')
      .select('*', { count: 'exact', head: true })
      .gt('occurred_at', sinceIso)
    if (error) {
      console.error('[admin-alert] 신규 오류 카운트 조회 실패:', error.message)
      return
    }
    // 새 오류 없으면 무음. 워터마크도 갱신하지 않음(불필요한 쓰기 방지, 과거 기준 유지 무해)
    if (!count) return

    // 둘 다 꺼져 있으면 발송·워터마크 갱신 모두 생략 → 켜는 순간부터 밀린 오류가 집계됨
    if (!alertSettings.notify_email && !alertSettings.notify_telegram) {
      console.log('[admin-alert] 이메일/텔레그램 알림 모두 꺼짐 → 신규 오류 알림 발송 생략')
      return
    }

    if (alertSettings.notify_email) {
      try {
        await sendAdminNewErrorsEmail(count)
      } catch (e) {
        console.error('[admin-alert] 신규 오류 이메일 알림 실패:', e)
      }
    }

    if (alertSettings.notify_telegram) {
      try {
        const chatId = await findAdminTelegramChatId()
        if (chatId) {
          const appUrl = (process.env.NEXT_PUBLIC_APP_URL ?? '').replace(/\/+$/, '')
          const lines: string[] = [escapeTg(`⚠️ 새 오류 ${count}건`)]
          lines.push(appUrl ? `관리자 오류 페이지 확인: ${appUrl}/admin/errors` : '관리자 오류 페이지 확인')
          await sendTelegramMessage(chatId, lines.join('\n'))
        } else {
          console.log('[admin-alert] 관리자 telegram_chat_id 미연결 → 신규 오류 텔레그램 알림 skip')
        }
      } catch (e) {
        console.error('[admin-alert] 신규 오류 텔레그램 알림 실패:', e)
      }
    }

    // 발송 시도 후 워터마크 갱신 (성공 여부와 무관 — 같은 오류 반복 알림 루프 방지)
    const { error: updateError } = await getSupabase()
      .from('admin_alert_settings')
      .update({ last_error_alert_at: nowUtc().toISOString() })
      .eq('id', true)
    if (updateError) {
      console.error('[admin-alert] 신규 오류 워터마크 갱신 실패:', updateError.message)
    }
  } catch (e) {
    console.error('[admin-alert] 신규 오류 알림 처리 예외:', e)
  }
}

// 결제 정합성 이상의 종류.
//   plan_sync_failed : 토스 승인은 났는데 DB 반영이 실패해 플랜이 안 켜졌다(즉시 감지).
//   plan_not_applied : 결제(status='done')는 있는데 플랜이 그만큼 반영돼 있지 않다(사후 대조).
//   claim_failed     : DB에서 결제를 선점하지 못해 정기 갱신을 청구하지 못했다(SQL 미적용·DB 장애).
//   payment_unresolved:<사유> : 결제 결과를 자동으로 확정하지 못했다(사유마다 한 번 알린다).
export type BillingAlertReason =
  | 'plan_sync_failed' | 'plan_not_applied' | 'claim_failed' | `payment_unresolved:${string}`

export type BillingAlert = {
  reason: BillingAlertReason
  userId: string
  orderId: string
  headline: string // 사람이 읽는 한 줄 제목
  lines: string[]  // 상세 — user_id·order_id를 반드시 포함시킬 것
}

// 관리자 결제 이상 알림 — 설정에 따라 이메일/텔레그램(중복 가능) 발송.
// 어떤 실패도 throw하지 않는다 (갱신 주 흐름 보호).
//
// ★ 워터마크: 같은 건(order_id + reason)은 한 번만 알린다.
//   error_log에 적재를 먼저 시도하고, dedupe로 걸러지면(=이미 알린 건) 발송하지 않는다.
//   15분마다 도는 cron에서 같은 결제를 매번 알리면 알림이 무용지물이 되기 때문이다.
//   적재 자체가 실패한 경우에도 발송하지 않는다 — 워터마크 없이 보내면 다음 주기부터 도배된다.
export async function sendAdminBillingAlert(alert: BillingAlert): Promise<void> {
  try {
    const isFirstTime = await logErrorEvent({
      source: 'billing',
      videoId: alert.orderId,   // 멱등성 키이자 중복 알림 방지 워터마크
      videoTitle: alert.headline,
      channelName: alert.userId, // 지정하면 videos/channels 보정 조회를 건너뛴다
      failReason: alert.reason,
      failDetail: alert.lines.join('\n'),
      dedupe: true,
    })
    if (!isFirstTime) {
      console.log(`[admin-alert] 결제 이상 알림 생략(이미 알렸거나 적재 실패): ${alert.orderId} ${alert.reason}`)
      return
    }

    const alertSettings = await getAdminAlertSettings()
    if (!alertSettings.notify_email && !alertSettings.notify_telegram) {
      console.log('[admin-alert] 이메일/텔레그램 알림 모두 꺼짐 → 결제 이상 알림 발송 생략 (error_log 적재만)')
      return
    }

    if (alertSettings.notify_email) {
      try {
        await sendAdminBillingIssueEmail(alert.headline, alert.lines)
      } catch (e) {
        console.error('[admin-alert] 결제 이상 이메일 알림 실패:', e)
      }
    }

    if (alertSettings.notify_telegram) {
      try {
        const chatId = await findAdminTelegramChatId()
        if (!chatId) {
          console.log('[admin-alert] 관리자 telegram_chat_id 미연결 → 결제 이상 텔레그램 알림 skip')
          return
        }
        const appUrl = (process.env.NEXT_PUBLIC_APP_URL ?? '').replace(/\/+$/, '')
        const lines: string[] = [escapeTg(`💳 ${alert.headline}`)]
        for (const line of alert.lines) lines.push(escapeTg(line))
        lines.push(appUrl ? `관리자 오류 페이지에서 확인: ${appUrl}/admin/errors` : '관리자 오류 페이지에서 확인')
        await sendTelegramMessage(chatId, lines.join('\n'))
      } catch (e) {
        console.error('[admin-alert] 결제 이상 텔레그램 알림 실패:', e)
      }
    }
  } catch (e) {
    console.error('[admin-alert] 결제 이상 알림 처리 예외:', e)
  }
}

// Gemini 결제 오류 알림 간격 — 15분 cron마다 같은 장애를 알리지 않도록 24시간에 1번.
const GEMINI_BILLING_ALERT_INTERVAL_MS = 24 * 60 * 60 * 1000

// Gemini 결제 오류(선불 잔액 소진 등)로 요약이 멈췄음을 관리자에게 알린다 — 24시간에 1번만.
// ★ 워터마크: admin_alert_settings.last_gemini_billing_alert_at (sql/gemini_billing_alert.sql).
//   "비어 있거나 24시간 지났을 때만 지금 시각으로 갱신"하는 조건부 UPDATE로 발송권을 선점한다.
//   요약은 5개씩 병렬로 돌아 같은 실행 안에서도 동시에 여러 번 호출되므로, 조회 후 갱신이 아니라
//   한 문장으로 선점해야 중복 발송이 없다. 선점(쓰기)에 실패하면(컬럼 미생성 등) 발송하지 않는다
//   — 워터마크 없이 보내면 15분마다 도배된다.
// detail은 호출부에서 API 키를 가린(redactSecrets) 원문이어야 한다.
// 어떤 실패도 throw하지 않는다 (요약 주 흐름 보호).
export async function sendAdminGeminiBillingAlert(detail: string): Promise<void> {
  try {
    const now = nowUtc()
    const threshold = new Date(now.getTime() - GEMINI_BILLING_ALERT_INTERVAL_MS).toISOString()
    const { data: claimed, error } = await getSupabase()
      .from('admin_alert_settings')
      .update({ last_gemini_billing_alert_at: now.toISOString() })
      .eq('id', true)
      .or(`last_gemini_billing_alert_at.is.null,last_gemini_billing_alert_at.lt."${threshold}"`)
      .select('id')
    if (error) {
      console.error('[admin-alert] Gemini 결제 오류 알림 워터마크 선점 실패 → 발송 생략:', error.message)
      return
    }
    if (!claimed?.length) {
      console.log('[admin-alert] Gemini 결제 오류 알림 생략(최근 24시간 내 이미 알림)')
      return
    }

    const alertSettings = await getAdminAlertSettings()
    if (!alertSettings.notify_email && !alertSettings.notify_telegram) {
      console.log('[admin-alert] 이메일/텔레그램 알림 모두 꺼짐 → Gemini 결제 오류 알림 발송 생략')
      return
    }

    const headline = 'Gemini 결제 오류로 요약이 멈췄습니다'
    const lines = [
      'AI Studio 결제(선불 잔액)를 확인하세요.',
      '해당 영상은 "요약 준비 중"으로 보류되며, 충전 후 다음 수집 주기에 자동으로 다시 요약됩니다.',
      `원문: ${detail.slice(0, 500)}`,
    ]

    if (alertSettings.notify_email) {
      try {
        await sendAdminServiceIssueEmail(headline, lines)
      } catch (e) {
        console.error('[admin-alert] Gemini 결제 오류 이메일 알림 실패:', e)
      }
    }

    if (alertSettings.notify_telegram) {
      try {
        const chatId = await findAdminTelegramChatId()
        if (!chatId) {
          console.log('[admin-alert] 관리자 telegram_chat_id 미연결 → Gemini 결제 오류 텔레그램 알림 skip')
          return
        }
        await sendTelegramMessage(chatId, [`🔴 ${headline}`, ...lines].map(escapeTg).join('\n'))
      } catch (e) {
        console.error('[admin-alert] Gemini 결제 오류 텔레그램 알림 실패:', e)
      }
    }
  } catch (e) {
    console.error('[admin-alert] Gemini 결제 오류 알림 처리 예외:', e)
  }
}

// 운영 상태 알림 1건을 설정된 채널(이메일/텔레그램)로 보낸다. 중복 방지는 호출부가 맡는다.
async function sendServiceIssue(alertSettings: AdminAlertSettings, headline: string, lines: string[], icon = '🔴'): Promise<void> {
  if (alertSettings.notify_email) {
    try {
      await sendAdminServiceIssueEmail(headline, lines)
    } catch (e) {
      console.error(`[admin-alert] 이메일 알림 실패 (${headline}):`, e)
    }
  }
  if (alertSettings.notify_telegram) {
    try {
      const chatId = await findAdminTelegramChatId()
      if (chatId) await sendTelegramMessage(chatId, [`${icon} ${headline}`, ...lines].map(escapeTg).join('\n'))
    } catch (e) {
      console.error(`[admin-alert] 텔레그램 알림 실패 (${headline}):`, e)
    }
  }
}

// 이상 행동 경고 1건 — 쿨타임은 lib/security-watch.ts가 맡는다. 어떤 실패도 throw하지 않는다.
export async function sendAdminSecurityAlert(headline: string, lines: string[]): Promise<void> {
  try {
    await sendServiceIssue(await getAdminAlertSettings(), headline, lines, '🚨')
  } catch (e) {
    console.error('[admin-alert] 이상 행동 알림 처리 예외:', e)
  }
}

const BUDGET_LABELS: Record<ApiBudgetAlert['service'], { name: string; effect: string; setting: string }> = {
  gemini: { name: 'Gemini 비용', effect: '새 요약 만들기', setting: 'GEMINI_{}_BUDGET_USD' },
  transcriptapi: { name: 'TranscriptAPI 자막', effect: 'TranscriptAPI 호출(Supadata로 대신 시도)', setting: 'TRANSCRIPTAPI_{}_LIMIT' },
  supadata: { name: 'Supadata 자막', effect: 'Supadata 호출', setting: 'SUPADATA_{}_LIMIT' },
  youtube: { name: 'YouTube 할당량', effect: '새 영상 수집', setting: 'YOUTUBE_{}_LIMIT' },
}

// 외부 API 사용량이 상한의 50%·80%·100%에 닿았음을 알린다 — 기간·단계마다 한 번.
// /api/cron(15분마다)에서 호출한다. 어떤 실패도 throw하지 않는다.
export async function sendAdminApiBudgetAlerts(): Promise<void> {
  try {
    const alerts = await claimApiBudgetAlerts()
    if (!alerts.length) return
    const alertSettings = await getAdminAlertSettings()
    for (const a of alerts) {
      const label = BUDGET_LABELS[a.service]
      const amount = (n: number) => (a.service === 'gemini' ? `$${(n / 1_000_000).toFixed(2)}` : `${n.toLocaleString()}회`)
      const span = a.monthly ? '월간' : '하루'
      const headline = a.level === 100 ? `${label.name}이 ${span} 상한에 도달했습니다` : `${label.name}이 ${span} 상한의 ${a.level}%를 넘었습니다`
      const lines = [`${a.period} 사용 ${amount(a.used)} / 상한 ${amount(a.limit)}${a.blocked ? `, 상한 때문에 하지 않은 호출 ${a.blocked}건` : ''}`]
      if (a.level === 100) {
        lines.push(`멈춘 작업: ${label.effect}. 이미 만든 요약의 조회와 발송은 계속됩니다. ${a.monthly ? '다음 달' : '다음 날'} 자동으로 다시 시작합니다.`)
        lines.push(`상한을 바꾸려면 Cloudflare 변수 ${label.setting.replace('{}', a.monthly ? 'MONTHLY' : 'DAILY')} 값을 고쳐 주세요.`)
      }
      await sendServiceIssue(alertSettings, headline, lines, a.level === 100 ? '🔴' : '🟡')
    }
  } catch (e) {
    console.error('[admin-alert] API 사용량 알림 처리 예외:', e)
  }
}

// 하루 메일 발송량이 상한의 80%·100%에 닿았음을 관리자에게 알린다 — 단계마다 하루 한 번.
// /api/cron(15분마다)에서 호출한다. 어떤 실패도 throw하지 않는다.
export async function sendAdminEmailVolumeAlerts(): Promise<void> {
  try {
    const alerts = await claimEmailVolumeAlerts()
    if (!alerts.length) return
    const alertSettings = await getAdminAlertSettings()
    if (!alertSettings.notify_email && !alertSettings.notify_telegram) return

    for (const alert of alerts) {
      const headline = alert.level === 100
        ? '하루 메일 발송 상한에 도달했습니다'
        : '하루 메일 발송량이 상한의 80%를 넘었습니다'
      const lines = [
        `${alert.day} 발송 ${alert.total}통 / 상한 ${alert.limit}통, 보내지 않은 시도 ${alert.blocked}건`,
        alert.level === 100
          ? '정기 요약 메일도 멈췄습니다. 결제·이용 기간 안내 같은 필수 통지만 계속 발송합니다.'
          : '인증·환영·미리보기 메일은 이미 멈췄습니다. 정기 요약 메일은 상한까지 계속 발송합니다.',
        '회원이 늘어난 것이라면 Cloudflare 변수 EMAIL_DAILY_LIMIT 값을 올려 주세요.',
      ]
      await sendServiceIssue(alertSettings, headline, lines)
    }
  } catch (e) {
    console.error('[admin-alert] 발송량 알림 처리 예외:', e)
  }
}
