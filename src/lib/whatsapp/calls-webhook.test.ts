import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  handleCallsWebhookChange,
  type CallsWebhookValue,
} from './calls-webhook'

/**
 * A tiny recording stand-in for the Supabase client. Each `from()`
 * chain records what was written and resolves reads from `reads`.
 */
function fakeAdmin(opts: {
  configRows?: Array<{ account_id: string; user_id: string }>
  existingCall?: Record<string, unknown> | null
  insertError?: { code: string; message: string } | null
}) {
  const writes: Array<{ table: string; op: string; payload: unknown; filters: unknown[][] }> = []
  const rpcs: Array<{ fn: string; args: unknown }> = []

  const chain = (table: string, op: string, payload: unknown) => {
    const filters: unknown[][] = []
    const record = () => writes.push({ table, op, payload, filters })
    const result = { error: op === 'insert' ? (opts.insertError ?? null) : null }
    const api: Record<string, unknown> = {
      eq: (...a: unknown[]) => (filters.push(['eq', ...a]), api),
      is: (...a: unknown[]) => (filters.push(['is', ...a]), api),
      not: (...a: unknown[]) => (filters.push(['not', ...a]), api),
      select: () => api,
      single: async () => result,
      then: (resolve: (v: unknown) => unknown) => {
        record()
        return Promise.resolve(result).then(resolve)
      },
    }
    return api
  }

  const admin = {
    from: (table: string) => ({
      select: () => {
        const q: Record<string, unknown> = {
          eq: () => q,
          maybeSingle: async () => ({ data: opts.existingCall ?? null, error: null }),
          then: (resolve: (v: unknown) => unknown) =>
            Promise.resolve({
              data: table === 'whatsapp_config' ? (opts.configRows ?? []) : [],
              error: null,
            }).then(resolve),
        }
        return q
      },
      insert: (payload: unknown) => chain(table, 'insert', payload),
      upsert: (payload: unknown) => chain(table, 'upsert', payload),
      update: (payload: unknown) => chain(table, 'update', payload),
    }),
    rpc: async (fn: string, args: unknown) => {
      rpcs.push({ fn, args })
      return { error: null }
    },
  } as unknown as SupabaseClient

  return { admin, writes, rpcs }
}

const CONFIG = [{ account_id: 'acc-1', user_id: 'owner-1' }]
const resolveThread = vi.fn(async () => ({ contactId: 'contact-1', conversationId: 'conv-1' }))

function value(extra: Partial<CallsWebhookValue>): CallsWebhookValue {
  return { metadata: { phone_number_id: 'pn-1', display_phone_number: '1555' }, ...extra }
}

describe('handleCallsWebhookChange', () => {
  it('records an inbound call as ringing with the caller SDP offer', async () => {
    const { admin, writes } = fakeAdmin({ configRows: CONFIG })
    await handleCallsWebhookChange(
      value({
        contacts: [{ profile: { name: 'Sana' }, wa_id: '923001234567' }],
        calls: [
          {
            id: 'wacid.1',
            from: '923001234567',
            to: '1555',
            event: 'connect',
            direction: 'USER_INITIATED',
            session: { sdp_type: 'offer', sdp: 'v=0 offer' },
          },
        ],
      }),
      { admin, resolveThread },
    )
    const insert = writes.find((w) => w.table === 'whatsapp_calls' && w.op === 'insert')
    expect(insert?.payload).toMatchObject({
      account_id: 'acc-1',
      conversation_id: 'conv-1',
      contact_id: 'contact-1',
      wa_call_id: 'wacid.1',
      direction: 'inbound',
      status: 'ringing',
      sdp_offer: 'v=0 offer',
    })
  })

  it('ignores a retried delivery that hits the unique index', async () => {
    const { admin } = fakeAdmin({
      configRows: CONFIG,
      insertError: { code: '23505', message: 'duplicate key' },
    })
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await handleCallsWebhookChange(
      value({
        contacts: [{ profile: {}, wa_id: '923001234567' }],
        calls: [
          { id: 'wacid.1', from: '923001234567', event: 'connect', direction: 'USER_INITIATED' },
        ],
      }),
      { admin, resolveThread },
    )
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it('stores the SDP answer of an outbound call without clobbering the row', async () => {
    const { admin, writes } = fakeAdmin({ configRows: CONFIG })
    await handleCallsWebhookChange(
      value({
        calls: [
          {
            id: 'wacid.2',
            event: 'connect',
            direction: 'BUSINESS_INITIATED',
            session: { sdp_type: 'answer', sdp: 'v=0 answer' },
          },
        ],
      }),
      { admin, resolveThread },
    )
    const upsert = writes.find((w) => w.op === 'upsert')
    expect(upsert?.payload).toEqual({
      account_id: 'acc-1',
      wa_call_id: 'wacid.2',
      direction: 'outbound',
      sdp_answer: 'v=0 answer',
    })
  })

  it('marks an unanswered inbound call as missed and bumps the conversation', async () => {
    const { admin, writes, rpcs } = fakeAdmin({
      configRows: CONFIG,
      existingCall: {
        id: 'row-1',
        status: 'ringing',
        direction: 'inbound',
        conversation_id: 'conv-1',
        contact_id: 'contact-1',
      },
    })
    await handleCallsWebhookChange(
      value({
        calls: [
          { id: 'wacid.3', event: 'terminate', direction: 'USER_INITIATED', status: 'COMPLETED' },
        ],
      }),
      { admin, resolveThread },
    )
    const update = writes.find((w) => w.op === 'update')
    expect(update?.payload).toMatchObject({ status: 'missed', duration_seconds: null })
    expect(rpcs).toEqual([
      {
        fn: 'bump_conversation_on_inbound',
        args: { p_conversation_id: 'conv-1', p_last_message_text: '📞 Missed voice call' },
      },
    ])
  })

  it('completes an answered call with its duration', async () => {
    const { admin, writes, rpcs } = fakeAdmin({
      configRows: CONFIG,
      existingCall: { id: 'row-2', status: 'in_progress', direction: 'inbound', conversation_id: 'c' },
    })
    await handleCallsWebhookChange(
      value({
        calls: [
          {
            id: 'wacid.4',
            event: 'terminate',
            direction: 'USER_INITIATED',
            status: 'COMPLETED',
            start_time: '1700000000',
            end_time: '1700000120',
            duration: 120,
          },
        ],
      }),
      { admin, resolveThread },
    )
    expect(writes.find((w) => w.op === 'update')?.payload).toMatchObject({
      status: 'completed',
      duration_seconds: 120,
      started_at: new Date(1700000000 * 1000).toISOString(),
    })
    expect(rpcs).toHaveLength(0)
  })

  it('treats an unanswered outbound call as missed', async () => {
    const { admin, writes } = fakeAdmin({
      configRows: CONFIG,
      existingCall: { id: 'row-3', status: 'ringing', direction: 'outbound' },
    })
    await handleCallsWebhookChange(
      value({
        calls: [{ id: 'wacid.5', event: 'terminate', direction: 'BUSINESS_INITIATED', status: 'COMPLETED' }],
      }),
      { admin, resolveThread },
    )
    expect(writes.find((w) => w.op === 'update')?.payload).toMatchObject({ status: 'missed' })
  })

  it('never rewrites a call that already reached a terminal status', async () => {
    const { admin, writes } = fakeAdmin({
      configRows: CONFIG,
      existingCall: { id: 'row-4', status: 'rejected', direction: 'inbound', conversation_id: 'c' },
    })
    await handleCallsWebhookChange(
      value({
        calls: [{ id: 'wacid.6', event: 'terminate', direction: 'USER_INITIATED', status: 'COMPLETED' }],
      }),
      { admin, resolveThread },
    )
    expect(writes.filter((w) => w.op === 'update')).toHaveLength(0)
  })

  it('records a failed call with Meta\'s error', async () => {
    const { admin, writes } = fakeAdmin({
      configRows: CONFIG,
      existingCall: { id: 'row-5', status: 'connecting', direction: 'inbound', conversation_id: 'c' },
    })
    await handleCallsWebhookChange(
      value({
        calls: [{ id: 'wacid.7', event: 'terminate', direction: 'USER_INITIATED', status: 'FAILED' }],
        errors: [{ code: 138007, message: 'Call connection failure' }],
      }),
      { admin, resolveThread },
    )
    expect(writes.find((w) => w.op === 'update')?.payload).toMatchObject({
      status: 'failed',
      failure_code: 138007,
      failure_message: 'Call connection failure',
    })
  })

  it('moves an outbound call to in_progress on ACCEPTED and rejected on REJECTED', async () => {
    const { admin, writes } = fakeAdmin({ configRows: CONFIG })
    await handleCallsWebhookChange(
      value({
        statuses: [
          { id: 'wacid.8', type: 'call', status: 'RINGING' },
          { id: 'wacid.8', type: 'call', status: 'ACCEPTED', timestamp: '1700000000' },
          { id: 'wacid.9', type: 'call', status: 'REJECTED' },
        ],
      }),
      { admin, resolveThread },
    )
    const updates = writes.filter((w) => w.op === 'update')
    expect(updates).toHaveLength(2)
    expect(updates[0].payload).toMatchObject({ status: 'in_progress' })
    expect(updates[1].payload).toMatchObject({ status: 'rejected' })
  })

  it('skips events for a phone number that maps to no account', async () => {
    const { admin, writes } = fakeAdmin({ configRows: [] })
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await handleCallsWebhookChange(
      value({ calls: [{ id: 'wacid.10', event: 'connect', direction: 'USER_INITIATED', from: '1' }] }),
      { admin, resolveThread },
    )
    expect(writes).toHaveLength(0)
    spy.mockRestore()
  })
})
