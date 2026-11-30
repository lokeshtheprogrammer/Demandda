BEGIN;

-- Serialize active owner changes through the tenant row. A write also makes
-- concurrent owner changes conflict at repeatable-read isolation.
CREATE FUNCTION public.serialize_active_owner_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
    previous_owner boolean := false;
    next_owner boolean := false;
    workspace_id uuid;
BEGIN
    IF TG_OP <> 'INSERT' THEN
        previous_owner := OLD.role = 'OWNER' AND OLD.status = 'ACTIVE';
        workspace_id := OLD.tenant_id;
    END IF;

    IF TG_OP <> 'DELETE' THEN
        next_owner := NEW.role = 'OWNER' AND NEW.status = 'ACTIVE';
        workspace_id := NEW.tenant_id;
    END IF;

    IF TG_OP = 'UPDATE' AND (OLD.tenant_id <> NEW.tenant_id OR OLD.id <> NEW.id OR OLD.user_id <> NEW.user_id) THEN
        RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Membership identity is immutable';
    END IF;

    IF previous_owner <> next_owner THEN
        UPDATE public.tenant SET row_version = row_version + 1, updated_at = clock_timestamp()
        WHERE id = workspace_id;
    END IF;

    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    END IF;
    RETURN NEW;
END;
$$;

CREATE FUNCTION public.require_active_owner() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
    workspace_id uuid;
BEGIN
    IF TG_TABLE_NAME = 'tenant' THEN
        workspace_id := NEW.id;
    ELSIF TG_OP = 'DELETE' THEN
        workspace_id := OLD.tenant_id;
    ELSE
        workspace_id := NEW.tenant_id;
    END IF;

    IF EXISTS (
        SELECT 1 FROM public.tenant
        WHERE id = workspace_id AND status IN ('ACTIVE', 'SUSPENDED')
    ) AND NOT EXISTS (
        SELECT 1 FROM public.tenant_member
        WHERE tenant_id = workspace_id AND role = 'OWNER' AND status = 'ACTIVE'
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '23514',
            CONSTRAINT = 'tenant_requires_active_owner',
            MESSAGE = 'An active or suspended workspace requires an active owner';
    END IF;

    RETURN NULL;
END;
$$;

-- Fail the migration if any existing workspace violates the new invariant.
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM public.tenant AS workspace
        WHERE workspace.status IN ('ACTIVE', 'SUSPENDED')
          AND NOT EXISTS (
              SELECT 1 FROM public.tenant_member AS member
              WHERE member.tenant_id = workspace.id AND member.role = 'OWNER'
                AND member.status = 'ACTIVE'
          )
    ) THEN
        RAISE EXCEPTION 'Existing workspace has no active owner';
    END IF;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.serialize_active_owner_change() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.require_active_owner() FROM PUBLIC;

CREATE TRIGGER serialize_active_owner_change
BEFORE INSERT OR UPDATE OR DELETE ON public.tenant_member
FOR EACH ROW EXECUTE FUNCTION public.serialize_active_owner_change();

CREATE CONSTRAINT TRIGGER tenant_requires_active_owner
AFTER INSERT OR UPDATE OF status ON public.tenant
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION public.require_active_owner();

CREATE CONSTRAINT TRIGGER membership_requires_active_owner
AFTER INSERT OR UPDATE OR DELETE ON public.tenant_member
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION public.require_active_owner();

COMMIT;
