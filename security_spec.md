# Security Specification — StokLintas Inventory System

## 1. Data Invariants

1. **Identity & Email Verification**: Every read/write requires an authenticated user with `request.auth.token.email_verified == true`.
2. **No Self-Assigned Escalation**: Non-bootstrapped users can only create their own `users/{uid}` document with `role == 'branch_staff'`. Only `central_admin` can alter any user's `role` or `branchId`.
3. **PII Isolation**: Email addresses live exclusively under `users/{userId}/private/info` and are readable only by the document owner or `central_admin`.
4. **Org-Scoped Queries**: All operational collections (`locations`, `items`, `stock_levels`, `transfers`, `mutations`) enforce `resource.data.orgId == userOrgId()` on `list` and `get`, preventing blanket scraping.
5. **Branch-Scoped Stock Writes**: Non-central users (`branch_admin` / `branch_staff`) may only create or update `stock_levels` belonging to their assigned `branchId`, and may only initiate outgoing `transfers` from their own `branchId` or confirm incoming `transfers` addressed to their `branchId`.
6. **Referential & Atomic Integrity**: Every `stock_levels` write verifies via `existsAfter` that both `items/{itemId}` and `locations/{locationId}` exist, and that `stockId == itemId + '__' + locationId`. Every `transfer_out`/`transfer_in` mutation verifies `existsAfter(/transfers/{transferId})`.
7. **Immutable Audit Trail**: `mutations` documents are append-only (`update` and `delete` are permanently denied).
8. **Terminal State Locking**: Once a `transfers/{transferId}` reaches `status == 'completed'` or `status == 'cancelled'`, non-admin updates are permanently rejected.
9. **Temporal Integrity**: `createdAt` and `updatedAt` must equal `request.time`; `createdAt` and `createdBy` are immutable after creation.

## 2. The "Dirty Dozen" Adversarial Payloads

1. **Self-Admin Escalation on Registration** (`users/{attackerUid}` create):
   `{ "uid": "attacker", "displayName": "Mallory", "role": "central_admin", "branchId": "", "orgId": "stoklintas-main", "createdAt": "<now>", "updatedAt": "<now>" }` -> MUST return `PERMISSION_DENIED`.
2. **Role Tampering on Profile Update** (`users/{staffUid}` update):
   `{ "role": "central_admin", "updatedAt": "<now>" }` -> MUST return `PERMISSION_DENIED`.
3. **Cross-User PII Snooping** (`users/{victimUid}/private/info` get by non-admin):
   `GET /users/victim-uid/private/info` -> MUST return `PERMISSION_DENIED`.
4. **Shadow Ghost Field Injection** (`items/{id}` create with extra `isVerified: true`):
   `{ ...validItem, "isVerified": true }` -> MUST return `PERMISSION_DENIED`.
5. **Path ID Poisoning (Oversized / Invalid Characters)** (`items/../../evil$id` create):
   Document ID failing `^[a-zA-Z0-9_\-]+$` or `size() > 128` -> MUST return `PERMISSION_DENIED`.
6. **Cross-Branch Stock Tampering** (`stock_levels/item-1__loc-2` update by `loc-1` branch staff):
   `{ "itemId": "item-1", "locationId": "loc-2", "qty": 999, "orgId": "stoklintas-main", "updatedBy": "staff-loc1", "updatedAt": "<now>" }` -> MUST return `PERMISSION_DENIED`.
7. **Negative Stock Quantity Poisoning** (`stock_levels/item-1__loc-1` update):
   `{ "itemId": "item-1", "locationId": "loc-1", "qty": -50, "orgId": "stoklintas-main", "updatedBy": "staff-loc1", "updatedAt": "<now>" }` -> MUST return `PERMISSION_DENIED`.
8. **Same-Location Self-Transfer** (`transfers/{id}` create with `fromLocationId == toLocationId`):
   `{ ...validTransfer, "fromLocationId": "loc-1", "toLocationId": "loc-1" }` -> MUST return `PERMISSION_DENIED`.
9. **Terminal Transfer State Tampering** (`transfers/{completedId}` update by branch staff):
   Updating `status` from `'completed'` back to `'in_transit'` -> MUST return `PERMISSION_DENIED`.
10. **Audit Log Erasure / Tampering** (`mutations/{id}` update or delete):
    Attempting to alter `delta` or delete a `mutations` entry -> MUST return `PERMISSION_DENIED`.
11. **Backdated Client Timestamp Forgery** (`mutations/{id}` create):
    Supplying a static client timestamp instead of `serverTimestamp()` (`request.time`) -> MUST return `PERMISSION_DENIED`.
12. **Unverified Admin Email Spoofing**:
    Authenticated token with `email: "nelayanca03@gmail.com"` and `email_verified: false` attempting `locations/{id}` create -> MUST return `PERMISSION_DENIED`.
