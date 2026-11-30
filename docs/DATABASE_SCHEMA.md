# Database schema

The first migration establishes global identity/account and tenant records, tenant-owned memberships and audit events. Audit actor membership uses a composite foreign key. Runtime grants and forced RLS restrict the membership and audit tables.

The second migration prevents audit updates, deletes and truncation. The third requires an active owner for active or suspended tenants, defers validation to allow an atomic owner transfer, and serializes changes to active ownership through the tenant row. The SQL security suite exercises the isolation and constraint behavior on PostgreSQL 16.

Tenant creation APIs, verified identity resolution, ownership transfer APIs, pooled authorization and the remaining §6 tables are pending.
