/**
 * Handler for the `calls` webhook field of Meta's WhatsApp Calling API.
 *
 * One delivery can carry:
 *   - `calls[]` with `event: 'connect'`   — an inbound call ringing (with
 *     the caller's SDP offer) OR Meta's SDP answer to a call we placed.
 *   - `calls[]` with `event: 'terminate'` — the call ended for any reason.
 *   - `statuses[]` with `type: 'call'`    — RINGING / ACCEPTED / REJECTED
 *     progress of a call we placed.
 *
 * The handler only maintains the `whatsapp_calls` table. The browser is
 * told about every change over Supabase Realtime, so there is nothing to
 * push from here.
 *
 * Idempotency matters: Meta retries deliveries, and for an outbound call
 * the connect webhook can beat our own insert. Every write is therefore
 * either an insert guarded by the unique (account_id, wa_call_id) index
 * or an update that can only move a call forward — never out of a
 * terminal status.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import {
  hasUsableIdentity,
  resolveInboundIdentity,
  type WaContactPayload,
  type WaIdentity,
} from './wa-identity'
import { isUniqueViolation } from '@/lib/contacts/dedupe'

export type CallDirection = 'inbound' | 'outbound'

export type CallStatus =
  | 'ringing'
  | 'connecting'
  | 'in_progress'
  | 'completed'
  | 'missed'
  | 'rejected'
  | 'failed'

export const TERMINAL_CALL_STATUSES: readonly CallStatus[] = [
  'completed',
  'missed',
  'rejected',
  'failed',
]

interface WebhookCallError {
  code?: number
  message?: string
  title?: string
  error_data?: { details?: string }
}

export interface WebhookCall {
  id: string
  to?: string
  from?: string
  from_user_id?: string
  from_parent_user_id?: string
  to_user_id?: string
  to_parent_user_id?: string
  event: string
  direction?: 'USER_INITIATED' | 'BUSINESS_INITIATED'
  timestamp?: string
  session?: { sdp_type?: string; sdp?: string }
  /** Terminate: 'COMPLETED' | 'FAILED' (Meta's docs also show an array). */
  status?: string | string[]
  start_time?: string
  end_time?: string
  duration?: number
  biz_opaque_callback_data?: string
}

export interface WebhookCallStatus {
  id: string
  type?: string
  status: string
  timestamp?: string
  recipient_id?: string
  recipient_user_id?: string
  recipient_parent_user_id?: string
}

export interface CallsWebhookValue {
  metadata?: { display_phone_number?: string; phone_number_id?: string }
  contacts?: WaContactPayload[]
  calls?: WebhookCall[]
  statuses?: WebhookCallStatus[]
  errors?: WebhookCallError[]
}

/** What the route's contact / conversation resolvers hand back. */
export interface ResolvedThread {
  contactId: string
  conversationId: string
}

export interface CallsWebhookDeps {
  admin: SupabaseClient
  /**
   * Find-or-create the contact and conversation for an identity. Injected
   * from the webhook route so calls and messages share one definition of
   * "the same customer" (BSUID matching, phone dedupe, races).
   */
  resolveThread: (
    accountId: string,
    configOwnerUserId: string,
    identity: WaIdentity,
  ) => Promise<ResolvedThread | null>
}

function unixToIso(value: string | undefined): string | null {
  if (!value) return null
  const seconds = Number.parseInt(value, 10)
  return Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString() : null
}

/** Meta documents `status` as a string but its sample shows an array. */
function terminalOutcome(call: WebhookCall): 'failed' | 'completed' {
  const raw = Array.isArray(call.status) ? call.status : [call.status ?? '']
  return raw.some((s) => String(s).toLowerCase() === 'failed')
    ? 'failed'
    : 'completed'
}

export async function handleCallsWebhookChange(
  value: CallsWebhookValue,
  deps: CallsWebhookDeps,
): Promise<void> {
  const phoneNumberId = value.metadata?.phone_number_id
  if (!phoneNumberId) return

  const { data: configRows, error: configError } = await deps.admin
    .from('whatsapp_config')
    .select('account_id, user_id')
    .eq('phone_number_id', phoneNumberId)

  if (configError) {
    console.error('[calls-webhook] config lookup failed:', configError.message)
    return
  }
  if (!configRows || configRows.length !== 1) {
    console.error(
      `[calls-webhook] phone_number_id ${phoneNumberId} matched ${configRows?.length ?? 0} configs; call event skipped`,
    )
    return
  }
  const accountId: string = configRows[0].account_id
  const ownerUserId: string = configRows[0].user_id

  for (const call of value.calls ?? []) {
    try {
      if (call.event === 'connect') {
        await handleConnect(call, value, accountId, ownerUserId, deps)
      } else if (call.event === 'terminate') {
        await handleTerminate(call, value, accountId, ownerUserId, deps)
      }
    } catch (error) {
      console.error('[calls-webhook] failed to process call event:', call.id, error)
    }
  }

  for (const status of value.statuses ?? []) {
    if (status.type && status.type !== 'call') continue
    try {
      await handleCallStatus(status, accountId, deps)
    } catch (error) {
      console.error('[calls-webhook] failed to process call status:', status.id, error)
    }
  }
}

/**
 * The person on the other end of an inbound call. For USER_INITIATED
 * calls `from` is the customer; the contacts[] entry carries their name.
 */
function callerIdentity(call: WebhookCall, contacts?: WaContactPayload[]) {
  const contact = contacts?.[0]
  return resolveInboundIdentity(
    { from: call.from, from_user_id: call.from_user_id, from_parent_user_id: call.from_parent_user_id },
    contact,
  )
}

async function handleConnect(
  call: WebhookCall,
  value: CallsWebhookValue,
  accountId: string,
  ownerUserId: string,
  deps: CallsWebhookDeps,
): Promise<void> {
  const sdp = call.session?.sdp
  const outbound = call.direction === 'BUSINESS_INITIATED'

  if (outbound) {
    // Meta's SDP answer to the offer our browser created. The row may
    // not exist yet (this webhook can beat the /calls insert), so upsert
    // only the answer; the route fills in the rest and never clears it.
    if (!sdp) return
    const { error } = await deps.admin.from('whatsapp_calls').upsert(
      {
        account_id: accountId,
        wa_call_id: call.id,
        direction: 'outbound',
        sdp_answer: sdp,
      },
      { onConflict: 'account_id,wa_call_id' },
    )
    if (error) console.error('[calls-webhook] outbound answer save failed:', error.message)
    return
  }

  // Inbound: a customer is ringing us.
  const identity = callerIdentity(call, value.contacts)
  if (!hasUsableIdentity(identity)) {
    console.error('[calls-webhook] inbound call has neither phone nor BSUID; skipped:', call.id)
    return
  }
  const thread = await deps.resolveThread(accountId, ownerUserId, identity)
  if (!thread) return

  const { error } = await deps.admin.from('whatsapp_calls').insert({
    account_id: accountId,
    conversation_id: thread.conversationId,
    contact_id: thread.contactId,
    wa_call_id: call.id,
    direction: 'inbound',
    status: 'ringing',
    sdp_offer: sdp ?? null,
  })
  // A retried delivery hits the unique index — that is the dedupe.
  if (error && !isUniqueViolation(error)) {
    console.error('[calls-webhook] inbound call insert failed:', error.message)
  }
}

async function handleTerminate(
  call: WebhookCall,
  value: CallsWebhookValue,
  accountId: string,
  ownerUserId: string,
  deps: CallsWebhookDeps,
): Promise<void> {
  const answered = Boolean(call.start_time)
  const outcome = terminalOutcome(call)
  const inbound = call.direction !== 'BUSINESS_INITIATED'
  const error = value.errors?.[0]

  const { data: existing } = await deps.admin
    .from('whatsapp_calls')
    .select('id, status, direction, conversation_id, contact_id')
    .eq('account_id', accountId)
    .eq('wa_call_id', call.id)
    .maybeSingle()

  // What the call turned out to be. A status already decided locally
  // (we rejected it, or Meta told us the customer did) wins over the
  // generic "completed without being answered" reading.
  let status: CallStatus
  if (outcome === 'failed') {
    status = 'failed'
  } else if (answered) {
    status = 'completed'
  } else if (existing?.status === 'rejected') {
    status = 'rejected'
  } else {
    status = 'missed'
  }

  const patch = {
    status,
    started_at: unixToIso(call.start_time),
    ended_at: unixToIso(call.end_time) ?? new Date().toISOString(),
    duration_seconds: typeof call.duration === 'number' ? call.duration : null,
    failure_code: status === 'failed' ? (error?.code ?? null) : null,
    failure_message:
      status === 'failed'
        ? (error?.error_data?.details ?? error?.message ?? error?.title ?? null)
        : null,
  }

  let conversationId: string | null = existing?.conversation_id ?? null

  if (existing) {
    // Never rewrite a row that already reached a terminal status.
    if (TERMINAL_CALL_STATUSES.includes(existing.status as CallStatus)) return
    const { error: updateError } = await deps.admin
      .from('whatsapp_calls')
      .update(patch)
      .eq('id', existing.id)
    if (updateError) {
      console.error('[calls-webhook] terminate update failed:', updateError.message)
      return
    }
  } else if (inbound) {
    // We never saw the connect event (it was lost, or arrived while the
    // account was misconfigured). Still keep the call in the log.
    const identity = callerIdentity(call, value.contacts)
    if (!hasUsableIdentity(identity)) return
    const thread = await deps.resolveThread(accountId, ownerUserId, identity)
    if (!thread) return
    conversationId = thread.conversationId
    const { error: insertError } = await deps.admin.from('whatsapp_calls').insert({
      account_id: accountId,
      conversation_id: thread.conversationId,
      contact_id: thread.contactId,
      wa_call_id: call.id,
      direction: 'inbound',
      ...patch,
    })
    if (insertError && !isUniqueViolation(insertError)) {
      console.error('[calls-webhook] terminate insert failed:', insertError.message)
      return
    }
  } else {
    // An outbound call we have no row for — nothing to reconcile.
    return
  }

  // A missed inbound call should look like an unread message so the
  // thread surfaces in the inbox.
  if (status === 'missed' && inbound && conversationId) {
    const { error: bumpError } = await deps.admin.rpc('bump_conversation_on_inbound', {
      p_conversation_id: conversationId,
      p_last_message_text: '📞 Missed voice call',
    })
    if (bumpError) console.error('[calls-webhook] missed-call bump failed:', bumpError.message)
  }
}

async function handleCallStatus(
  status: WebhookCallStatus,
  accountId: string,
  deps: CallsWebhookDeps,
): Promise<void> {
  const next = status.status.toUpperCase()
  const terminal = `(${TERMINAL_CALL_STATUSES.join(',')})`

  if (next === 'REJECTED') {
    await deps.admin
      .from('whatsapp_calls')
      .update({ status: 'rejected' satisfies CallStatus })
      .eq('account_id', accountId)
      .eq('wa_call_id', status.id)
      .not('status', 'in', terminal)
    return
  }

  if (next === 'ACCEPTED') {
    await deps.admin
      .from('whatsapp_calls')
      .update({
        status: 'in_progress' satisfies CallStatus,
        started_at: unixToIso(status.timestamp) ?? new Date().toISOString(),
      })
      .eq('account_id', accountId)
      .eq('wa_call_id', status.id)
      .not('status', 'in', terminal)
    return
  }
  // RINGING needs no state change: a new outbound call is already
  // 'ringing' from the moment we placed it.
}
