import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { MetaApiError, initiateCall } from '@/lib/whatsapp/meta-api'
import { resolveContactSendTarget } from '@/lib/whatsapp/wa-identity'
import { isUniqueViolation } from '@/lib/contacts/dedupe'
import { supabaseAdmin } from '@/lib/calls/admin-client'
import {
  CALL_PERMISSION_REQUIRED_CODE,
  loadCallingContext,
  looksLikeSdp,
} from '@/lib/calls/context'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

/**
 * POST /api/whatsapp/calls
 *
 * Body: { conversation_id: string, sdp_offer: string }
 *
 * Starts a business-initiated voice call. The browser has already
 * created its WebRTC offer (microphone attached, ICE gathered); this
 * route hands it to Meta, records the call, and returns our row id. The
 * SDP answer comes back later through the `calls` webhook and reaches
 * the browser over Realtime.
 *
 * 409 + `code: 'permission_required'` means the customer has not allowed
 * calls yet — the UI answers by offering to send a permission request.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent')

    const limit = checkRateLimit(`calls:${userId}`, RATE_LIMITS.calls)
    if (!limit.success) return rateLimitResponse(limit)

    const body = (await request.json().catch(() => null)) as {
      conversation_id?: string
      sdp_offer?: string
    } | null

    if (!body?.conversation_id || !looksLikeSdp(body.sdp_offer)) {
      return NextResponse.json({ error: t('calls.badRequest') }, { status: 400 })
    }

    const { data: conversation } = await supabase
      .from('conversations')
      .select('id, contact:contacts(id, phone, wa_user_id)')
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
    if (!contact || !sendTarget) {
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

    let waCallId: string
    try {
      const result = await initiateCall({
        phoneNumberId: calling.phoneNumberId,
        accessToken: calling.accessToken,
        to: sendTarget.target,
        sdpOffer: body.sdp_offer,
      })
      waCallId = result.callId
    } catch (error) {
      if (error instanceof MetaApiError) {
        console.error('[calls] initiate failed:', error.code, error.message, error.details)
        if (error.code === CALL_PERMISSION_REQUIRED_CODE) {
          return NextResponse.json(
            { error: t('calls.permissionRequired'), code: 'permission_required' },
            { status: 409 },
          )
        }
        return NextResponse.json(
          {
            error: error.details || error.message,
            code: 'meta_error',
            meta_code: error.code,
          },
          { status: 502 },
        )
      }
      throw error
    }

    const admin = supabaseAdmin()
    const row = {
      account_id: accountId,
      conversation_id: conversation.id,
      contact_id: contact.id,
      wa_call_id: waCallId,
      direction: 'outbound' as const,
      status: 'ringing' as const,
      handled_by: userId,
    }
    const { data: inserted, error: insertError } = await admin
      .from('whatsapp_calls')
      .insert(row)
      .select('id')
      .single()

    let callRowId = inserted?.id as string | undefined
    if (insertError) {
      if (!isUniqueViolation(insertError)) {
        console.error('[calls] failed to record call:', insertError.message)
        return NextResponse.json({ error: t('calls.saveFailed') }, { status: 500 })
      }
      // The webhook beat us here and created the row with Meta's SDP
      // answer. Fill in the rest without touching what it wrote.
      const { data: updated, error: updateError } = await admin
        .from('whatsapp_calls')
        .update({
          conversation_id: row.conversation_id,
          contact_id: row.contact_id,
          handled_by: row.handled_by,
        })
        .eq('account_id', accountId)
        .eq('wa_call_id', waCallId)
        .select('id')
        .single()
      if (updateError || !updated) {
        console.error('[calls] failed to finish raced call row:', updateError?.message)
        return NextResponse.json({ error: t('calls.saveFailed') }, { status: 500 })
      }
      callRowId = updated.id
    }

    return NextResponse.json({ id: callRowId, wa_call_id: waCallId })
  } catch (error) {
    console.error('Error in WhatsApp calls POST:', error)
    return toErrorResponse(error)
  }
}
