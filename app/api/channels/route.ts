import { NextResponse } from 'next/server'
import { createServerClient } from '@supabase/ssr'
import { createClient } from '@supabase/supabase-js'
import { cookies } from 'next/headers'
import { normalizeChannelUrl } from '@/lib/channel-url'
import { resolveChannel, channelTitleById, canonicalChannelUrl } from '@/lib/youtube'
import { AD_CONSENT_CHANNEL_BONUS, FREE_CHANNEL_BASE, PRO_CHANNEL_LIMIT, channelLimitFor } from '@/lib/channel-limit'
import { consentRequiredResponse } from '@/lib/consent'
import { rateLimited } from '@/lib/rate-limit'

// 서버 측 Pro 판정 — DB(profiles)의 plan/plan_expires_at만 따른다(관리자 예외 없음, lib/supabase.ts checkIsPro와 같은 원칙)
function isProPlan(plan: string | null | undefined, planExpiresAt: string | null | undefined): boolean {
  if (plan === 'vip') return true
  if (plan === 'pro') {
    if (!planExpiresAt) return true
    return new Date(planExpiresAt) > new Date()
  }
  return false
}

function channelLimitResponse(isPro: boolean, limit: number) {
  return NextResponse.json(
    {
      error: isPro
        ? `Pro는 채널을 최대 ${limit}개까지 추가할 수 있습니다.`
        : `무료 플랜은 최대 ${limit}개까지 추가 가능합니다.`,
      code: 'CHANNEL_LIMIT',
      limit,
    },
    { status: 403 }
  )
}

function channelDuplicateResponse() {
  return NextResponse.json({ error: '이미 추가된 채널입니다.', code: 'CHANNEL_DUPLICATE' }, { status: 409 })
}

export async function POST(request: Request) {
  // Cloudflare Workers는 모듈 로드 시점에 process.env가 비어 있으므로(요청 시점에 채워짐)
  // env는 핸들러 안에서 읽는다.
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!

  const cookieStore = await cookies()
  const supabase = createServerClient(supabaseUrl, supabaseAnonKey, {
    cookies: {
      getAll() {
        return cookieStore.getAll()
      },
      setAll(cookiesToSet) {
        try {
          cookiesToSet.forEach(({ name, value, options }) =>
            cookieStore.set(name, value, options)
          )
        } catch {
          // 무시
        }
      },
    },
  })

  const { data: { user }, error: userError } = await supabase.auth.getUser()
  if (userError || !user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  // 첫 로그인 동의(이용약관·만 14세 이상) 전에는 막는다.
  const consentBlock = await consentRequiredResponse(user.id)
  if (consentBlock) return consentBlock

  // === 입력 파싱 ===
  let body: { url?: string; alias?: string; emoji?: string; category_id?: string | null }
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid body' }, { status: 400 })
  }
  const url = typeof body?.url === 'string' ? body.url.trim() : ''
  // 별칭은 선택 — 비어 있으면 주소 해석 때 받은 채널 제목을 쓴다.
  const aliasInput = typeof body?.alias === 'string' ? body.alias.trim().slice(0, 100) : ''
  const emoji = typeof body?.emoji === 'string' && body.emoji ? body.emoji.slice(0, 16) : '📺'
  const categoryId = typeof body?.category_id === 'string' && body.category_id ? body.category_id : null
  if (!url || url.length > 500) {
    return NextResponse.json({ error: 'url이 필요합니다' }, { status: 400 })
  }

  // 남의 카테고리에 채널을 붙이지 못하게 한다(아래 저장은 서비스 권한이라 여기서 확인한다).
  if (categoryId) {
    const { data: category } = await supabase
      .from('categories')
      .select('id')
      .eq('id', categoryId)
      .eq('user_id', user.id)
      .maybeSingle()
    if (!category) {
      return NextResponse.json({ error: 'invalid_category' }, { status: 400 })
    }
  }

  // === 기존 채널 조회 (중복 체크 + 개수 제한에 함께 사용) ===
  const { data: existing } = await supabase
    .from('channels')
    .select('url, channel_id, is_active')
    .eq('user_id', user.id)
  const existingChannels = existing ?? []

  // === 플랜별 채널 수 제한 (활성 채널 기준) ===
  // 주소 해석(YouTube API 호출)보다 먼저 끊는다 — 어차피 추가할 수 없는 요청에 할당량을 쓰지 않는다.
  const { data: profile } = await supabase
    .from('profiles')
    .select('plan, plan_expires_at, ad_consent')
    .eq('id', user.id)
    .single()

  const isPro = isProPlan(profile?.plan, profile?.plan_expires_at)
  const activeCount = existingChannels.filter(ch => ch.is_active !== false).length
  // 한도: 무료 = 5 + 광고성 정보 수신 동의 시 1, Pro·VIP = 20 (lib/channel-limit.ts)
  // Pro가 이미 20개를 넘게 갖고 있어도 기존 채널은 그대로 두고 새 추가만 막는다.
  const limit = channelLimitFor(isPro, profile?.ad_consent)

  if (activeCount >= limit) return channelLimitResponse(isPro, limit)

  const limited = await rateLimited('channel_add', user.id)
  if (limited) return limited

  // === 입력 주소 → 채널 ID 확정 (채널·@핸들·영상·쇼츠·라이브 주소) ===
  // 해석 실패면 채널을 만들지 않는다(영상 없는 채널로 남는 것 방지).
  const resolved = await resolveChannel(url, user.id, { deferLog: true })
  if (!resolved) {
    return NextResponse.json({ error: 'invalid_channel_url' }, { status: 400 })
  }
  const channelId = resolved.channelId
  const canonicalUrl = canonicalChannelUrl(channelId)

  // === 중복 채널 방지 ===
  // channel_id 기준. channel_id가 아직 없는 기존 행은 정규화 url을 정식 주소와 비교한다.
  const normalizedCanonical = normalizeChannelUrl(canonicalUrl)
  if (existingChannels.some(ch =>
    ch.channel_id
      ? ch.channel_id === channelId
      : normalizeChannelUrl(ch.url) === normalizedCanonical
  )) {
    return channelDuplicateResponse()
  }

  // === 채널 이름 — 입력값 우선, 비어 있으면 해석 응답의 채널 제목 ===
  // /channel/UC... 주소는 해석에 API를 쓰지 않아 제목이 없다 → 이때만 제목 조회 1회.
  let alias = aliasInput
  if (!alias) {
    alias = resolved.title ?? (await channelTitleById(channelId, user.id, { deferLog: true })) ?? ''
  }
  if (!alias) {
    return NextResponse.json({ error: 'invalid_channel_url' }, { status: 400 })
  }

  // === 채널 추가 (서비스 권한) ===
  // 회원이 DB에 직접 넣으면 채널 수 제한을 건너뛰므로 회원 권한의 INSERT는 막혀 있고
  // (sql/security_hardening_2.sql) 추가는 이 경로로만 한다.
  // 위의 확인과 저장 사이에 다른 요청이 끼어들 수 있으므로, 한도·중복은 DB가 회원 행을 잠그고 다시 확인한다.
  const serviceClient = createClient(supabaseUrl, process.env.SUPABASE_SERVICE_KEY!)
  const { data: result, error: addError } = await serviceClient.rpc('add_channel', {
    p_user_id: user.id,
    p_url: canonicalUrl,
    p_channel_id: channelId,
    p_alias: alias,
    p_emoji: emoji,
    p_category_id: categoryId,
    p_free_limit: FREE_CHANNEL_BASE,
    p_consent_bonus: AD_CONSENT_CHANNEL_BONUS,
    p_pro_limit: PRO_CHANNEL_LIMIT,
  })
  if (!addError) {
    if (result?.status === 'limit') return channelLimitResponse(result.pro === true, result.limit)
    if (result?.status === 'duplicate') return channelDuplicateResponse()
    return NextResponse.json({ success: true, channel: result?.channel })
  }
  // sql/channel_limit.sql을 아직 실행하지 않은 DB(PGRST202: 함수 없음)에서는 이전 방식으로 저장한다.
  if (addError.code !== 'PGRST202') {
    console.error('[channels] 채널 저장 실패:', user.id, addError.message)
    return NextResponse.json({ error: 'server_error' }, { status: 500 })
  }
  const { data: inserted, error: insertError } = await serviceClient
    .from('channels')
    .insert({
      user_id: user.id,
      url: canonicalUrl,
      channel_id: channelId,
      alias,
      emoji,
      category_id: categoryId,
      is_active: true,
    })
    .select()
    .single()

  if (insertError) {
    console.error('[channels] 채널 저장 실패:', user.id, insertError.message)
    return NextResponse.json({ error: 'server_error' }, { status: 500 })
  }

  return NextResponse.json({ success: true, channel: inserted })
}
