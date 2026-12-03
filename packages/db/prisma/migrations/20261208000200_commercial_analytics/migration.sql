BEGIN;

-- S6 commercial analytics. A read-only guarded function returns one row per
-- dispatched outreach draft: its cost in micro-units, currency, lead source (NULL
-- when the lead is unattributed or the source is OTHER) and whether the outbox
-- outcome has been reconciled as SENT. Drafts that were never dispatched incur no
-- cost and are excluded. Aggregation and CSV formatting happen in the domain
-- module, so the function returns raw rows and nothing personal.

GRANT SELECT ON public.dispatch_authorization, public.outbox_event TO demandda_workspace_guard;

CREATE FUNCTION public.workspace_analytics(
  session_digest text,
  workspace_id uuid
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' SET app.workspace_user_id = '' SET app.tenant_id = '' AS $$
DECLARE
  v_identity uuid;
  v_member uuid;
  v_tenant_status public.tenant_status;
  v_entries jsonb;
  v_count integer;
BEGIN
  SELECT s.user_id INTO v_identity
  FROM public.identity_session s
  JOIN public.user_account u ON u.id = s.user_id
  WHERE s.token_hash = session_digest
    AND s.expires_at > statement_timestamp()
    AND u.status = 'ACTIVE';
  IF v_identity IS NULL THEN
    RETURN jsonb_build_object('code', 'UNAUTHENTICATED');
  END IF;

  PERFORM set_config('app.workspace_user_id', v_identity::text, true);

  SELECT m.id, t.status INTO v_member, v_tenant_status
  FROM public.tenant_member m
  JOIN public.tenant t ON t.id = m.tenant_id
  WHERE m.user_id = v_identity
    AND m.tenant_id = workspace_id
    AND m.status = 'ACTIVE'
    AND t.status IN ('ACTIVE', 'SUSPENDED');
  IF v_member IS NULL THEN
    RETURN jsonb_build_object('code', 'WORKSPACE_NOT_FOUND');
  END IF;

  PERFORM set_config('app.tenant_id', workspace_id::text, true);

  SELECT count(*) INTO v_count
  FROM public.engagement_draft d
  JOIN public.dispatch_authorization a ON a.tenant_id = d.tenant_id AND a.draft_id = d.id
  WHERE d.tenant_id = workspace_id;

  SELECT coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) INTO v_entries FROM (
    SELECT d.cost_micro::text AS "amountMicro",
           d.currency::text AS currency,
           CASE WHEN l.source_kind IS NULL OR l.source_kind = 'OTHER' THEN NULL ELSE l.source_kind END AS source,
           (o.status = 'SENT') AS reconciled
    FROM public.engagement_draft d
    JOIN public.dispatch_authorization a ON a.tenant_id = d.tenant_id AND a.draft_id = d.id
    JOIN public.outbox_event o ON o.tenant_id = a.tenant_id AND o.dispatch_authorization_id = a.id
    LEFT JOIN public.lead l ON l.tenant_id = d.tenant_id AND l.id = d.lead_id
    WHERE d.tenant_id = workspace_id
    ORDER BY d.created_at, d.id
    LIMIT 5000
  ) x;

  RETURN jsonb_build_object('data', jsonb_build_object(
    'entries', v_entries,
    'truncated', v_count > 5000,
    'generatedAt', statement_timestamp()
  ));
END;
$$;

REVOKE EXECUTE ON FUNCTION public.workspace_analytics(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workspace_analytics(text, uuid) TO demandda_identity;
ALTER FUNCTION public.workspace_analytics(text, uuid) OWNER TO demandda_workspace_guard;

COMMIT;
