#!/usr/bin/env bash
# Disposable backup and restore drill for CI. It dumps the migrated and seeded test
# database in custom format, restores the dump into a new database, compares row
# counts for the tenant-scoped tables, confirms forced row-level security and the
# guarded data-request function survived the restore, then drops the restored copy.
# Each observed value is printed so the CI log records the exact result.
#
# Requires MIGRATION_DATABASE_URL to point at a disposable database whose role is
# allowed to create databases. Do not point it at a production database.
set -euo pipefail

SRC_URL="${MIGRATION_DATABASE_URL:?MIGRATION_DATABASE_URL must be set}"
DRILL_DB="demandda_restore_drill"
ADMIN_URL="${SRC_URL%/*}/postgres"
DRILL_URL="${SRC_URL%/*}/${DRILL_DB}"
WORK_DIR="$(mktemp -d)"
DUMP="${WORK_DIR}/demandda.dump"
trap 'rm -rf "${WORK_DIR}"' EXIT

# Tools come from the same PostgreSQL major version as the server, so the dump does
# not carry settings that the server cannot read. The image is the CI service image.
PG_IMAGE="${PG_IMAGE:-pgvector/pgvector:0.8.1-pg16}"
pgtool() { docker run --rm --network host -v "${WORK_DIR}:${WORK_DIR}" "${PG_IMAGE}" "$@"; }

echo "tool_pg_dump=$(pgtool pg_dump --version)"
pgtool pg_dump --format=custom --no-owner --no-privileges --file "${DUMP}" "${SRC_URL}"
echo "dump_bytes=$(wc -c < "${DUMP}" | tr -d ' ')"

pgtool psql "${ADMIN_URL}" -v ON_ERROR_STOP=1 -q \
  -c "DROP DATABASE IF EXISTS ${DRILL_DB}" \
  -c "CREATE DATABASE ${DRILL_DB}"
pgtool pg_restore --no-owner --no-privileges --exit-on-error -d "${DRILL_URL}" "${DUMP}"

for table in tenant tenant_member audit_event lead consent_record engagement_draft data_request; do
  source_count="$(pgtool psql "${SRC_URL}" -At -c "SELECT count(*) FROM public.${table}")"
  restored_count="$(pgtool psql "${DRILL_URL}" -At -c "SELECT count(*) FROM public.${table}")"
  echo "rows_${table}: source=${source_count} restored=${restored_count}"
  if [ "${source_count}" != "${restored_count}" ]; then
    echo "drill_result=FAIL mismatch=${table}"
    exit 1
  fi
done

forced_rls="$(pgtool psql "${DRILL_URL}" -At -c "SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid = 'public.data_request'::regclass")"
echo "forced_rls_data_request=${forced_rls}"
if [ "${forced_rls}" != "t" ]; then
  echo "drill_result=FAIL forced_rls"
  exit 1
fi

guarded_functions="$(pgtool psql "${DRILL_URL}" -At -c "SELECT count(*) FROM pg_proc WHERE proname = 'workspace_data_requests'")"
echo "guarded_function_workspace_data_requests=${guarded_functions}"
if [ "${guarded_functions}" != "1" ]; then
  echo "drill_result=FAIL guarded_function"
  exit 1
fi

pgtool psql "${ADMIN_URL}" -v ON_ERROR_STOP=1 -q -c "DROP DATABASE ${DRILL_DB}"
echo "drill_result=PASS"
