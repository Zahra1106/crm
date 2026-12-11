import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import {
  MetaApiError,
  performCallAction,
  type CallAction,
} from '@/lib/whatsapp/meta-api'
import { TERMINAL_CALL_STATUSES, type CallStatus } from '@/lib/whatsapp/calls-webhook'
import { supabaseAdmin } from '@/lib/calls/admin-client'
import { loadCallingContext, looksLikeSdp } from '@/lib/calls/context'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const ACTIONS: readonly CallAction[] = ['pre_accept', 'accept', 'reject', 'terminate']

/**
 * POST /api/whatsapp/calls/:id
 *
 * Body: { action: 'pre_accept' | 'accept' | 'reject' | 'terminate',
 *         sdp_answer?: string }
 *
 * Acts on one call row of the caller's account.
 *
 *   pre_accept — inbound. Claims the call for this agent (so two
 *                teammates can't both answer) and lets Meta open the
 *                media path before the agent is connected.
 *   accept     — inbound. Media starts flowing; the call is live.
 *   reject     — inbound. Decline a ringing call.
 *   terminate  — either direction. Hang up (or cancel while ringing).
 *
 * The final status, duration and timestamps are written by the `calls`
 * webhook when Meta confirms the call ended; this route only moves the
 * row through the in-between states.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent')
    const { id } = await context.params

    const limit = checkRateLimit(`calls:${userId}`, RATE_LIMITS.calls)
    if (!limit.success) return rateLimitResponse(limit)

    if (!UUID_RE.test(id)) {
      return NextResponse.json({ error: t('calls.notFound') }, { status: 404 })
    }

    const body = (await request.json().catch(() => null)) as {
      action?: string
      sdp_answer?: string
    } | null

    const action = body?.action as CallAction | undefined
    if (!action || !ACTIONS.includes(action)) {
      return NextResponse.json({ error: t('calls.badRequest') }, { status: 400 })
    }
    const needsSdp = action === 'pre_accept' || action === 'accept'
    if (needsSdp && !looksLikeSdp(body?.sdp_answer)) {
      return NextResponse.json({ error: t('calls.badRequest') }, { status: 400 })
    }

    const admin = supabaseAdmin()
    const { data: call } = await admin
      .from('whatsapp_calls')
      .select('id, wa_call_id, direction, status, handled_by')
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle()

    if (!call) {
      return NextResponse.json({ error: t('calls.notFound') }, { status: 404 })
    }

    const isTerminal = TERMINAL_CALL_STATUSES.includes(call.status as CallStatus)

    // Hanging up something that already ended is a no-op, not an error:
    // the other side usually got there first.
    if (action === 'terminate' && isTerminal) {
      return NextResponse.json({ success: true, status: call.status })
    }
    if (action !== 'terminate' && call.direction !== 'inbound') {
      return NextResponse.json({ error: t('calls.badRequest') }, { status: 400 })
    }
    if (isTerminal) {
      return NextResponse.json(
        { error: t('calls.alreadyEnded'), code: 'call_ended' },
        { status: 409 },
      )
    }

    const calling = await loadCallingContext(supabase, accountId)
    if (!calling) {
      return NextResponse.json(
        { error: t('common.whatsappNotConfiguredDot') },
        { status: 400 },
      )
    }

    // ---- Claim: only one teammate may answer an inbound call. -------
    if (action === 'pre_accept') {
      const { data: claimed } = await admin
        .from('whatsapp_calls')
        .update({ handled_by: userId, status: 'connecting' satisfies CallStatus })
        .eq('id', call.id)
        .eq('status', 'ringing')
        .is('handled_by', null)
        .select('id')
      if (!claimed || claimed.length === 0) {
        // Either someone else just claimed it, or this agent retried.
        if (call.handled_by !== userId) {
          return NextResponse.json(
            { error: t('calls.answeredByOther'), code: 'answered_by_other' },
            { status: 409 },
          )
        }
      }
    } else if (
      (action === 'accept' || action === 'reject') &&
      call.handled_by &&
      call.handled_by !== userId
    ) {
      return NextResponse.json(
        { error: t('calls.answeredByOther'), code: 'answered_by_other' },
        { status: 409 },
      )
    }

    try {
      await performCallAction({
        phoneNumberId: calling.phoneNumberId,
        accessToken: calling.accessToken,
        callId: call.wa_call_id,
        action,
        sdpAnswer: needsSdp ? body?.sdp_answer : undefined,
      })
    } catch (error) {
      if (error instanceof MetaApiError) {
        console.error(`[calls] ${action} failed:`, error.code, error.message, error.details)
        // A failed pre-accept must hand the call back, otherwise it stays
        // claimed by an agent whose connection never opened.
        if (action === 'pre_accept') {
          await admin
            .from('whatsapp_calls')
            .update({ handled_by: null, status: 'ringing' satisfies CallStatus })
            .eq('id', call.id)
            .eq('handled_by', userId)
        }
        return NextResponse.json(
          { error: error.details || error.message, code: 'meta_error', meta_code: error.code },
          { status: 502 },
        )
      }
      throw error
    }

    // ---- Local state for the in-between steps. ----------------------
    if (action === 'accept') {
      await admin
        .from('whatsapp_calls')
        .update({
          status: 'in_progress' satisfies CallStatus,
          handled_by: userId,
          started_at: new Date().toISOString(),
        })
        .eq('id', call.id)
        .not('status', 'in', `(${TERMINAL_CALL_STATUSES.join(',')})`)
    } else if (action === 'reject') {
      await admin
        .from('whatsapp_calls')
        .update({
          status: 'rejected' satisfies CallStatus,
          handled_by: userId,
          ended_at: new Date().toISOString(),
        })
        .eq('id', call.id)
        .not('status', 'in', `(${TERMINAL_CALL_STATUSES.join(',')})`)
    }
    // `terminate`: the webhook writes the final row; the browser has
    // already torn its own connection down.

    return NextResponse.json({ success: true })
  } catch (error) {
    console.error('Error in WhatsApp call action POST:', error)
    return toErrorResponse(error)
  }
}
