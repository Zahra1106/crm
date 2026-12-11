import type { SupabaseClient } from '@supabase/supabase-js'
import { decrypt } from '@/lib/whatsapp/encryption'

export interface CallingContext {
  phoneNumberId: string
  accessToken: string
  callingEnabled: boolean
}

/**
 * The account's WhatsApp number + decrypted token + calling switch.
 * Returns null when WhatsApp isn't configured at all.
 */
export async function loadCallingContext(
  supabase: SupabaseClient,
  accountId: string,
): Promise<CallingContext | null> {
  const { data, error } = await supabase
    .from('whatsapp_config')
    .select('phone_number_id, access_token, calling_enabled')
    .eq('account_id', accountId)
    .maybeSingle()

  if (error || !data) return null
  return {
    phoneNumberId: data.phone_number_id,
    accessToken: decrypt(data.access_token),
    callingEnabled: data.calling_enabled === true,
  }
}

/** Meta error code for "the customer has not granted call permission". */
export const CALL_PERMISSION_REQUIRED_CODE = 138006

/** Loose check that a string is an SDP blob, not arbitrary input. */
export function looksLikeSdp(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 20 &&
    value.length < 60_000 &&
    value.startsWith('v=0')
  )
}
