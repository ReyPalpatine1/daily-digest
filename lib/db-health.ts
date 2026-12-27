// DB 연결 확인과 장애 알림 (서버 전용 — SUPABASE_SERVICE_KEY 사용).
// worker.ts의 예약 작업이 15분마다 /api/db-health로 부른다.
// ★ 장애 상태와 관리자 텔레그램 수신 정보는 DB가 끊겨도 읽을 수 있도록 R2에 둔다.
//   알림 설정(admin_alert_settings)도 DB에 있어 읽을 수 없으므로 텔레그램과 메일 둘 다로 보낸다.
// ★ 키와 응답 본문은 로그·알림에 남기지 않는다.
import { getCloudflareContext } from '@opennextjs/cloudflare'
import { findAdminTelegramChatId } from './admin-alert'
import { sendAdminServiceIssueEmail } from './mailer'
import { sendTelegramMessage } from './telegram'
import { dateKey, toZoned } from './time'

const STATE_KEY = 'ops/db-health.json'
const PROBE_TIMEOUT_MS = 8_000
const RETRY_DELAY_MS = 10_000
const REPEAT_MS = 6 * 60 * 60 * 1000

export type DbProblem = 'key' | 'down'
type State = {
  chatId?: string
  outage?: { since: string; problem: DbProblem; alertedAt?: string } // alertedAt: 마지막으로 알림이 나간 시각
}
type Bucket = {
  get(key: string): Promise<{ text(): Promise<string> } | null>
  put(key: string, value: string): Promise<unknown>
}

function getBucket(): Bucket | null {
  const env = getCloudflareContext().env as unknown as { NEXT_INC_CACHE_R2_BUCKET?: Bucket }
  return env.NEXT_INC_CACHE_R2_BUCKET ?? null
}

async function readState(): Promise<State> {
  try {
    const text = await (await getBucket()?.get(STATE_KEY))?.text()
    return text ? JSON.parse(text) as State : {}
  } catch (e) {
    console.error('[db-health] 상태 읽기 실패:', e instanceof Error ? e.message : e)
    return {}
  }
}

async function writeState(state: State): Promise<void> {
  try {
    await getBucket()?.put(STATE_KEY, JSON.stringify(state))
  } catch (e) {
    console.error('[db-health] 상태 저장 실패:', e instanceof Error ? e.message : e)
  }
}

// 정상이면 null. 서버 키로만 읽을 수 있는 테이블을 조회해, 공개 키가 잘못 들어간 경우도 'key'로 잡는다.
// DB가 답한 그 밖의 응답(테이블 없음 등)은 연결 문제가 아니므로 정상으로 본다.
async function probe(): Promise<DbProblem | null> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_KEY
  if (!key) return 'key'
  try {
    const res = await fetch(`${url}/rest/v1/api_budget_usage?select=service&limit=1`, {
      headers: { apikey: key, Authorization: `Bearer ${key}` },
      cache: 'no-store',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    })
    if (res.status === 401 || res.status === 403) return 'key'
    if (res.status >= 500 || res.status === 402) return 'down' // 402: Supabase가 사용량 초과로 프로젝트를 제한함
    return null
  } catch (e) {
    console.error('[db-health] 연결 실패:', e instanceof Error ? e.name : 'unknown')
    return 'down'
  }
}

const two = (n: number) => String(n).padStart(2, '0')

function clock(date: Date): string {
  const z = toZoned(date)
  return `${two(z.hour)}:${two(z.minute)}`
}

function dayClock(date: Date): string {
  const z = toZoned(date)
  return `${z.month}월 ${z.day}일 ${clock(date)}`
}

function duration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000))
  const parts = [[Math.floor(minutes / 1440), '일'], [Math.floor(minutes / 60) % 24, '시간'], [minutes % 60, '분']] as const
  return parts.filter(([n]) => n > 0).map(([n, unit]) => `${n}${unit}`).join(' ')
}

export function outageMessage(problem: DbProblem, since: Date): { headline: string; lines: string[] } {
  const impact = `${dayClock(since)}부터 서버가 DB에 접속하지 못합니다. 요약 발송과 결제 처리가 멈췄습니다.`
  return problem === 'key'
    ? {
        headline: 'DB 서버 키가 거절되었습니다',
        lines: [impact, 'Cloudflare 변수 SUPABASE_SERVICE_KEY가 Supabase의 현재 키와 같은지 확인해 주세요.'],
      }
    : {
        headline: 'DB가 응답하지 않습니다',
        lines: [impact, 'Supabase 대시보드에서 프로젝트가 멈췄는지 확인해 주세요. 정상이면 status.supabase.com에서 장애 공지를 봐 주세요.'],
      }
}

export function recoveryMessage(since: Date, now: Date): { headline: string; lines: string[] } {
  const end = dateKey(since) === dateKey(now) ? clock(now) : dayClock(now)
  return {
    headline: 'DB 연결이 복구되었습니다',
    lines: [
      `${dayClock(since)}부터 ${end}까지 ${duration(now.getTime() - since.getTime())} 동안 접속하지 못했습니다.`,
      '발송 시각이 6시간 넘게 지나지 않은 요약은 자동으로 발송합니다.',
    ],
  }
}

// 텔레그램과 메일로 보낸다. 하나라도 나갔으면 true.
async function notify(icon: string, message: { headline: string; lines: string[] }, chatId?: string): Promise<boolean> {
  const [telegram, mails] = await Promise.all([
    chatId
      ? sendTelegramMessage(chatId, [`${icon} ${message.headline}`, ...message.lines].join('\n')).then(() => true, e => {
          console.error('[db-health] 텔레그램 알림 실패:', e instanceof Error ? e.message : e)
          return false
        })
      : false,
    sendAdminServiceIssueEmail(message.headline, message.lines, { countVolume: false }),
  ])
  return telegram || mails > 0
}

export async function runDbHealthCheck(now = new Date(), retryDelayMs = RETRY_DELAY_MS): Promise<'ok' | DbProblem> {
  let problem = await probe()
  if (problem) {
    await new Promise(resolve => setTimeout(resolve, retryDelayMs))
    problem = await probe()
  }
  const state = await readState()

  if (problem) {
    const outage = state.outage ?? { since: now.toISOString(), problem }
    const due = !outage.alertedAt || outage.problem !== problem
      || now.getTime() - new Date(outage.alertedAt).getTime() >= REPEAT_MS
    // 둘 다 보내지 못했으면 알린 것으로 남기지 않아 다음 확인 때 다시 보낸다.
    if (due && await notify('🔴', outageMessage(problem, new Date(outage.since)), state.chatId)) {
      outage.alertedAt = now.toISOString()
    }
    await writeState({ ...state, outage: { ...outage, problem } })
    return problem
  }

  const chatId = await findAdminTelegramChatId() ?? state.chatId
  if (state.outage?.alertedAt) await notify('🟢', recoveryMessage(new Date(state.outage.since), now), chatId)
  if (state.outage || chatId !== state.chatId) await writeState({ chatId })
  return 'ok'
}
