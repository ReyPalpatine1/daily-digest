// 보관 기간이 지난 개인정보와 기록 정리 (서버 전용 — SUPABASE_SERVICE_KEY 사용). 하루 한 번.
// 전에는 회원에게 요약을 발송할 때마다 끝에 붙어 돌았다. 발송 대상이 없는 날에도 정리되도록 따로 실행한다.
import { createClient } from '@supabase/supabase-js'
import { cleanupOldErrorLogs, logErrorEvent } from './error-log'
import { cleanupExpiredShares } from './share'
import { cleanupExpiredPaymentArchive } from './payments-archive'
import { cleanupEmailGuardRecords } from './email-quota'
import { cleanupRateLimits } from './rate-limit'
import { cleanupApiBudgetRecords } from './api-budget'
import { cleanupSecurityCounters } from './security-watch'

const ONCE_SECONDS = 20 * 60 * 60

// 오늘 이미 돌았으면 false.
export async function runDailyCleanup(): Promise<boolean> {
  const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_KEY!)
  const { data: claimed, error } = await supabase.rpc('claim_security_alert', { p_key: 'daily_cleanup', p_seconds: ONCE_SECONDS })
  // 선점하지 못하는 상태여도 정리는 한다 — 같은 조건의 삭제라 여러 번 돌아도 결과가 같다.
  if (error) console.error('[cleanup] 하루 한 번 선점 실패(정리는 진행):', error.message)
  else if (claimed !== true) return false

  const tasks: Record<string, () => Promise<unknown>> = {
    digests: async () => {
      const { error } = await supabase.rpc('delete_old_digests')
      if (error) throw new Error(error.message)
    },
    // Supabase Auth 로그인 기록 3개월 경과분 (처리방침 제3조). sql/login_log_retention.sql
    login_logs: async () => {
      const { error } = await supabase.rpc('delete_old_login_logs')
      if (error) throw new Error(error.message)
    },
    error_log: cleanupOldErrorLogs,
    shares: cleanupExpiredShares,
    payment_archive: cleanupExpiredPaymentArchive, // 매월 1일(KST)만 동작 — 결제 보관 기록 5년 경과분
    email_guard: cleanupEmailGuardRecords,
    rate_limits: cleanupRateLimits,
    api_budget: cleanupApiBudgetRecords,
    security_counters: cleanupSecurityCounters,
  }
  for (const [name, run] of Object.entries(tasks)) {
    try {
      await run()
    } catch (e) {
      const detail = `${name}: ${e instanceof Error ? e.message : String(e)}`
      console.error('[cleanup] 실패:', detail)
      await logErrorEvent({ source: 'cleanup', failReason: 'cleanup_failed', failDetail: detail })
    }
  }
  return true
}
