BEGIN;

-- Assistant chat. A message is what a member (or, later, an external source) said.
-- Its trust level is recorded, never inferred, so external text is isolated from
-- trusted member instructions.
CREATE TABLE public.agent_message (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  author_id uuid NOT NULL,
  input_trust varchar(24) NOT NULL CHECK (input_trust IN ('TRUSTED_MEMBER', 'UNTRUSTED_EXTERNAL')),
  body varchar(2000) NOT NULL CHECK (length(btrim(body)) >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, author_id) REFERENCES public.tenant_member (tenant_id, id) ON DELETE RESTRICT
);
CREATE INDEX agent_message_tenant_id_created_idx ON public.agent_message (tenant_id, created_at);

-- A typed proposal can only change state through a human decision by a different
-- member. Nothing here executes the proposed change: approval records a decision.
CREATE TABLE public.agent_proposal (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  message_id uuid NOT NULL,
  proposer_id uuid NOT NULL,
  kind varchar(16) NOT NULL CHECK (kind IN ('CREATE_GOAL', 'ARCHIVE_GOAL')),
  input_trust varchar(24) NOT NULL CHECK (input_trust IN ('TRUSTED_MEMBER', 'UNTRUSTED_EXTERNAL')),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object' AND pg_column_size(payload) <= 4096),
  status varchar(20) NOT NULL DEFAULT 'PENDING_APPROVAL'
    CHECK (status IN ('PENDING_APPROVAL', 'APPROVED', 'REJECTED')),
  decided_by uuid,
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, message_id) REFERENCES public.agent_message (tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, proposer_id) REFERENCES public.tenant_member (tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, decided_by) REFERENCES public.tenant_member (tenant_id, id) ON DELETE RESTRICT,
  CHECK ((status = 'PENDING_APPROVAL') = (decided_by IS NULL AND decided_at IS NULL)),
  CHECK (decided_by IS NULL OR decided_by <> proposer_id)
);
CREATE INDEX agent_proposal_tenant_id_message_idx ON public.agent_proposal (tenant_id, message_id);

-- Messages are append-only. A proposal may move only from PENDING_APPROVAL to a
-- decision, and its content is fixed at creation.
CREATE TRIGGER agent_message_append_only
  BEFORE UPDATE OR DELETE ON public.agent_message
  FOR EACH ROW EXECUTE FUNCTION public.reject_ai_history_mutation();

CREATE FUNCTION public.agent_proposal_transition_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'agent proposals are append-only' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.status <> 'PENDING_APPROVAL'
     OR NEW.status NOT IN ('APPROVED', 'REJECTED')
     OR NEW.id <> OLD.id OR NEW.tenant_id <> OLD.tenant_id OR NEW.message_id <> OLD.message_id
     OR NEW.proposer_id <> OLD.proposer_id OR NEW.kind <> OLD.kind
     OR NEW.input_trust <> OLD.input_trust OR NEW.payload <> OLD.payload
     OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'agent proposal transition is not allowed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION public.agent_proposal_transition_guard() FROM PUBLIC;

CREATE TRIGGER agent_proposal_transition
  BEFORE UPDATE OR DELETE ON public.agent_proposal
  FOR EACH ROW EXECUTE FUNCTION public.agent_proposal_transition_guard();

ALTER TABLE public.agent_message ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agent_message FORCE ROW LEVEL SECURITY;
ALTER TABLE public.agent_proposal ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agent_proposal FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.agent_message, public.agent_proposal FROM PUBLIC;
GRANT SELECT, INSERT ON public.agent_message TO demandda_workspace_guard;
GRANT SELECT, INSERT ON public.agent_proposal TO demandda_workspace_guard;
GRANT UPDATE (status, decided_by, decided_at) ON public.agent_proposal TO demandda_workspace_guard;

CREATE POLICY agent_message_guard ON public.agent_message TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY agent_proposal_guard ON public.agent_proposal TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- Chat and proposal actions are audited as member actions, like the other AI writes.
CREATE POLICY audit_event_chat_guard ON public.audit_event FOR INSERT TO demandda_workspace_guard
  WITH CHECK (
    tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    AND actor_type = 'MEMBER'
    AND (
      (action = 'ai.chat_posted' AND object_type = 'agent_message')
      OR (action = 'ai.proposal_created' AND object_type = 'agent_proposal')
      OR (action IN ('ai.proposal_approved', 'ai.proposal_rejected') AND object_type = 'agent_proposal')
    )
  );

CREATE FUNCTION public.workspace_chat(
  session_digest text,
  workspace_id uuid,
  operation text,
  payload jsonb DEFAULT NULL,
  audit_request_id text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' SET app.workspace_user_id = '' SET app.tenant_id = '' AS $$
DECLARE
  identity_id uuid;
  actor_id uuid;
  actor_role public.member_role;
  workspace_status public.tenant_status;
  uuid_re text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  target_id uuid;
  new_id uuid;
  proposal_row public.agent_proposal%ROWTYPE;
  message_trust text;
  body_text text;
  messages_json jsonb;
  proposed_kind text;
  decision text;
BEGIN
  SELECT s.user_id INTO identity_id
  FROM public.identity_session s
  JOIN public.user_account u ON u.id = s.user_id
  WHERE s.token_hash = session_digest
    AND s.expires_at > statement_timestamp()
    AND u.status = 'ACTIVE';
  IF identity_id IS NULL THEN
    RETURN jsonb_build_object('code', 'UNAUTHENTICATED');
  END IF;

  PERFORM set_config('app.workspace_user_id', identity_id::text, true);

  SELECT m.id, m.role, t.status INTO actor_id, actor_role, workspace_status
  FROM public.tenant_member m
  JOIN public.tenant t ON t.id = m.tenant_id
  WHERE m.user_id = identity_id
    AND m.tenant_id = workspace_id
    AND m.status = 'ACTIVE'
    AND t.status IN ('ACTIVE', 'SUSPENDED');
  IF actor_id IS NULL THEN
    RETURN jsonb_build_object('code', 'WORKSPACE_NOT_FOUND');
  END IF;
  IF workspace_status = 'SUSPENDED' THEN
    RETURN jsonb_build_object('code', 'WORKSPACE_SUSPENDED');
  END IF;

  PERFORM set_config('app.tenant_id', workspace_id::text, true);

  IF operation NOT IN ('list_chat', 'post_message', 'propose', 'decide') THEN
    RETURN jsonb_build_object('code', 'INVALID_AI');
  END IF;
  IF operation <> 'list_chat' AND (audit_request_id IS NULL OR audit_request_id = '') THEN
    RETURN jsonb_build_object('code', 'INVALID_AI');
  END IF;

  BEGIN
    IF operation <> 'list_chat' THEN
      PERFORM 1 FROM public.tenant WHERE id = workspace_id AND status = 'ACTIVE' FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'WORKSPACE_SUSPENDED';
      END IF;
    END IF;

    -- Re-read the role under the tenant lock so a revoked membership cannot act.
    SELECT m.role INTO actor_role FROM public.tenant_member m
    WHERE m.id = actor_id AND m.tenant_id = workspace_id AND m.status = 'ACTIVE';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'WORKSPACE_NOT_FOUND';
    END IF;
    IF operation <> 'list_chat' AND actor_role NOT IN ('OWNER', 'ADMIN', 'REVIEWER', 'OPERATOR') THEN
      RAISE EXCEPTION 'AI_WRITE_FORBIDDEN';
    END IF;
    -- Only owners, admins and reviewers may approve or reject a proposal.
    IF operation = 'decide' AND actor_role NOT IN ('OWNER', 'ADMIN', 'REVIEWER') THEN
      RAISE EXCEPTION 'AI_WRITE_FORBIDDEN';
    END IF;

    IF operation = 'list_chat' THEN
      SELECT coalesce(jsonb_agg(jsonb_build_object(
          'id', msg.id, 'inputTrust', msg.input_trust, 'body', msg.body, 'createdAt', msg.created_at,
          'proposals', (SELECT coalesce(jsonb_agg(jsonb_build_object(
              'id', p.id, 'kind', p.kind, 'status', p.status, 'payload', p.payload,
              'inputTrust', p.input_trust, 'proposerId', p.proposer_id,
              'decidedBy', p.decided_by, 'decidedAt', p.decided_at) ORDER BY p.created_at, p.id), '[]'::jsonb)
            FROM public.agent_proposal p WHERE p.message_id = msg.id AND p.tenant_id = workspace_id))
          ORDER BY msg.created_at DESC, msg.id), '[]'::jsonb)
        INTO messages_json
        FROM (SELECT * FROM public.agent_message am WHERE am.tenant_id = workspace_id
              ORDER BY am.created_at DESC, am.id LIMIT 50) msg;
      RETURN jsonb_build_object('data', jsonb_build_object('messages', messages_json));
    END IF;

    IF operation = 'post_message' THEN
      body_text := btrim(coalesce(payload->>'body', ''));
      IF length(body_text) < 1 OR length(body_text) > 2000 THEN
        RAISE EXCEPTION 'INVALID_AI';
      END IF;
      INSERT INTO public.agent_message (tenant_id, author_id, input_trust, body)
      VALUES (workspace_id, actor_id, 'TRUSTED_MEMBER', body_text)
      RETURNING id INTO new_id;
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'ai.chat_posted', 'agent_message', new_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('id', new_id));
    END IF;

    IF operation = 'propose' THEN
      IF coalesce(payload->>'messageId', '') !~ uuid_re
         OR coalesce(payload->>'kind', '') NOT IN ('CREATE_GOAL', 'ARCHIVE_GOAL')
         OR jsonb_typeof(payload->'payload') IS DISTINCT FROM 'object' THEN
        RAISE EXCEPTION 'INVALID_AI';
      END IF;
      SELECT am.input_trust INTO message_trust FROM public.agent_message am
        WHERE am.id = (payload->>'messageId')::uuid AND am.tenant_id = workspace_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'MESSAGE_NOT_FOUND';
      END IF;
      proposed_kind := payload->>'kind';
      IF proposed_kind = 'CREATE_GOAL' THEN
        IF length(btrim(coalesce(payload->'payload'->>'title', ''))) NOT BETWEEN 3 AND 200
           OR length(coalesce(payload->'payload'->>'objective', '')) > 2000 THEN
          RAISE EXCEPTION 'INVALID_AI';
        END IF;
      ELSE
        IF coalesce(payload->'payload'->>'goalId', '') !~ uuid_re THEN
          RAISE EXCEPTION 'INVALID_AI';
        END IF;
        IF NOT EXISTS (SELECT 1 FROM public.goal g
            WHERE g.id = (payload->'payload'->>'goalId')::uuid AND g.tenant_id = workspace_id AND g.status = 'ACTIVE') THEN
          RAISE EXCEPTION 'GOAL_NOT_FOUND';
        END IF;
      END IF;
      INSERT INTO public.agent_proposal (tenant_id, message_id, proposer_id, kind, input_trust, payload)
      VALUES (workspace_id, (payload->>'messageId')::uuid, actor_id, proposed_kind, message_trust, payload->'payload')
      RETURNING id INTO new_id;
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'ai.proposal_created', 'agent_proposal', new_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('id', new_id, 'status', 'PENDING_APPROVAL'));
    END IF;

    IF operation = 'decide' THEN
      IF coalesce(payload->>'proposalId', '') !~ uuid_re
         OR coalesce(payload->>'decision', '') NOT IN ('APPROVE', 'REJECT') THEN
        RAISE EXCEPTION 'INVALID_AI';
      END IF;
      target_id := (payload->>'proposalId')::uuid;
      decision := payload->>'decision';
      SELECT * INTO proposal_row FROM public.agent_proposal p
        WHERE p.id = target_id AND p.tenant_id = workspace_id FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'PROPOSAL_NOT_FOUND';
      END IF;
      IF proposal_row.status <> 'PENDING_APPROVAL' THEN
        RAISE EXCEPTION 'PROPOSAL_ALREADY_DECIDED';
      END IF;
      -- A proposer never approves their own proposal; the table also enforces this.
      IF proposal_row.proposer_id = actor_id THEN
        RAISE EXCEPTION 'SELF_APPROVAL_FORBIDDEN';
      END IF;
      UPDATE public.agent_proposal
        SET status = CASE WHEN decision = 'APPROVE' THEN 'APPROVED' ELSE 'REJECTED' END,
            decided_by = actor_id, decided_at = statement_timestamp()
        WHERE id = target_id AND tenant_id = workspace_id;
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id,
        CASE WHEN decision = 'APPROVE' THEN 'ai.proposal_approved' ELSE 'ai.proposal_rejected' END,
        'agent_proposal', target_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('id', target_id,
        'status', CASE WHEN decision = 'APPROVE' THEN 'APPROVED' ELSE 'REJECTED' END));
    END IF;

    RAISE EXCEPTION 'INVALID_AI';
  EXCEPTION
    WHEN raise_exception THEN
      RETURN jsonb_build_object('code', SQLERRM);
    WHEN unique_violation THEN
      RETURN jsonb_build_object('code', 'AI_CONFLICT');
    WHEN check_violation OR invalid_text_representation OR invalid_datetime_format
      OR datetime_field_overflow OR numeric_value_out_of_range OR foreign_key_violation THEN
      RETURN jsonb_build_object('code', 'INVALID_AI');
  END;

  RETURN jsonb_build_object('code', 'INVALID_AI');
END $$;

ALTER FUNCTION public.workspace_chat(text, uuid, text, jsonb, text) OWNER TO demandda_workspace_guard;
REVOKE EXECUTE ON FUNCTION public.workspace_chat(text, uuid, text, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workspace_chat(text, uuid, text, jsonb, text) TO demandda_identity;

COMMIT;
