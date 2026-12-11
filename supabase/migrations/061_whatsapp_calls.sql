-- ============================================================
-- 061_whatsapp_calls.sql — WhatsApp Business Calling (voice)
--
-- Adds the data model for placing and receiving WhatsApp voice calls
-- through Meta's Cloud API Calling API:
--
--   * `whatsapp_calls`  — one row per call (inbound or outbound). The
--     webhook creates / updates rows; the browser reads them over
--     Supabase Realtime to ring, connect and show the call log.
--   * `whatsapp_config.calling_enabled` — the account-level switch the
--     Settings screen flips (it also pushes `calling.status` to Meta).
--
-- Design notes
--   - Account-scoped. Every row carries `account_id`; any member of the
--     account can SELECT, mirroring `conversations` / `messages`.
--   - No client INSERT / UPDATE / DELETE policy. Calls are created and
--     mutated only by server code (webhook + /api/whatsapp/calls/*),
--     which use the service-role client after their own role checks.
--   - `sdp_offer` / `sdp_answer` hold the WebRTC session descriptions.
--     They are only needed while the call is being set up, but are kept
--     on the row because the browser learns about an inbound call (and
--     the answer to an outbound one) through Realtime.
--   - REPLICA IDENTITY FULL so UPDATE payloads carry the whole row.
--
-- Idempotent — safe to run multiple times.
-- ============================================================

CREATE TABLE IF NOT EXISTS whatsapp_calls (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id       uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  conversation_id  uuid REFERENCES conversations(id) ON DELETE SET NULL,
  contact_id       uuid REFERENCES contacts(id) ON DELETE SET NULL,

  -- Meta's call id ("wacid.…"). Unique per account so a retried
  -- webhook delivery can never create a second row for the same call.
  wa_call_id       text NOT NULL,

  direction        text NOT NULL CHECK (direction IN ('inbound', 'outbound')),

  -- ringing     — inbound: waiting for an agent / outbound: dialled, not picked up
  -- connecting  — an agent accepted, media is being set up
  -- in_progress — media flowing
  -- completed   — ended after being answered
  -- missed      — inbound call nobody picked up in time
  -- rejected    — declined (by the agent for inbound, by the customer for outbound)
  -- failed      — could not connect / ended on an error
  status           text NOT NULL DEFAULT 'ringing' CHECK (
    status IN ('ringing', 'connecting', 'in_progress', 'completed', 'missed', 'rejected', 'failed')
  ),

  -- WebRTC session descriptions (RFC 8866). Inbound: Meta's offer.
  -- Outbound: Meta's answer to the offer the browser created.
  sdp_offer        text,
  sdp_answer       text,

  -- The teammate who placed (outbound) or answered (inbound) the call.
  handled_by       uuid REFERENCES auth.users(id) ON DELETE SET NULL,

  started_at       timestamptz,          -- when the call was answered
  ended_at         timestamptz,
  duration_seconds integer,

  failure_code     integer,              -- Meta calling error code, when failed
  failure_message  text,

  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_calls_account_wa_call_id_idx
  ON whatsapp_calls (account_id, wa_call_id);

CREATE INDEX IF NOT EXISTS whatsapp_calls_conversation_idx
  ON whatsapp_calls (conversation_id, created_at DESC);

CREATE INDEX IF NOT EXISTS whatsapp_calls_account_created_idx
  ON whatsapp_calls (account_id, created_at DESC);

-- Keep updated_at honest without every writer having to remember it.
CREATE OR REPLACE FUNCTION public.whatsapp_calls_touch_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS whatsapp_calls_touch_updated_at ON whatsapp_calls;
CREATE TRIGGER whatsapp_calls_touch_updated_at
  BEFORE UPDATE ON whatsapp_calls
  FOR EACH ROW EXECUTE FUNCTION public.whatsapp_calls_touch_updated_at();

ALTER TABLE whatsapp_calls REPLICA IDENTITY FULL;
ALTER TABLE whatsapp_calls ENABLE ROW LEVEL SECURITY;

-- SELECT: any member of the account (viewer+). All writes go through
-- the service role, so there is deliberately no INSERT/UPDATE/DELETE
-- policy for `authenticated`.
DROP POLICY IF EXISTS whatsapp_calls_select ON whatsapp_calls;
CREATE POLICY whatsapp_calls_select ON whatsapp_calls FOR SELECT
  USING (is_account_member(account_id));

-- Newer Supabase projects no longer hand out table privileges
-- automatically, so state them explicitly.
GRANT SELECT ON whatsapp_calls TO authenticated;
GRANT ALL ON whatsapp_calls TO service_role;

-- Realtime: the dashboard rings / connects / logs calls off this table.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime' AND tablename = 'whatsapp_calls'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE whatsapp_calls;
  END IF;
END $$;

-- ------------------------------------------------------------
-- Account-level calling switch
-- ------------------------------------------------------------
ALTER TABLE whatsapp_config
  ADD COLUMN IF NOT EXISTS calling_enabled boolean NOT NULL DEFAULT false;

-- ------------------------------------------------------------
-- redeem_invitation: also treat call history as account data
--
-- A user joining another account has their old (solo) account deleted,
-- but only if it holds no data. `whatsapp_calls` is account-scoped, so
-- it must be part of that check — otherwise call history would be
-- silently cascade-deleted along with the account. Identical to the
-- definition in 047 apart from the one added table.
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.redeem_invitation(
  p_token_hash TEXT
) RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_id UUID := auth.uid();
  v_inv account_invitations%ROWTYPE;
  v_old_account_id UUID;
  v_old_account_owner UUID;
  v_has_other_members BOOLEAN;
  v_has_data BOOLEAN;
BEGIN
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_inv
  FROM account_invitations
  WHERE token_hash = p_token_hash
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invitation not found' USING ERRCODE = '22023';
  END IF;
  IF v_inv.accepted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Invitation has already been redeemed'
      USING ERRCODE = '22023';
  END IF;
  IF v_inv.expires_at <= NOW() THEN
    RAISE EXCEPTION 'Invitation has expired' USING ERRCODE = '22023';
  END IF;

  SELECT p.account_id, a.owner_user_id
  INTO v_old_account_id, v_old_account_owner
  FROM profiles p
  JOIN accounts a ON a.id = p.account_id
  WHERE p.user_id = v_caller_id
  FOR UPDATE OF p, a;

  IF v_old_account_id IS NULL THEN
    RAISE EXCEPTION 'Caller has no profile' USING ERRCODE = '42501';
  END IF;

  IF v_old_account_id = v_inv.account_id THEN
    RAISE EXCEPTION 'You are already a member of this account'
      USING ERRCODE = '23505';
  END IF;

  IF v_old_account_owner <> v_caller_id THEN
    RAISE EXCEPTION 'You are already in a shared account; sign up with a different email to join this one'
      USING ERRCODE = '23505';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM profiles
    WHERE account_id = v_old_account_id
      AND user_id <> v_caller_id
  ) INTO v_has_other_members;

  IF v_has_other_members THEN
    RAISE EXCEPTION 'Your account has other members; remove them or transfer ownership before joining another account'
      USING ERRCODE = '23505';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM contacts WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM conversations WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM broadcasts WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automations WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automation_logs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automation_pending_executions WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM flows WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM flow_runs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM pipelines WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM deals WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM message_templates WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM tags WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM custom_fields WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM contact_notes WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM whatsapp_config WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM api_keys WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM webhook_endpoints WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM quick_replies WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM notifications WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_configs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_knowledge_documents WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_knowledge_chunks WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_usage_log WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM whatsapp_calls WHERE account_id = v_old_account_id
    LIMIT 1
  ) INTO v_has_data;

  IF v_has_data THEN
    RAISE EXCEPTION 'Your account already contains data; sign up with a different email to join this one'
      USING ERRCODE = '23505';
  END IF;

  UPDATE profiles
  SET account_id = v_inv.account_id,
      account_role = v_inv.role
  WHERE user_id = v_caller_id;

  UPDATE account_invitations
  SET accepted_at = NOW(),
      accepted_by_user_id = v_caller_id
  WHERE id = v_inv.id;

  DELETE FROM accounts WHERE id = v_old_account_id;

  RETURN v_inv.account_id;
END;
$$;;

ALTER FUNCTION public.redeem_invitation(TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.redeem_invitation(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.redeem_invitation(TEXT) TO authenticated;
