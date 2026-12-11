import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { MetaApiError, updateCallingSettings } from '@/lib/whatsapp/meta-api'
import { supabaseAdmin } from '@/lib/calls/admin-client'
import { loadCallingContext } from '@/lib/calls/context'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

/**
 * GET  /api/whatsapp/calls/settings → { configured, calling_enabled }
 * POST /api/whatsapp/calls/settings   { enabled: boolean }
 *
 * The account-level calling switch. Turning it on tells Meta to enable
 * the Calling API on the business number (which is what makes WhatsApp
 * show the call button) and records the flag the dashboard keys its
 * dial buttons off. Admin-only to change: it alters how the number
 * behaves for every customer.
 */
export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('viewer')
    const calling = await loadCallingContext(supabase, accountId)
    return NextResponse.json({
      configured: Boolean(calling),
      calling_enabled: calling?.callingEnabled ?? false,
    })
  } catch (error) {
    console.error('Error in WhatsApp calls settings GET:', error)
    return toErrorResponse(error)
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('admin')

    const limit = checkRateLimit(`calls-settings:${userId}`, RATE_LIMITS.calls)
    if (!limit.success) return rateLimitResponse(limit)

    const body = (await request.json().catch(() => null)) as {
      enabled?: unknown
    } | null
    if (typeof body?.enabled !== 'boolean') {
      return NextResponse.json({ error: t('calls.badRequest') }, { status: 400 })
    }

    const calling = await loadCallingContext(supabase, accountId)
    if (!calling) {
      return NextResponse.json(
        { error: t('common.whatsappNotConfiguredDot') },
        { status: 400 },
      )
    }

    try {
      await updateCallingSettings({
        phoneNumberId: calling.phoneNumberId,
        accessToken: calling.accessToken,
        enabled: body.enabled,
      })
    } catch (error) {
      if (error instanceof MetaApiError) {
        console.error('[calls] settings update failed:', error.code, error.message, error.details)
        return NextResponse.json(
          { error: error.details || error.message, code: 'meta_error', meta_code: error.code },
          { status: 502 },
        )
      }
      throw error
    }

    const { error: saveError } = await supabaseAdmin()
      .from('whatsapp_config')
      .update({ calling_enabled: body.enabled })
      .eq('account_id', accountId)
    if (saveError) {
      console.error('[calls] failed to save calling flag:', saveError.message)
      return NextResponse.json({ error: t('calls.saveFailed') }, { status: 500 })
    }

    return NextResponse.json({ success: true, calling_enabled: body.enabled })
  } catch (error) {
    console.error('Error in WhatsApp calls settings POST:', error)
    return toErrorResponse(error)
  }
}
