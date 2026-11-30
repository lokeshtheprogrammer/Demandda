BEGIN;

CREATE FUNCTION public.reject_audit_event_mutation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Audit events are append-only';
END;
$$;

REVOKE EXECUTE ON FUNCTION public.reject_audit_event_mutation() FROM PUBLIC;

CREATE TRIGGER audit_event_append_only
BEFORE UPDATE OR DELETE OR TRUNCATE ON public.audit_event
FOR EACH STATEMENT EXECUTE FUNCTION public.reject_audit_event_mutation();

COMMIT;
