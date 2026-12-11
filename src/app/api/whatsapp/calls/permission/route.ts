import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { MetaApiError, sendCallPermissionRequest } from '@/lib/whatsapp/meta-api'
import { resolveContactSendTarget } from '@/lib/whatsapp/wa-identity'
import { loadCallingContext } from '@/lib/calls/context'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

/**
 * POST /api/whatsapp/calls/permission
 *
 * Body: { conversation_id: string, body_text?: string }
 *
 * Sends the customer a "may we call you?" prompt with Allow / Not now
 * buttons. Meta requires the customer's consent before a business can
 * ring them. This is the free-form version, so it only works while the
 * 24-hour customer service window is open.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent')

    const limit = checkRateLimit(`calls:${userId}`, RATE_LIMITS.calls)
    if (!limit.success) return rateLimitResponse(limit)

    const body = (await request.json().catch(() => null)) as {
      conversation_id?: string
      body_text?: string
    } | null
    if (!body?.conversation_id) {
      return NextResponse.json({ error: t('calls.badRequest') }, { status: 400 })
    }
    const bodyText =
      typeof body.body_text === 'string' && body.body_text.trim()
        ? body.body_text.trim().slice(0, 1024)
        : t('calls.permissionDefaultBody')

    const { data: conversation } = await supabase
      .from('conversations')
      .select('id, contact:contacts(phone, wa_user_id)')
      .eq('id', body.conversation_id)
      .eq('account_id', accountId)
      .maybeSingle()
    if (!conversation) {
      return NextResponse.json(
        { error: t('common.conversationNotFound') },
        { status: 404 },
      )
    }

    const contact = Array.isArray(conversation.contact)
      ? conversation.contact[0]
      : conversation.contact
    const sendTarget = resolveContactSendTarget(contact)
    if (!sendTarget) {
      return NextResponse.json({ error: t('calls.contactNoPhone') }, { status: 400 })
    }

    const calling = await loadCallingContext(supabase, accountId)
    if (!calling) {
      return NextResponse.json(
        { error: t('common.whatsappNotConfiguredDot') },
        { status: 400 },
      )
    }
    if (!calling.callingEnabled) {
      return NextResponse.json(
        { error: t('calls.notEnabled'), code: 'calling_disabled' },
        { status: 400 },
      )
    }

    let messageId: string
    try {
      const result = await sendCallPermissionRequest({
        phoneNumberId: calling.phoneNumberId,
        accessToken: calling.accessToken,
        to: sendTarget.target,
        bodyText,
      })
      messageId = result.messageId
    } catch (error) {
      if (error instanceof MetaApiError) {
        console.error('[calls] permission request failed:', error.code, error.message, error.details)
        return NextResponse.json(
          { error: error.details || error.message, code: 'meta_error', meta_code: error.code },
          { status: 502 },
        )
      }
      throw error
    }

    // Leave a trace in the thread so teammates can see the ask was made.
    // The message id is Meta's, so its delivery receipts attach to it.
    const { error: saveError } = await supabase.from('messages').insert({
      conversation_id: conversation.id,
      sender_type: 'agent',
      sender_id: userId,
      content_type: 'text',
      content_text: `📞 ${bodyText}`,
      message_id: messageId,
      status: 'sent',
    })
    if (saveError) {
      console.error('[calls] permission request sent but not saved:', saveError.message)
    }

    return NextResponse.json({ success: true, message_id: messageId })
  } catch (error) {
    console.error('Error in WhatsApp call permission POST:', error)
    return toErrorResponse(error)
  }
}
