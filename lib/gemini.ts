import { logApiUsage, SYSTEM_USER_ID } from '@/lib/api-usage'
import { geminiCost, reserveApiBudget, settleApiBudget } from '@/lib/api-budget'
import { stripTimeMarkers } from '@/lib/summary-format'
import { DESCRIPTION_SUMMARY_BASIS, SUMMARY_BASIS_TRANSCRIPT_FAILED } from '@/lib/summary-basis'
import type { Locale } from './i18n/translations'

// -latest alias는 실험 모델(프로덕션 부적합, 엄격한 rate limit, 가용성 미보장)이라
// 503이 잦다 → 안정(GA) 모델 고정 + 503 시 폴백 모델로 1회 재시도.
const GEMINI_MODEL = process.env.GEMINI_MODEL ?? 'gemini-3.1-flash-lite'
const GEMINI_FALLBACK_MODEL = process.env.GEMINI_FALLBACK_MODEL ?? 'gemini-2.5-flash'

// 외부 API 무한 대기 방지
const TRANSCRIPTAPI_TIMEOUT_MS = 15000
const SUPADATA_TIMEOUT_MS = 15000
const YOUTUBE_HTML_TIMEOUT_MS = 8000
const GEMINI_TIMEOUT_MS = 30000
const GEMINI_MAX_OUTPUT_TOKENS = 2000

function fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs: number) {
  return fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
}

export type SummaryResult = {
  // 한 줄 요약 (품질 평가용, UI 미노출). gemini 생산 경로는 항상 문자열을 채우지만,
  // DB에서 요약을 재구성해 발송하는 경로(breaking/digest route)는 tldr을 싣지 않으므로 옵셔널.
  tldr?: string
  summary: string
  keyPoints: string[]
  timeline: { time: string; content: string }[]
  summaryBasis: string // 요약 기반 표시
  model?: string // 요약에 사용한 모델명
  errorInfo?: string
  attempts?: number
  // 실패 사유 코드 (no_source: 자막·설명 없음 → Gemini 미호출 / billing: Gemini 결제 오류(선불 잔액 소진 등)
  // / budget: 우리가 정한 Gemini 비용 상한 도달
  // → 둘 다 우리 쪽 사정이므로 실패 횟수에 넣지 않고 보류. 그 외 실패는 temporary로 간주)
  failReason?: string
  failDetail?: string // 관리자 디버그용 세부 사유 (발송 경로에서 채워 전달)
}

// 깨진 JSON 복구용: 첫 '{'부터 중괄호 깊이를 세어 깊이가 0이 되는 지점까지 잘라낸다.
// 문자열 리터럴 내부의 중괄호와 이스케이프된 따옴표는 무시 (예: 끝에 '}'가 덧붙은 응답).
function extractBalancedJson(text: string): string | null {
  const start = text.indexOf('{')
  if (start === -1) return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (escaped) { escaped = false; continue }
    if (ch === '\\') { escaped = true; continue }
    if (ch === '"') { inString = !inString; continue }
    if (inString) continue
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return text.slice(start, i + 1)
    }
  }
  return null
}

// 앵커 문단 정규화: 모델이 빈 줄(\n\n)을 빠뜨려 `**앵커.**`를 한 줄에 이어 붙인 경우
// (초장편 자막에서 간헐 발생), 각 앵커 마커를 문단 경계로 되살린다. 앵커가 0~1개면 원문 유지.
// 이미 \n\n로 분리된 정상 출력에는 사실상 무해(동일 결과). 프롬프트 준수를 코드로 보증하는 안전망.
function normalizeAnchorParagraphs(summary: string): string {
  if (!summary) return summary
  const t = summary.trim()
  const re = /\*\*[^*\n]{1,28}?\.\*\*/g
  const idxs: number[] = []
  let m: RegExpExecArray | null
  while ((m = re.exec(t)) !== null) idxs.push(m.index)
  if (idxs.length < 2) return t // 앵커가 없거나 1개뿐이면 나눌 문단이 없음
  const pre = t.slice(0, idxs[0]).trim() // 첫 앵커 이전 도입부(있으면 보존)
  const paras: string[] = []
  for (let i = 0; i < idxs.length; i++) {
    const end = i + 1 < idxs.length ? idxs[i + 1] : t.length
    paras.push(t.slice(idxs[i], end).trim())
  }
  const body = paras.join('\n\n')
  return pre ? `${pre}\n\n${body}` : body
}

// 본문에 섞인 [m:ss] 시각 표기 제거(프롬프트 지시의 코드 안전망).
// 제거 결과가 빈 문자열이면 과도 제거로 보고 원본을 유지한다.
function stripTimes(text: string): string {
  const out = stripTimeMarkers(text)
  return out || text
}

const LOCALE_LANGUAGE_NAMES: Record<Locale, string> = {
  ko: '한국어',
  en: 'English',
  zh: '중국어 간체',
  ja: '일본어',
}

// 자막 길이 → summary 목표 문장 수.
// "5~15문장에서 자유롭게" 같은 넓은 범위만 주면 모델이 자막 길이와 무관하게
// 중앙값(7문장)으로 수렴하는 것이 실측으로 확인됨 → 구간별 목표치를 계산해 프롬프트에 못박는다.
function sentenceTarget(len: number): { min: number; max: number; label: string } {
  if (len < 5000) return { min: 5, max: 7, label: '짧은 영상' }
  if (len < 15000) return { min: 8, max: 10, label: '보통 길이 영상' }
  if (len < 30000) return { min: 11, max: 13, label: '긴 영상' }
  return { min: 13, max: 15, label: '매우 긴 영상' }
}

export async function summarizeVideo(
  userId: string | null,
  title: string,
  transcript: string,
  description?: string,
  locale: Locale = 'ko',
  // transcriptExhausted: 자막 API 크레딧 소진(429/402)·오류로 자막을 못 받은 상태.
  // 설명 폴백으로 요약할 때 "자막 없음"과 "우리 쪽 사정"을 구분해 저장하기 위해 받는다.
  options?: { transcriptExhausted?: boolean }
): Promise<SummaryResult> {
  const fnStart = Date.now()

  // 요약 기반 콘텐츠 구성 (모델과 무관 → 1회만 계산)
  let content = ''
  let summaryBasis = ''
  let lengthGuide = ''
  if (transcript && transcript.length > 50) {
    const sliced = transcript.slice(0, 45000)
    content = `자막:\n${sliced}`
    summaryBasis = '자동 생성 자막 기반 요약'
    const t = sentenceTarget(sliced.length)
    lengthGuide = `이 영상은 자막 ${sliced.length.toLocaleString()}자 분량의 ${t.label}입니다. **summary는 반드시 ${t.min}~${t.max}문장으로 쓰세요**(이 범위는 권장이 아니라 지켜야 할 분량입니다. ${t.min}문장 미만은 정보 누락입니다). 다만 분량을 채우려고 같은 말을 반복하거나 자막에 없는 일반론으로 늘리지는 마세요 — 영상이 실제로 다룬 서로 다른 논점을 빠짐없이 담아 자연스럽게 그 분량을 채우세요.
summary는 2~5개 문단으로 나눈다(영상이 아무리 길어도 5개를 넘기지 말 것). **각 문단은 반드시 빈 줄(\\n\\n)로 분리하고, 앵커를 한 줄에 여러 개 이어 붙이지 말 것.** 각 문단은 \`**앵커.**\` 형식(마크다운 볼드 + 마침표)으로 시작하고, 공백 하나 뒤에 본문 2문장 이상을 이어 쓴다.
앵커 규칙:
- 그 문단의 내용을 압축한 20자 이내의 명사구 또는 짧은 구절. 영상 주제·장르에 맞게 만들 것(고정 라벨 반복 금지).
- 문단마다 서로 다른 층위를 담을 것: 무엇을 다루는지, 원인이나 방법, 그것이 갖는 의미나 파장, 결론이나 조언 등에서 영상 성격에 맞게 고른다.
- '요약', '내용', '설명', '정리' 같은 일반어 금지. 제목이나 tldr 문구를 그대로 반복하지 말 것.
keyPoints는 근거 3~5개(논점이 적으면 3개, 많으면 5개까지. 억지로 5개를 채우지 말 것). **각 항목은 \`**앵커.**\` 형식(마크다운 볼드 + 마침표)으로 시작하고, 공백 하나 뒤에 부연 문장을 이어 쓴다. 앵커는 항목 내용을 압축한 짧은 명사구이며, 상세 요약의 앵커와 같은 형식이다. em dash(—)나 콜론으로 구분하지 말 것.** 제공된 자막에는 [m:ss] 형식의 실제 시간 앵커가 포함되어 있다. timeline의 time은 반드시 자막에 실제로 등장한 [m:ss] 시각만 사용하고 창작 금지. 앵커 없으면 timeline은 []. timeline은 의미 있는 구간 4~6개, 각 content는 그 구간 주제.`
  } else if (description && description.length > 20) {
    content = `영상 설명:\n${description.slice(0, 2000)}`
    // 자막 없음(콘텐츠에 자막이 없음)과 자막 확보 실패(크레딧 소진·API 오류)를 구분해 저장한다.
    // 후자는 자막이 멀쩡한 영상이므로 "자막이 없어서"라는 표기·Pro 유도를 해선 안 된다.
    summaryBasis = options?.transcriptExhausted ? SUMMARY_BASIS_TRANSCRIPT_FAILED : DESCRIPTION_SUMMARY_BASIS
    lengthGuide = "summary는 3~4문장을 1~2개 문단으로 나누고, 문단 사이는 빈 줄(\\n\\n)로 분리하며 각 문단은 `**앵커.**`(20자 이내 명사구, 마크다운 볼드+마침표) 형식으로 시작한다. keyPoints는 3~4개, 각 항목은 `**앵커.**` 형식(마크다운 볼드 + 마침표)으로 시작하고, 공백 하나 뒤에 부연 문장을 이어 쓴다. 앵커는 항목 내용을 압축한 짧은 명사구이며, 상세 요약의 앵커와 같은 형식이다. em dash(—)나 콜론으로 구분하지 말 것. timeline은 빈 배열 []."
  } else {
    // 자막·설명 모두 없음 → 제목만으로는 요약하지 않는다 (환각 위험). Gemini 미호출 즉시 실패.
    console.log(`❌ 자막·설명 없음 → 요약 불가 (no_source): ${title}`)
    return { ...failureResult(GEMINI_MODEL, '자막·설명 없음 (no_source)', 0), failReason: 'no_source' }
  }

  const langInstruction = locale !== 'ko'
    ? `\n- 다음 언어로 요약: ${LOCALE_LANGUAGE_NAMES[locale]} (tldr, summary, keyPoints, timeline 모두 해당 언어로 작성. 앵커 문구도 해당 언어로 쓸 것)`
    : ''

  const prompt = `다음은 유튜브 영상의 정보입니다.

제목: ${title}
${content || '(자막 및 설명 없음)'}

[전체 구조 — 세 층이 겹치지 않고 점점 깊어지게]
독자는 tldr → keyPoints → summary 순으로 읽으며, 어느 층에서 멈춰도 완결된 정보를 얻어야 합니다.
각 층은 아래층의 예고편 역할을 하되 같은 문장을 반복하지 않습니다.
  1. tldr(결론) — 제목의 주장·질문에 대한 답. 결론과 그것을 지탱하는 핵심 근거 한 조각을 한 문장에 담는다.
  2. keyPoints(근거) — 그 결론을 뒷받침하는 서로 다른 근거를 나열한다. 결론의 재진술이 아니라 근거여야 한다.
  3. summary(논리 전개) — 근거들이 어떻게 연결되어 결론에 이르는지를 서술한다. 배경, 인과, 이번 사례가 과거와 다른 점.
- **tldr에 이미 쓴 내용은 keyPoints의 어느 항목에도 반복하지 말 것**(첫 항목뿐 아니라 전 항목).
  tldr은 결론과 근거 한 조각을 담으므로, 그 근거 조각은 keyPoints에서 빼고 **다른 근거들로 채워라.**
  keyPoints를 다 쓴 뒤 tldr과 나란히 놓고 읽어, 같은 사실을 말하는 항목이 하나라도 있으면 그 항목을
  아직 다루지 않은 논점으로 교체하라. tldr은 "그래서 결론이 무엇인가", keyPoints는 "그 외에 또 무슨 근거가 있는가"이다.
- **keyPoints끼리도 서로 다른 논점이어야 한다.** 같은 사실을 표현만 바꿔 두 항목으로 쪼개지 말 것.

[요약 지침]
- 위 제공된 정보(제목/자막/설명)에 실제로 담긴 내용만 사용하세요.
- 제공되지 않은 수치, 통계, 인용, 사실을 절대 지어내지 마세요. 정보가 부족하면 무리해서 길게 쓰지 말고 아는 만큼만 쓰세요.
- 자막은 음성 인식으로 만들어져 오탈자가 있을 수 있습니다. 문맥상 명백한 인식 오류(예: '출회'가 '추회'로, 종목명·인명 오기)는 올바른 표기로 고쳐 쓰세요. 무슨 말인지 확신이 서지 않는 단어는 아예 쓰지 말 것.
- 구체적으로: 자막/설명에 등장하는 고유명사, 수치, 핵심 주장을 가능한 한 살려서 요약하세요. 수치가 있는 항목은 '대폭', '크게' 같은 모호한 표현 대신 실제 수치(예: '300만원까지 상승')를 사용하고, 같은 사실을 summary와 keyPoints에서 다룰 때는 양쪽 모두 동일한 구체적 수치로 표현해 불일치가 없도록 하세요. 특히 한쪽은 '4~5년치 일감', 다른 쪽은 '30조 원 수주 잔고'처럼 같은 사실을 서로 다른 지표로 바꿔 쓰지 마세요 — 자막에 나온 지표 하나를 골라 양쪽에서 일관되게 쓸 것.
- 시각 표기는 timeline의 time 필드에만 쓰세요. tldr·keyPoints·summary 본문에는 [5:45] 같은 시각을 절대 넣지 마세요(자막에 삽입된 [m:ss] 앵커는 timeline 작성용 참고일 뿐 인용 대상이 아닙니다).
- **수치는 자릿수와 단위를 자막 그대로 옮길 것.** 임의로 자릿수를 줄이거나(300만 원 → 30만 원), 단위를 바꾸거나(장부가 90만 원 → ROE 90%), 반올림하지 마세요. 하나의 수치가 tldr·summary·keyPoints에 여러 번 등장하면 전부 같은 값이어야 합니다. 수치를 쓸 때마다 자막의 원래 표기와 대조해 자릿수·단위가 맞는지 확인하고, 확신이 서지 않으면 그 수치는 쓰지 마세요.
- ${lengthGuide}${langInstruction}
- **tldr은 "제목이 던진 질문에 대한 직접적인 답"이다.** 먼저 제목이 독자에게 무엇을 묻고 있는지 파악하고(예: "언제 팔아야 하나?", "왜 저평가인가?", "어디를 사야 하나?"), 그 질문에 정면으로 답하는 한 문장을 쓰세요. 영상 전체의 총평·조언·마무리 제언으로 흐르지 말 것 — 독자가 제목을 보고 궁금해한 바로 그 한 가지에만 답합니다.
  · 제목이 질문형이 아니어도 마찬가지다. 제목이 암묵적으로 약속한 정보(예: "~하는 이유를 설명하겠습니다" → 그 이유가 무엇인지)를 답으로 제시할 것.
  · **공백 포함 100자를 절대 넘기지 말 것**(100자는 상한이며 목표가 아니다. 80자 안팎이면 충분하고, 넘칠 것 같으면 수식어를 덜어내 반드시 100자 안으로 맞춘다).
  · **제목이 이미 말한 주제·질문을 다시 언급하며 시작하지 말고, 곧바로 답·결론·수치부터 제시할 것.** 독자는 제목을 이미 봤으므로 배경 반복은 불필요하다. 제목/summary 첫 문장을 반복하지 말 것.
  영상에 그런 구체적 답이 없으면 억지로 만들지 말고 가장 정보가치 높은 사실 한 가지를 답부터 제시. 다국어 요약 시 tldr도 해당 언어.
- **summary는 논리 전개다 — keyPoints를 문장으로 늘려 쓴 글이 아니다.**
  · **결론을 말하는 문장은 summary 전체에서 한 번만.** 마지막에 같은 결론을 두세 문장으로 되풀이하며 끝내지 말 것. 분량이 남으면 결론을 반복하지 말고 다루지 않은 논점을 추가하라.
  · 단, summary는 그 자체로 완결된 글이어야 한다. 개괄만 남기고 디테일을 keyPoints로 넘기지 말고, 수치와 고유명사는 summary 안에서 근거로 충분히 활용할 것.

아래 JSON 형식으로만 응답하세요. 다른 텍스트 없이 완전한 JSON만 반환하세요:
{
  "tldr": "...",
  "summary": "...",
  "keyPoints": ["...", "..."],
  "timeline": [{"time": "0:00", "content": "..."}]
}

timeline의 time은 자막에 실제 등장한 [m:ss] 앵커 시각만 사용하세요. 응답은 반드시 유효한 JSON이어야 합니다.

[분량 상한 — 반드시 준수]
JSON 응답 전체(모든 필드 합계, 공백·기호 포함)는 3200자를 절대 넘기지 마세요. 상한에 걸릴 것 같으면 위에서 지시한 summary 문장 수는 그대로 유지하되 각 문장을 더 간결하게 다듬어 맞추세요(문장 수를 줄이지 말 것). JSON은 반드시 완결된 형태로 끝내세요 — 중간에 잘린 JSON은 사용할 수 없습니다.`

  // 시도 순서: 기본 모델(재시도 2회) → 503 지속이면 폴백 모델 1회.
  // 결제 오류(failReason 'billing')는 callGeminiModel이 'done'으로 즉시 종결 → 폴백 모델도 시도하지 않는다
  // (같은 결제 계정이라 폴백도 실패하고 호출만 낭비).
  const plan: { model: string; maxRetries: number }[] = [
    { model: GEMINI_MODEL, maxRetries: 2 },
    { model: GEMINI_FALLBACK_MODEL, maxRetries: 1 },
  ]

  let lastResult: SummaryResult | null = null
  for (let i = 0; i < plan.length; i++) {
    const { model, maxRetries } = plan[i]
    const outcome = await callGeminiModel(model, prompt, summaryBasis, title, userId, maxRetries, fnStart)
    // 성공이든 비-503 실패(파싱/429/기타)든 종결 → 그대로 반환
    if (outcome.kind === 'done') return outcome.result
    // 503 지속 → 폴백 모델로 전환 (마지막이면 이 실패 객체를 반환)
    lastResult = outcome.result
    if (i < plan.length - 1) {
      console.log(`⚠️ ${model} 503 지속 → 폴백 모델(${plan[i + 1].model})로 전환`)
    }
  }

  // 폴백까지 503 → 마지막 실패 객체 반환 (저장 금지 로직이 errorInfo로 걸러냄)
  return lastResult ?? failureResult(GEMINI_FALLBACK_MODEL, '알 수 없는 오류', 0)
}

// 실패 시 반환하는 가짜 성공 객체 (errorInfo·summaryBasis로 저장 단계에서 걸러짐).
function failureResult(model: string, errorInfo: string, attempts: number): SummaryResult {
  return {
    tldr: '',
    summary: '요약을 가져오지 못했습니다.',
    keyPoints: [],
    timeline: [],
    summaryBasis: '요약 실패',
    model,
    errorInfo,
    attempts,
  }
}

// 에러 원문에 API 키가 섞여 로그·DB·관리자 알림으로 새지 않도록 가린다.
// (요청 URL이 ?key=... 형태라 네트워크 예외 메시지에 URL이 실려 오는 경우 대비)
export function redactSecrets(text: string): string {
  return text
    .replace(/([?&]key=)[^&\s"']+/gi, '$1***')
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, '***')
}

// Gemini 결제 오류 판별. 2026-11 AI Studio 선불 전환으로 잔액 0이 되자
// "Your prepayment credits are depleted ..."가 402로(과거엔 429로도) 왔다.
// - 402는 무조건 결제 오류.
// - 그 외 상태코드는 메시지에 prepayment / credit / billing 이 있으면 결제 오류.
//   단 일반 rate limit 429의 표준 문구 "please check your plan and billing details"는 제외한다
//   — 분당 한도 초과까지 결제 오류로 보면 재시도·실패 집계(기존 동작)가 사라진다.
function isGeminiBillingError(status: number, message: string): boolean {
  if (status === 402) return true
  const m = message.toLowerCase().replace(/plan and billing details/g, '')
  return /prepayment|credit|billing/.test(m)
}

// 에러 응답 본문에서 사람이 읽는 메시지를 뽑는다 (JSON이 아니면 원문 텍스트 일부).
async function readGeminiErrorMessage(res: Response): Promise<string> {
  try {
    const text = await res.clone().text()
    try {
      const data = JSON.parse(text)
      const msg = data?.error?.message ?? data?.[0]?.error?.message
      if (typeof msg === 'string' && msg) return msg
    } catch { /* JSON 아님 → 원문 사용 */ }
    return text.slice(0, 500)
  } catch {
    return ''
  }
}

function billingFailure(model: string, status: number, message: string, attempt: number): ModelOutcome {
  const statusLabel = status ? ` (HTTP ${status})` : ''
  const detail = redactSecrets(`Gemini 결제 오류${statusLabel}: ${message}`).slice(0, 500)
  console.log(`💳 ${detail} → 재시도·폴백 없이 종료`)
  return { kind: 'done', result: { ...failureResult(model, detail, attempt), failReason: 'billing' } }
}

type ModelOutcome =
  | { kind: 'done'; result: SummaryResult } // 성공 또는 비-503 종결 실패
  | { kind: 'unavailable503'; result: SummaryResult } // 503 재시도 소진 → 폴백 모델 시도 신호

// 단일 모델로 요약 시도 (maxRetries만큼 503/429 재시도). 503 소진 시 폴백 신호 반환.
async function callGeminiModel(
  model: string,
  prompt: string,
  summaryBasis: string,
  title: string,
  userId: string | null,
  maxRetries: number,
  fnStart: number
): Promise<ModelOutcome> {
  const retryDelay = 2000 // 2초

  // Cloudflare 호환: 요청 시점에 env를 읽는다.
  const apiKey = process.env.GEMINI_API_KEY!
  // GEMINI_BASE_URL이 있으면(Cloudflare) AI Gateway 경유로 지역 차단 우회,
  // 없으면(Vercel) 기존 직접 호출. 끝 슬래시 중복 방지.
  const base = (process.env.GEMINI_BASE_URL ?? 'https://generativelanguage.googleapis.com').replace(/\/+$/, '')

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    // 호출마다 최대 비용을 먼저 선점하고, 응답의 실제 토큰 수로 맞춘다.
    // 한국어는 글자 수가 토큰 수보다 많으므로 글자 수를 입력 토큰의 상한으로 쓴다.
    const budget = await reserveApiBudget('gemini', geminiCost(model, prompt.length, GEMINI_MAX_OUTPUT_TOKENS))
    if (!budget) {
      return { kind: 'done', result: { ...failureResult(model, 'Gemini 비용 상한 도달', attempt), failReason: 'budget' } }
    }
    try {
      const callStart = Date.now()
      const res = await fetchWithTimeout(
        `${base}/v1beta/models/${model}:generateContent?key=${apiKey}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            // responseMimeType로 유효한 JSON만 반환하도록 강제 (따옴표 없는 값 등 깨진 JSON 방지)
            generationConfig: { temperature: 0.3, maxOutputTokens: GEMINI_MAX_OUTPUT_TOKENS, responseMimeType: 'application/json' },
          }),
        },
        GEMINI_TIMEOUT_MS
      )
      console.log(`⏱ [gemini fetch] ${Date.now() - callStart}ms (model=${model}, status=${res.status}, attempt=${attempt})`)

      // 오류 응답은 과금되지 않는다. 시간 초과는 과금 여부를 알 수 없어 선점한 비용을 그대로 둔다.
      if (!res.ok) await settleApiBudget(budget, 0)

      // 결제 오류는 재시도·폴백해도 같은 결과 → 즉시 종료 (503/429 재시도보다 먼저 판정)
      if (!res.ok && res.status !== 503) {
        const errMsg = await readGeminiErrorMessage(res)
        if (isGeminiBillingError(res.status, errMsg)) return billingFailure(model, res.status, errMsg, attempt)
      }

      if (res.status === 503) {
        if (attempt < maxRetries) {
          console.log(`⚠️ Gemini 503 에러, ${retryDelay}ms 후 재시도 (${model} ${attempt}/${maxRetries})`)
          await new Promise(resolve => setTimeout(resolve, retryDelay))
          continue
        }
        console.log(`❌ Gemini 503 에러, ${model} 최대 재시도 횟수 초과`)
        return { kind: 'unavailable503', result: failureResult(model, '503 Service Unavailable after retries', attempt) }
      }

      if (res.status === 429) {
        // Tier 1에선 거의 없지만, 만약 발생 시 retryDelay 또는 응답의 retryDelay 만큼 대기
        let waitMs = retryDelay
        try {
          const errData = await res.clone().json()
          const retryInfo = errData?.error?.details?.find(
            (d: any) => d['@type']?.includes('RetryInfo')
          )
          const retryDelayStr: string | undefined = retryInfo?.retryDelay
          if (retryDelayStr) {
            const sec = parseInt(retryDelayStr.replace(/[^0-9]/g, ''), 10)
            if (!isNaN(sec) && sec > 0) waitMs = sec * 1000
          }
        } catch {}
        if (attempt < maxRetries) {
          console.log(`⚠️ Gemini 429 에러, ${waitMs}ms 후 재시도 (${model} ${attempt}/${maxRetries})`)
          await new Promise(resolve => setTimeout(resolve, waitMs))
          continue
        }
        console.log(`❌ Gemini 429 에러, ${model} 최대 재시도 횟수 초과`)
        return { kind: 'done', result: failureResult(model, '429 Too Many Requests after retries', attempt) }
      }

      let data
      try {
        data = await res.json()
      } catch (jsonError) {
        console.log('❌ Gemini API 응답 JSON 파싱 실패:', jsonError)
        throw new Error(`API 응답 파싱 실패: ${jsonError}`)
      }
      if (data.error) {
        console.log('❌ Gemini API 에러:', JSON.stringify(data.error))
        if (res.ok) await settleApiBudget(budget, 0)
        throw new Error(data.error.message)
      }

      // 답이 비었거나 깨졌어도 토큰은 과금된다 → 내용을 보기 전에 기록한다. 생각(thinking) 토큰도 출력 요금이다.
      const usage = data.usageMetadata
      const inputTokens = usage?.promptTokenCount ?? 0
      const outputTokens = (usage?.candidatesTokenCount ?? 0) + (usage?.thoughtsTokenCount ?? 0)
      if (usage) await settleApiBudget(budget, geminiCost(model, inputTokens, outputTokens))
      // fire-and-forget: 사용량 기록 실패가 핵심 경로를 막지 않도록
      // userId가 없으면(공유 수집 등) 시스템 계정으로 귀속해 항상 기록
      logApiUsage(userId ?? SYSTEM_USER_ID, 'gemini', inputTokens, outputTokens).catch(e =>
        console.error('[gemini] logApiUsage 실패:', e)
      )

      const text = data.candidates?.[0]?.content?.parts?.[0]?.text ?? ''
      console.log('🔍 Gemini 원본 응답 길이:', text.length)
      console.log('🔍 Gemini 원본 응답 끝부분:', text.slice(-100))
      if (!text) {
        console.log('❌ Gemini 응답 비어있음:', JSON.stringify(data))
        throw new Error('빈 응답')
      }
      const clean = text.replace(/```json|```/g, '').trim()
      console.log('📝 Gemini 정리 후 응답 일부:', clean.slice(0, 200))

      // JSON 파싱 시도
      let parsed
      try {
        parsed = JSON.parse(clean)
      } catch (parseError) {
        // 복구 1회 시도: 균형 잡힌 첫 객체만 잘라내 재파싱 (예: 끝에 '}'가 덧붙은 경우)
        const recovered = extractBalancedJson(clean)
        if (recovered) {
          try {
            parsed = JSON.parse(recovered)
            console.log(`⚠️ JSON 복구 파싱 성공 (원본 ${clean.length}자 → 복구 ${recovered.length}자)`)
          } catch { /* 복구도 실패 → 아래 실패 처리 */ }
        }
        if (parsed === undefined) {
          console.log('❌ JSON 파싱 실패, 기본값 반환:', parseError)
          // 파싱 실패시 기본 요약 반환 (종결: 폴백해도 결과 동일)
          return {
            kind: 'done',
            result: {
              tldr: '',
              summary: `영상 요약을 생성할 수 없습니다: ${title}`,
              keyPoints: ['요약 생성 실패'],
              timeline: [],
              summaryBasis: '요약 실패',
              model,
              errorInfo: `JSON 파싱 오류: ${parseError}`,
              attempts: attempt,
            },
          }
        }
      }

      console.log(`⏱ [summarizeVideo total] ${Date.now() - fnStart}ms (model=${model}, basis=${summaryBasis})`)
      // tldr이 없거나 문자열이 아니면 '' 폴백 (timeline: [] 폴백과 동일한 방어)
      const tldr = stripTimes(typeof parsed.tldr === 'string' ? parsed.tldr : '')
      // 앵커 문단 정규화(모델이 빈 줄을 빠뜨린 인라인 붕괴 방어) — 문자열일 때만.
      const summary = typeof parsed.summary === 'string'
        ? stripTimes(normalizeAnchorParagraphs(parsed.summary))
        : parsed.summary
      // 본문 시각 표기 제거 — timeline의 time은 실제 시각이므로 보존하고 content만 정리.
      const keyPoints = Array.isArray(parsed.keyPoints)
        ? parsed.keyPoints.map((p: unknown) => (typeof p === 'string' ? stripTimes(p) : p))
        : parsed.keyPoints
      const timeline = Array.isArray(parsed.timeline)
        ? parsed.timeline.map((t: { time?: string; content?: string }) =>
            t && typeof t.content === 'string' ? { ...t, content: stripTimes(t.content) } : t
          )
        : parsed.timeline
      return { kind: 'done', result: { ...parsed, tldr, summary, keyPoints, timeline, summaryBasis, model, attempts: attempt } }
    } catch (e) {
      const errorInfo = redactSecrets(e instanceof Error ? e.message : typeof e === 'string' ? e : JSON.stringify(e))
      // 200 응답 본문의 error로 결제 오류가 온 경우(상태코드로 못 거른 경우)도 즉시 종료
      if (isGeminiBillingError(0, errorInfo)) return billingFailure(model, 0, errorInfo, attempt)
      const isRetryable = errorInfo.includes('503') || errorInfo.includes('429')
      if (attempt === maxRetries || !isRetryable) {
        console.log('❌ Gemini 요약 에러:', e)
        // 503이 throw로 흘러온 경우엔 폴백 신호로, 그 외엔 종결 실패로 처리
        const kind = errorInfo.includes('503') ? 'unavailable503' : 'done'
        return { kind, result: failureResult(model, errorInfo, attempt) }
      }
      // 503/429 에러는 재시도
    }
  }

  // 루프 정상 종료(도달하지 않음) — 안전하게 폴백 신호
  return { kind: 'unavailable503', result: failureResult(model, '알 수 없는 오류', maxRetries) }
}

export async function getTranscript(videoId: string, userId?: string): Promise<{
  transcript: string
  description: string
  unavailable: boolean
  transcriptExhausted?: boolean // 자막 API가 429/402(크레딧 소진) 응답 → "확정 아님"(충전/유료 전환 후 자막 가능)
  transcriptMissing?: boolean   // 자막 없음이 "확정"(콘텐츠 없음). 소진과 구분해 재시도 축소에 사용
}> {
  // Cloudflare 호환: env는 함수 내부에서 읽는다.
  const YOUTUBE_API_KEY = process.env.YOUTUBE_API_KEY!
  const fnStart = Date.now()
  let transcript = ''
  let description = ''
  let unavailable = false // 비공개/삭제 영상 (YouTube API items 비어있음)
  let transcriptExhausted = false // 429/402 = 크레딧 소진 (일시적, 재시도 여지 있음)
  let transcriptMissing = false   // 콘텐츠 없음 확정 (Supadata까지 확인해 자막 없음)
  // 크레딧 소진으로 볼 상태코드: 429(Too Many Requests) / 402(Payment Required)
  const isExhaustedStatus = (status: number) => status === 429 || status === 402

  // 1차: TranscriptAPI (자막 있는 영상은 싸게 — 성공 요청당 과금). 키가 없으면 통째로 건너뛰고
  // 기존 Supadata 흐름으로 진행(현행 동작 보존). Cloudflare 호환: env는 함수 내부에서 읽는다.
  const transcriptApiKey = process.env.TRANSCRIPTAPI_KEY
  // 우리가 정한 호출 상한에 닿으면 크레딧 소진과 똑같이 다룬다(확정 아님 → 보류 후 재시도).
  const taBudget = transcriptApiKey ? await reserveApiBudget('transcriptapi') : null
  if (transcriptApiKey && !taBudget) transcriptExhausted = true
  if (transcriptApiKey && taBudget) {
    const taStart = Date.now()
    try {
      // 세그먼트 배열(transcript)을 받아 시간 앵커([m:ss])와 함께 join → timeline 실측화에 사용.
      const res = await fetchWithTimeout(
        `https://transcriptapi.com/api/v2/youtube/transcript?video_url=${videoId}&format=json&include_timestamp=true`,
        { headers: { Authorization: `Bearer ${transcriptApiKey}` } },
        TRANSCRIPTAPI_TIMEOUT_MS
      )
      if (res.ok) {
        const data = await res.json()
        const segments = Array.isArray(data?.transcript) ? data.transcript : []
        // 시간표시 붙은 자막 생성: 매 세그먼트마다 앵커를 붙이면 너무 촘촘하므로
        // 직전 앵커와 30초 이상 벌어질 때만 [m:ss] 삽입 (start는 초 단위 float).
        const fmtTime = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`
        let lastMark = -999
        const text = segments.map((s: { text?: string; start?: number }) => {
          const t = (s?.text ?? '').trim()
          if (!t) return ''
          if (typeof s?.start === 'number' && s.start - lastMark >= 30) {
            lastMark = s.start
            return `[${fmtTime(s.start)}] ${t}`
          }
          return t
        }).filter(Boolean).join(' ').trim()
        if (!text) await settleApiBudget(taBudget, 0)
        if (text) {
          transcript = text
          // 성공 요청당 과금 → 성공 시에만 기록. userId 없으면 시스템 계정 귀속.
          logApiUsage(userId ?? SYSTEM_USER_ID, 'transcriptapi').catch(e => console.error('[transcriptapi] logApiUsage 실패:', e))
          console.log(`✅ TranscriptAPI 자막 추출 성공: ${videoId} (${Date.now() - taStart}ms)`)
        } else {
          console.log(`❌ TranscriptAPI 자막 비어있음: ${videoId} (${Date.now() - taStart}ms) → Supadata 폴백`)
        }
      } else if (isExhaustedStatus(res.status)) {
        await settleApiBudget(taBudget, 0)
        // 크레딧 소진(429/402) → "확정 아님". Supadata(Whisper)로 폴백은 시도.
        transcriptExhausted = true
        console.log(`⛔ TranscriptAPI 크레딧 소진(status=${res.status}): ${videoId} → Supadata 폴백`)
      } else {
        await settleApiBudget(taBudget, 0)
        // 자막없음(404 등) → 과금 없음. 단 자막 없음 "확정"은 Whisper까지 본 Supadata에서 판정.
        console.log(`❌ TranscriptAPI 자막 없음: ${videoId} (status=${res.status}, ${Date.now() - taStart}ms) → Supadata 폴백`)
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      console.log(`❌ TranscriptAPI 에러/timeout: ${videoId} (${Date.now() - taStart}ms) — ${msg} → Supadata 폴백`)
    }
  }

  // 2차 (TranscriptAPI 실패/자막없음 시에만): Supadata API로 자막 추출 (Whisper 폴백, timeout 적용)
  const supadataStart = Date.now()
  const sdBudget = transcript ? null : await reserveApiBudget('supadata')
  if (!transcript && !sdBudget) transcriptExhausted = true
  if (sdBudget) try {
    // lang 없이 1회만 호출 (기본 언어 자막 사용). 실패(206 등)해도 1크레딧이 차감되므로
    // 과거의 ko→기본언어 2단계 호출(자막 없는 영상마다 2크레딧 소모)을 제거.
    const res = await fetchWithTimeout(
      `https://api.supadata.ai/v1/youtube/transcript?videoId=${videoId}&text=true`,
      { headers: { 'x-api-key': process.env.SUPADATA_API_KEY! } },
      SUPADATA_TIMEOUT_MS
    )

    if (res.ok) {
      const data = await res.json()
      transcript = data.content ?? ''
      // 성공(res.ok) 시에만 기록 — 실소비되는 크레딧(성공분)과 카운트를 일치시킨다.
      // 실패해도 차감되는 크레딧은 비용 상한 집계(api-budget)에만 넣는다. userId 없으면 시스템 계정 귀속.
      logApiUsage(userId ?? SYSTEM_USER_ID, 'supadata').catch(e => console.error('[supadata] logApiUsage 실패:', e))
      if (transcript) {
        console.log(`✅ Supadata 자막 추출 성공: ${videoId} (${Date.now() - supadataStart}ms)`)
      } else {
        // res.ok(200/206)인데 content 비어있음 → Whisper까지 봐도 자막 없음 = 확정
        transcriptMissing = true
        console.log(`❌ Supadata 자막 비어있음(확정): ${videoId} (status=${res.status}, ${Date.now() - supadataStart}ms)`)
      }
    } else if (isExhaustedStatus(res.status)) {
      // 크레딧 소진(429/402) → "확정 아님"(충전/유료 전환 후 자막 가능). transcript_checked 세우지 않는다.
      transcriptExhausted = true
      await settleApiBudget(sdBudget, 0)
      console.log(`⛔ Supadata 크레딧 소진(status=${res.status}): ${videoId} (${Date.now() - supadataStart}ms)`)
    } else if (res.status >= 400 && res.status < 500) {
      // 콘텐츠 없음 확정(404 등, 4xx) → 자막 없음 확정.
      transcriptMissing = true
      console.log(`❌ Supadata 자막 없음(확정, status=${res.status}): ${videoId} (${Date.now() - supadataStart}ms)`)
    } else {
      // 5xx 등 일시 오류 → 확정 아님(다음 주기 재시도).
      console.log(`❌ Supadata 일시 오류(status=${res.status}): ${videoId} (${Date.now() - supadataStart}ms)`)
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    console.log(`❌ Supadata 에러/timeout: ${videoId} (${Date.now() - supadataStart}ms) — ${msg}`)
  }

  // 영상 설명 추출 — 1차: 공식 YouTube Data API (HTML 스크래핑은 차단/동의페이지로 100% 실패 중)
  const descStart = Date.now()
  if (await reserveApiBudget('youtube')) try {
    logApiUsage(userId ?? SYSTEM_USER_ID, 'youtube').catch(e => console.error('[youtube] logApiUsage 실패:', e))
    const res = await fetchWithTimeout(
      `https://www.googleapis.com/youtube/v3/videos?part=snippet&id=${videoId}&key=${YOUTUBE_API_KEY}`,
      {},
      YOUTUBE_HTML_TIMEOUT_MS
    )
    const data = await res.json()
    if (!res.ok || data.error) {
      console.log(`❌ YouTube API 설명 조회 실패: ${videoId} (status=${res.status}) — ${data.error?.message ?? ''}`)
    } else if (!data.items?.length) {
      // API는 정상 응답했지만 items가 비어있음 → 비공개/삭제된 영상
      unavailable = true
      console.log(`🗑 YouTube API: 비공개/삭제 영상 감지 (items 없음): ${videoId}`)
    } else {
      description = (data.items[0]?.snippet?.description ?? '').slice(0, 2000)
    }
    console.log(`⏱ [yt api] ${videoId} (${Date.now() - descStart}ms, descLen=${description.length})`)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    console.log(`❌ YouTube API 설명 조회 에러/timeout: ${videoId} (${Date.now() - descStart}ms) — ${msg}`)
  }

  // 2차 (API 폴백 실패 시에만): HTML 스크래핑 (정규식 강화). 비공개/삭제 확정 시엔 생략.
  if (!description && !unavailable) {
    const htmlStart = Date.now()
    try {
      const res = await fetchWithTimeout(
        `https://www.youtube.com/watch?v=${videoId}`,
        {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            'Accept-Language': 'ko-KR,ko;q=0.9',
          },
        },
        YOUTUBE_HTML_TIMEOUT_MS
      )
      const html = await res.text()
      // isCrawlable 순서 의존 제거: 이스케이프를 고려한 문자열 리터럴 매칭
      const descMatch = html.match(/"shortDescription":"((?:[^"\\]|\\.)*)"/)
      if (descMatch) {
        description = descMatch[1]
          .replace(/\\n/g, '\n')
          .replace(/\\"/g, '"')
          .slice(0, 2000)
      } else {
        // shortDescription이 없으면 <meta name="description"> 도 시도
        const metaMatch = html.match(/<meta name="description" content="([^"]*)"/)
        if (metaMatch) description = metaMatch[1].slice(0, 2000)
      }
      console.log(`⏱ [yt html] ${videoId} (${Date.now() - htmlStart}ms, htmlLen=${html.length}, descLen=${description.length})`)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      console.log(`❌ 설명 추출 실패/timeout: ${videoId} (${Date.now() - htmlStart}ms) — ${msg}`)
    }
  }

  console.log(`⏱ [getTranscript total] ${videoId} ${Date.now() - fnStart}ms (transcriptLen=${transcript.length})`)
  return { transcript, description, unavailable, transcriptExhausted, transcriptMissing }
}