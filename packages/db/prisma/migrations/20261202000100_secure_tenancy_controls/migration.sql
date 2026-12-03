BEGIN;

CREATE TYPE public.invitation_status AS ENUM ('PENDING', 'ACCEPTED', 'REVOKED', 'EXPIRED');
ALTER TABLE public.user_account ADD COLUMN email_lookup_hmac char(64);
GRANT INSERT (email_lookup_hmac) ON public.user_account TO demandda_identity;
GRANT UPDATE (email_lookup_hmac, updated_at) ON public.user_account TO demandda_identity;
GRANT SELECT (email_lookup_hmac) ON public.user_account TO demandda_workspace_guard;
ALTER TABLE public.identity_session ADD COLUMN issued_at timestamptz NOT NULL DEFAULT statement_timestamp();

CREATE TABLE public.tenant_invitation (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  email_hash char(64) NOT NULL,
  token_hash char(64) NOT NULL UNIQUE,
  role public.member_role NOT NULL CHECK (role <> 'OWNER'),
  status public.invitation_status NOT NULL DEFAULT 'PENDING',
  issued_by_member_id uuid NOT NULL,
  accepted_by_user_id uuid REFERENCES public.user_account(id) ON DELETE RESTRICT,
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, issued_by_member_id) REFERENCES public.tenant_member(tenant_id, id) ON DELETE RESTRICT,
  CHECK (expires_at > created_at),
  CHECK ((status = 'ACCEPTED') = (accepted_at IS NOT NULL AND accepted_by_user_id IS NOT NULL)),
  CHECK ((status = 'REVOKED') = (revoked_at IS NOT NULL))
);
CREATE INDEX tenant_invitation_tenant_id_email_hash_status_idx ON public.tenant_invitation (tenant_id, email_hash, status);

CREATE TABLE public.tenant_settings (
  tenant_id uuid PRIMARY KEY REFERENCES public.tenant(id) ON DELETE RESTRICT,
  onboarding_step integer NOT NULL DEFAULT 0 CHECK (onboarding_step BETWEEN 0 AND 5),
  onboarding_completed_at timestamptz,
  retention_days integer CHECK (retention_days IS NULL OR retention_days BETWEEN 1 AND 3650),
  notifications_json jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(notifications_json) = 'object'),
  dispatch_paused boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  row_version bigint NOT NULL DEFAULT 1 CHECK (row_version > 0)
);

ALTER TABLE public.tenant_invitation ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenant_invitation FORCE ROW LEVEL SECURITY;
ALTER TABLE public.tenant_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenant_settings FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.tenant_invitation, public.tenant_settings FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE (status, accepted_by_user_id, accepted_at, revoked_at) ON public.tenant_invitation TO demandda_workspace_guard;
GRANT SELECT, INSERT, UPDATE (onboarding_step, onboarding_completed_at, retention_days, notifications_json, dispatch_paused, updated_at, row_version) ON public.tenant_settings TO demandda_workspace_guard;
GRANT UPDATE (joined_at) ON public.tenant_member TO demandda_workspace_guard;

CREATE POLICY tenant_invitation_guard ON public.tenant_invitation TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid OR token_hash = nullif(current_setting('app.invitation_token_hash', true), ''))
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY tenant_settings_guard ON public.tenant_settings TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY tenant_member_guard_ownership ON public.tenant_member FOR UPDATE TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid AND nullif(current_setting('app.ownership_transfer', true), '') = '1')
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid AND nullif(current_setting('app.ownership_transfer', true), '') = '1');
CREATE POLICY tenant_member_guard_invitation_accept ON public.tenant_member FOR INSERT TO demandda_workspace_guard
  WITH CHECK (
    user_id = nullif(current_setting('app.workspace_user_id', true), '')::uuid
    AND tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    AND role <> 'OWNER' AND status = 'ACTIVE'
    AND EXISTS (SELECT 1 FROM public.tenant_invitation i WHERE i.token_hash = nullif(current_setting('app.invitation_token_hash', true), '') AND i.tenant_id = tenant_member.tenant_id AND i.status = 'PENDING' AND i.expires_at > statement_timestamp())
  );
CREATE POLICY audit_event_tenancy_guard ON public.audit_event FOR INSERT TO demandda_workspace_guard
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid AND actor_type = 'MEMBER' AND ((action IN ('invitation.issued', 'invitation.accepted', 'invitation.revoked') AND object_type = 'tenant_invitation') OR (action = 'ownership.transferred' AND object_type = 'tenant_member')));

CREATE FUNCTION public.workspace_tenant_settings(session_digest text, workspace_id uuid, change jsonb DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET app.workspace_user_id = '' SET app.tenant_id = '' AS $$
DECLARE identity_id uuid; actor_id uuid; actor_role public.member_role; workspace_status public.tenant_status;
BEGIN
  SELECT s.user_id INTO identity_id FROM public.identity_session s JOIN public.user_account u ON u.id=s.user_id
    WHERE s.token_hash=session_digest AND s.expires_at > statement_timestamp() AND u.status='ACTIVE';
  IF identity_id IS NULL THEN RETURN jsonb_build_object('code','UNAUTHENTICATED'); END IF;
  PERFORM set_config('app.workspace_user_id',identity_id::text,true);
  SELECT m.id,m.role,t.status INTO actor_id,actor_role,workspace_status FROM public.tenant_member m JOIN public.tenant t ON t.id=m.tenant_id
    WHERE m.user_id=identity_id AND m.tenant_id=workspace_id AND m.status='ACTIVE' AND t.status IN ('ACTIVE','SUSPENDED');
  IF actor_id IS NULL THEN RETURN jsonb_build_object('code','WORKSPACE_NOT_FOUND'); END IF;
  IF workspace_status='SUSPENDED' THEN RETURN jsonb_build_object('code','WORKSPACE_SUSPENDED'); END IF;
  PERFORM set_config('app.tenant_id',workspace_id::text,true);
  IF change IS NOT NULL THEN
    IF actor_role NOT IN ('OWNER','ADMIN') OR jsonb_typeof(change) <> 'object' THEN RETURN jsonb_build_object('code','SETTINGS_FORBIDDEN'); END IF;
    INSERT INTO public.tenant_settings(tenant_id,onboarding_step,onboarding_completed_at,retention_days,notifications_json,dispatch_paused,updated_at,row_version)
    VALUES (workspace_id,coalesce((change->>'onboardingStep')::int,0),CASE WHEN (change->>'onboardingStep')::int=5 THEN statement_timestamp() END,
      nullif(change->>'retentionDays','')::int,coalesce(change->'notifications','{}'::jsonb),coalesce((change->>'dispatchPaused')::boolean,false),statement_timestamp(),1)
    ON CONFLICT (tenant_id) DO UPDATE SET onboarding_step=coalesce((change->>'onboardingStep')::int,tenant_settings.onboarding_step), retention_days=coalesce(nullif(change->>'retentionDays','')::int,tenant_settings.retention_days), notifications_json=coalesce(change->'notifications',tenant_settings.notifications_json), dispatch_paused=coalesce((change->>'dispatchPaused')::boolean,tenant_settings.dispatch_paused), updated_at=statement_timestamp(),row_version=tenant_settings.row_version+1;
  END IF;
  RETURN jsonb_build_object('data',coalesce((SELECT jsonb_build_object('onboardingStep',onboarding_step,'retentionDays',retention_days,'notifications',notifications_json,'dispatchPaused',dispatch_paused,'version',row_version::text) FROM public.tenant_settings WHERE tenant_id=workspace_id),'{"onboardingStep":0,"retentionDays":null,"notifications":{},"dispatchPaused":false,"version":"0"}'::jsonb));
END $$;
ALTER FUNCTION public.workspace_tenant_settings(text,uuid,jsonb) OWNER TO demandda_workspace_guard;
REVOKE EXECUTE ON FUNCTION public.workspace_tenant_settings(text,uuid,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workspace_tenant_settings(text,uuid,jsonb) TO demandda_identity;

CREATE FUNCTION public.workspace_tenant_invitations(session_digest text, workspace_id uuid, operation text, change jsonb DEFAULT NULL, audit_request_id text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET app.workspace_user_id='' SET app.tenant_id='' SET app.invitation_token_hash='' AS $$
DECLARE identity_id uuid; actor_id uuid; actor_role public.member_role; invitation_id uuid; invitation public.tenant_invitation%ROWTYPE; user_email_hmac text;
BEGIN
 SELECT s.user_id INTO identity_id FROM public.identity_session s JOIN public.user_account u ON u.id=s.user_id WHERE s.token_hash=session_digest AND s.expires_at>statement_timestamp() AND u.status='ACTIVE';
 IF identity_id IS NULL THEN RETURN jsonb_build_object('code','UNAUTHENTICATED'); END IF;
 PERFORM set_config('app.workspace_user_id',identity_id::text,true);
 IF operation='accept' THEN
   SELECT email_lookup_hmac INTO user_email_hmac FROM public.user_account WHERE id=identity_id AND email_lookup_hmac IS NOT NULL;
   PERFORM set_config('app.invitation_token_hash',change->>'tokenHash',true);
   SELECT * INTO invitation FROM public.tenant_invitation WHERE token_hash=change->>'tokenHash' FOR UPDATE;
   IF NOT FOUND OR user_email_hmac IS NULL OR invitation.email_hash<>user_email_hmac OR invitation.status<>'PENDING' OR invitation.expires_at<=statement_timestamp() THEN RETURN jsonb_build_object('code','INVITATION_INVALID'); END IF;
   PERFORM set_config('app.tenant_id',invitation.tenant_id::text,true);
   INSERT INTO public.tenant_member(tenant_id,user_id,role,status,joined_at) VALUES(invitation.tenant_id,identity_id,invitation.role,'ACTIVE',statement_timestamp()) ON CONFLICT(tenant_id,user_id) DO UPDATE SET role=EXCLUDED.role,status='ACTIVE',joined_at=EXCLUDED.joined_at,updated_at=statement_timestamp();
   SET CONSTRAINTS public.membership_requires_active_owner IMMEDIATE; SET CONSTRAINTS public.membership_requires_active_owner DEFERRED;
   UPDATE public.tenant_invitation SET status='ACCEPTED',accepted_by_user_id=identity_id,accepted_at=statement_timestamp() WHERE id=invitation.id;
   INSERT INTO public.audit_event(tenant_id,actor_type,actor_id,action,object_type,object_id,request_id) SELECT invitation.tenant_id,'MEMBER',m.id,'invitation.accepted','tenant_invitation',invitation.id,audit_request_id FROM public.tenant_member m WHERE m.tenant_id=invitation.tenant_id AND m.user_id=identity_id;
   RETURN jsonb_build_object('data',jsonb_build_object('id',invitation.id));
 END IF;
 SELECT m.id,m.role INTO actor_id,actor_role FROM public.tenant_member m JOIN public.tenant t ON t.id=m.tenant_id WHERE m.user_id=identity_id AND m.tenant_id=workspace_id AND m.status='ACTIVE' AND t.status='ACTIVE';
 IF actor_id IS NULL THEN RETURN jsonb_build_object('code','WORKSPACE_NOT_FOUND'); END IF; PERFORM set_config('app.tenant_id',workspace_id::text,true);
 IF operation='list' THEN RETURN jsonb_build_object('data',coalesce((SELECT jsonb_agg(jsonb_build_object('id',id,'role',role,'status',status,'expiresAt',expires_at) ORDER BY created_at) FROM public.tenant_invitation WHERE tenant_id=workspace_id),'[]'::jsonb)); END IF;
 IF actor_role NOT IN ('OWNER','ADMIN') THEN RETURN jsonb_build_object('code','INVITATION_FORBIDDEN'); END IF;
 IF operation='issue' THEN
   INSERT INTO public.tenant_invitation(tenant_id,email_hash,token_hash,role,issued_by_member_id,expires_at)
   VALUES(workspace_id,change->>'emailLookupHmac',change->>'tokenHash',(change->>'role')::public.member_role,actor_id,(change->>'expiresAt')::timestamptz) RETURNING id INTO invitation_id;
   INSERT INTO public.audit_event(tenant_id,actor_type,actor_id,action,object_type,object_id,request_id) VALUES(workspace_id,'MEMBER',actor_id,'invitation.issued','tenant_invitation',invitation_id,audit_request_id);
   RETURN jsonb_build_object('data',jsonb_build_object('id',invitation_id));
 ELSIF operation='revoke' THEN UPDATE public.tenant_invitation SET status='REVOKED',revoked_at=statement_timestamp() WHERE id=(change->>'id')::uuid AND tenant_id=workspace_id AND status='PENDING' RETURNING id INTO invitation_id; ELSE RETURN jsonb_build_object('code','INVITATION_INVALID'); END IF;
 IF invitation_id IS NULL THEN RETURN jsonb_build_object('code','INVITATION_INVALID'); END IF;
 INSERT INTO public.audit_event(tenant_id,actor_type,actor_id,action,object_type,object_id,request_id) VALUES(workspace_id,'MEMBER',actor_id,'invitation.revoked','tenant_invitation',invitation_id,audit_request_id); RETURN jsonb_build_object('data',jsonb_build_object('id',invitation_id));
END $$;
ALTER FUNCTION public.workspace_tenant_invitations(text,uuid,text,jsonb,text) OWNER TO demandda_workspace_guard;
REVOKE EXECUTE ON FUNCTION public.workspace_tenant_invitations(text,uuid,text,jsonb,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workspace_tenant_invitations(text,uuid,text,jsonb,text) TO demandda_identity;

CREATE FUNCTION public.workspace_transfer_ownership(session_digest text, workspace_id uuid, target_member_id uuid, audit_request_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog SET app.workspace_user_id='' SET app.tenant_id='' SET app.ownership_transfer='' AS $$
DECLARE identity_id uuid; actor_id uuid; target_role public.member_role;
BEGIN
 SELECT s.user_id INTO identity_id FROM public.identity_session s WHERE s.token_hash=session_digest AND s.expires_at>statement_timestamp() AND s.issued_at>statement_timestamp()-interval '15 minutes';
 IF identity_id IS NULL THEN RETURN jsonb_build_object('code','RECENT_AUTH_REQUIRED'); END IF;
 PERFORM set_config('app.workspace_user_id',identity_id::text,true);
 SELECT m.id INTO actor_id FROM public.tenant_member m WHERE m.tenant_id=workspace_id AND m.user_id=identity_id AND m.role='OWNER' AND m.status='ACTIVE';
 IF actor_id IS NULL THEN RETURN jsonb_build_object('code','OWNERSHIP_FORBIDDEN'); END IF; PERFORM set_config('app.tenant_id',workspace_id::text,true); PERFORM 1 FROM public.tenant WHERE id=workspace_id AND status='ACTIVE' FOR UPDATE;
 SELECT role INTO target_role FROM public.tenant_member WHERE id=target_member_id AND tenant_id=workspace_id AND status='ACTIVE' FOR UPDATE;
 IF NOT FOUND OR target_role='OWNER' THEN RETURN jsonb_build_object('code','TARGET_MEMBER_INVALID'); END IF;
 PERFORM set_config('app.ownership_transfer','1',true);
 UPDATE public.tenant_member SET role=CASE WHEN id=actor_id THEN 'ADMIN'::public.member_role WHEN id=target_member_id THEN 'OWNER'::public.member_role ELSE role END,updated_at=statement_timestamp(),row_version=row_version+1 WHERE tenant_id=workspace_id AND id IN(actor_id,target_member_id);
 SET CONSTRAINTS public.membership_requires_active_owner IMMEDIATE; SET CONSTRAINTS public.membership_requires_active_owner DEFERRED;
 INSERT INTO public.audit_event(tenant_id,actor_type,actor_id,action,object_type,object_id,request_id) VALUES(workspace_id,'MEMBER',actor_id,'ownership.transferred','tenant_member',target_member_id,audit_request_id);
 RETURN jsonb_build_object('data',jsonb_build_object('id',target_member_id));
END $$;
ALTER FUNCTION public.workspace_transfer_ownership(text,uuid,uuid,text) OWNER TO demandda_workspace_guard;
REVOKE EXECUTE ON FUNCTION public.workspace_transfer_ownership(text,uuid,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workspace_transfer_ownership(text,uuid,uuid,text) TO demandda_identity;

COMMIT;
