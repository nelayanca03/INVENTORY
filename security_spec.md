# StokLintas Security Specification (Phase 0: Payload-First Security TDD)

## 1. Data Invariants

1. **Identity & Verification**: Every read/write requires a verified Google Firebase Auth token (`request.auth != null && request.auth.token.email_verified == true`). Unverified email spoofing is blocked at the primitive layer.
2. **Active Organization Membership**: Revoking a user (`active: false`) synchronously revokes all access to `locations`, `items`, `stock_levels`, `transfers`, `mutations`, `opname_sessions`, `opname_logs`, `item_photos`, `settings`, and `processed_ops`.
3. **Zero Self-Privilege Escalation**: Non-bootstrapped users creating `/users/{uid}` are strictly restricted to `role: 'branch_staff'`, `branchId: ''`, `allowedLocationIds: []`, and `active: true`. Non-admin updates to `/users/{uid}` may ONLY change `displayName` and `updatedAt`.
4. **PII Isolation**: User email addresses are stored exclusively in `/users/{userId}/private/info` and readable only by `isOwner(userId)` or `isCentralAdmin()`.
5. **Admin-Only Secrets & Configuration**: `/settings/main` and `/settings_security/master_delete` can only be created/updated by `isCentralAdmin()`. `branch_staff` cannot read `/settings_security/master_delete`.
6. **Multi-Branch Stock Boundary + Atomic Transfer Credit**: A non-admin user can only modify `/stock_levels/{stockId}` for locations inside their `allowedLocationIds` (or `branchId`), EXCEPT when crediting the destination location atomically in the exact same batch as a valid `/transfers/{transferId}` dispatched from their own authorized `fromLocationId` (`existsAfter` + `getAfter`).
7. **Schema & Volumetric Bounds**: Every collection validates strict `hasAll` + `hasOnly` keys, string `.size()` limits, bounded arrays (`allowedLocationIds.size() <= 50`, `sections.size() <= 50`, `entries.size() <= 500`), numeric ranges, and `isValidId()` path hardening.
8. **Temporal Integrity & Immutability**: `createdAt == request.time` on create; `updatedAt == request.time` on update; `createdAt`, `createdBy`, `orgId`, and primary relational keys (`itemDocId`, `locationId`) are immutable after creation.

## 2. The "Dirty Dozen" Adversarial Payloads (Must All Return `PERMISSION_DENIED`)

1. **Privilege Escalation on Signup**: Regular user creates `/users/{ownUid}` with `role: 'central_admin'` or non-empty `allowedLocationIds: ['loc-1']`.
2. **Self-Role Upgrade on Update**: Branch staff updates `/users/{ownUid}` changing `role` to `'branch_admin'` or appending `'loc-2'` to `allowedLocationIds`.
3. **Bootstrapped Admin Email Spoof**: User with `email: 'nelayanca03@gmail.com'` and `email_verified: false` attempts to read `/users` or write `/locations/loc-9`.
4. **PII Cross-User Scrape**: Branch staff attempts `get` on `/users/{otherUid}/private/info` or `list` on `/users`.
5. **Shadow / Ghost Field Injection**: Admin or staff writes `/items/STO1901` with extra undeclared key `isVerified: true`.
6. **Unauthorized Cross-Branch Stock Tampering**: Staff assigned only to `loc-1` updates `/stock_levels/STO1901__loc-2` with `lastTransferId: ''`.
7. **Fake Transfer Credit Bypass**: Staff assigned to `loc-1` updates `/stock_levels/STO1901__loc-2` with a nonexistent `lastTransferId: 'trf-fake'`.
8. **Orphaned Stock Ledger Creation**: Admin creates `/stock_levels/MISSING__loc-1` referencing a non-existent `/items/MISSING` document.
9. **Timestamp Backdating**: Staff creates `/mutations/mut-1` with client-forged `createdAt` instead of server `request.time`.
10. **Immutable Audit Log Tampering**: Central Admin or staff attempts to `update` an existing `/mutations/{mutationId}` or `/transfers/{transferId}` record.
11. **Branch Staff Secret Access**: Branch staff attempts `get` on `/settings_security/master_delete` or `delete` on `/items/STO1901`.
12. **Resource Exhaustion / ID Poisoning**: User attempts to create `/locations/{200-char-invalid-id}` or write an `entries` array exceeding 500 elements in `/opname_sessions/{sessionId}`.
