# Database schema

The first migration establishes global identity/account and tenant records, tenant-owned memberships and audit events. Audit actor membership uses a composite foreign key. Runtime grants and forced RLS restrict the membership and audit tables.

The second migration prevents audit updates, deletes and truncation. The third requires an active owner for active or suspended tenants, defers validation to allow an atomic owner transfer, and serializes changes to active ownership through the tenant row. The SQL security suite exercises the isolation and constraint behavior on PostgreSQL 16.

Tenant creation APIs, verified identity resolution, ownership transfer APIs, pooled authorization and the remaining §6 tables are pending.

The OIDC migration adds login attempts, hashed identity sessions and fixed rate windows. The workspace access migration adds narrowly scoped functions for authorized reads and atomic creation. Its guard role has no login and works with forced membership and audit RLS. Runtime identity credentials have execute access to the workspace functions and no direct workspace table access.

The business profile migration creates `twin_entity` and `business_profile`, with a tenant-aware composite foreign key that also binds the entity kind to PROFILE. Both tables use forced RLS. The team management migration adds scoped member-management policies without granting the API role direct table access. Both functions serialize writes on the workspace row, recheck authority after locking, and use optimistic version checks.

The offering migration adds `business_offering` with forced RLS, workspace-local SKU uniqueness, an OFFERING-kind composite foreign key, `numeric(24,6)` order quantities and signed bigint monetary micro-units constrained to nonnegative prices. Both price bounds are present together or both are unknown.

Capacity declarations create `operational_capacity` windows and tenant-aware `offering_capacity_link` records. A manually declared window uses the offering unit and one resource unit per offering unit. Quantities are exact decimals. Tenant row locking serializes overlap checks and offering changes. A database trigger preserves the offering unit after a capacity link exists.

A capacity correction withdraws the previous record by timestamp and keeps the numeric quantity and links unchanged for audit. A replacement for the same boundaries gets the next revision under the workspace lock. Overlap checks use active declarations. The withdrawal operation rejects reserved and independently verified records.
