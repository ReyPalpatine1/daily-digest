import { NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { decodeLinkCode, getLinkSecret } from '@/lib/telegram-link'

type TelegramUpdate = {
  message?: {
    chat: { id: number }
    text?: string
    from?: { first_name?: string }
  }
}

async function sendTelegramMessage(botToken: string, chatId: number, text: string): Promise<void> {
  try {
    await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text }),
    })
  } catch {
    // 발송 실패는 무시 — 연결은 이미 저장됨
  }
}

export async function POST(request: Request) {
  // 시크릿이 없으면 검증을 건너뛰지 않고 거부한다(미설정 시 누구나 호출할 수 있게 되는 구멍 방지).
  const webhookSecret = process.env.TELEGRAM_WEBHOOK_SECRET
  if (!webhookSecret) {
    console.error('[telegram/webhook] TELEGRAM_WEBHOOK_SECRET 미설정 — 요청 거부')
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }
  if (request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== webhookSecret) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  const botToken = process.env.TELEGRAM_BOT_TOKEN ?? ''
  const linkSecret = getLinkSecret()
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_KEY!

  let update: TelegramUpdate
  try {
    update = await request.json()
  } catch {
    return NextResponse.json({ ok: true })
  }

  const message = update.message
  if (!message) return NextResponse.json({ ok: true })

  const chatId = message.chat.id
  const text = message.text ?? ''

  if (!text.startsWith('/start')) return NextResponse.json({ ok: true })

  const parts = text.split(' ')
  const code = parts[1]?.trim()

  if (!code) {
    if (botToken) {
      await sendTelegramMessage(botToken, chatId, '안녕하세요! Daily Video Digest 봇입니다.\n앱에서 연결 버튼을 누른 후 다시 시작해주세요.')
    }
    return NextResponse.json({ ok: true })
  }

  const decoded = linkSecret ? decodeLinkCode(code, linkSecret) : null

  if (!decoded) {
    if (botToken) {
      await sendTelegramMessage(botToken, chatId, '유효하지 않은 연결 코드입니다. 앱에서 다시 연결 버튼을 눌러주세요.')
    }
    return NextResponse.json({ ok: true })
  }

  if (decoded.expired) {
    if (botToken) {
      await sendTelegramMessage(botToken, chatId, '연결 코드가 만료되었습니다 (유효기간 10분). 앱에서 다시 연결 버튼을 눌러주세요.')
    }
    return NextResponse.json({ ok: true })
  }

  const serviceClient = createClient(supabaseUrl, supabaseServiceKey)
  // 연결 완료: chat_id 저장 + 발송 채널을 telegram으로 전환(택1).
  await serviceClient
    .from('settings')
    .update({ telegram_chat_id: chatId.toString(), delivery_method: 'telegram' })
    .eq('user_id', decoded.userId)

  if (botToken) {
    const name = message.from?.first_name ?? '사용자'
    await sendTelegramMessage(
      botToken,
      chatId,
      `${name}님, Daily Video Digest 텔레그램 연결이 완료되었습니다!\n이제 이 채널로 다이제스트를 받아보실 수 있습니다. 🎉`,
    )
  }

  return NextResponse.json({ ok: true })
}
