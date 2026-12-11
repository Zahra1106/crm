import { createClient, type SupabaseClient } from '@supabase/supabase-js'

// Lazy, shared service-role client for the calling path. The calls table
// has no client write policies (see migration 061): every mutation goes
// through a server route that has already checked the caller's role.
// Mirrors src/lib/ai/admin-client.ts.
let _adminClient: SupabaseClient | null = null

export function supabaseAdmin(): SupabaseClient {
  if (!_adminClient) {
    _adminClient = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
    )
  }
  return _adminClient
}
