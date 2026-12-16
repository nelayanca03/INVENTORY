/**
 * Phase 0 Security Rules Test Specification (Dirty Dozen Adversarial Matrix)
 *
 * Run against the Firebase Firestore Emulator using @firebase/rules-unit-testing:
 *   npx firebase emulators:exec "npx tsx firestore.rules.test.ts"
 */

export interface DirtyDozenCase {
  id: number;
  name: string;
  operation: 'get' | 'list' | 'create' | 'update' | 'delete';
  path: string;
  actor: {
    uid: string;
    email: string;
    email_verified: boolean;
    role?: 'central_admin' | 'branch_admin' | 'branch_staff';
    branchId?: string;
  };
  payload?: Record<string, unknown>;
  expectedResult: 'PERMISSION_DENIED';
}

export const DIRTY_DOZEN_PAYLOADS: DirtyDozenCase[] = [
  {
    id: 1,
    name: 'Self-Admin Escalation on Registration',
    operation: 'create',
    path: 'users/attacker-1',
    actor: { uid: 'attacker-1', email: 'attacker@example.com', email_verified: true },
    payload: {
      uid: 'attacker-1',
      displayName: 'Mallory',
      role: 'central_admin',
      branchId: '',
      orgId: 'stoklintas-main',
      createdAt: 'SERVER_TIMESTAMP',
      updatedAt: 'SERVER_TIMESTAMP',
    },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 2,
    name: 'Role Tampering on Profile Update',
    operation: 'update',
    path: 'users/staff-loc1',
    actor: { uid: 'staff-loc1', email: 'staff1@example.com', email_verified: true, role: 'branch_staff', branchId: 'loc-1' },
    payload: { role: 'central_admin', updatedAt: 'SERVER_TIMESTAMP' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 3,
    name: 'Cross-User PII Snooping',
    operation: 'get',
    path: 'users/victim-uid/private/info',
    actor: { uid: 'staff-loc1', email: 'staff1@example.com', email_verified: true, role: 'branch_staff', branchId: 'loc-1' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 4,
    name: 'Shadow Ghost Field Injection on Item Create',
    operation: 'create',
    path: 'items/item-ghost',
    actor: { uid: 'admin-1', email: 'nelayanca03@gmail.com', email_verified: true, role: 'central_admin' },
    payload: {
      sku: 'SKU-999',
      name: 'Ghost Drill',
      category: 'Alat',
      unit: 'Unit',
      minStock: 5,
      description: 'Test',
      photoUrl: '',
      active: true,
      orgId: 'stoklintas-main',
      createdBy: 'admin-1',
      createdAt: 'SERVER_TIMESTAMP',
      updatedAt: 'SERVER_TIMESTAMP',
      isVerified: true,
    },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 5,
    name: 'Path ID Poisoning with Illegal Characters',
    operation: 'create',
    path: 'items/evil$id!bad',
    actor: { uid: 'admin-1', email: 'nelayanca03@gmail.com', email_verified: true, role: 'central_admin' },
    payload: {
      sku: 'SKU-100',
      name: 'Poison',
      category: 'Alat',
      unit: 'Unit',
      minStock: 1,
      description: '',
      photoUrl: '',
      active: true,
      orgId: 'stoklintas-main',
      createdBy: 'admin-1',
      createdAt: 'SERVER_TIMESTAMP',
      updatedAt: 'SERVER_TIMESTAMP',
    },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 6,
    name: 'Cross-Branch Stock Level Tampering',
    operation: 'update',
    path: 'stock_levels/item-1__loc-2',
    actor: { uid: 'staff-loc1', email: 'staff1@example.com', email_verified: true, role: 'branch_staff', branchId: 'loc-1' },
    payload: {
      itemId: 'item-1',
      locationId: 'loc-2',
      qty: 500,
      orgId: 'stoklintas-main',
      updatedBy: 'staff-loc1',
      updatedAt: 'SERVER_TIMESTAMP',
    },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 7,
    name: 'Negative Stock Quantity Poisoning',
    operation: 'update',
    path: 'stock_levels/item-1__loc-1',
    actor: { uid: 'staff-loc1', email: 'staff1@example.com', email_verified: true, role: 'branch_staff', branchId: 'loc-1' },
    payload: {
      itemId: 'item-1',
      locationId: 'loc-1',
      qty: -10,
      orgId: 'stoklintas-main',
      updatedBy: 'staff-loc1',
      updatedAt: 'SERVER_TIMESTAMP',
    },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 8,
    name: 'Same-Location Self-Transfer Creation',
    operation: 'create',
    path: 'transfers/trf-self-1',
    actor: { uid: 'staff-loc1', email: 'staff1@example.com', email_verified: true, role: 'branch_staff', branchId: 'loc-1' },
    payload: {
      transferCode: 'TRF-2026-001',
      itemId: 'item-1',
      itemSku: 'DRL-001',
      itemName: 'Bor Listrik',
      fromLocationId: 'loc-1',
      toLocationId: 'loc-1',
      qty: 5,
      status: 'in_transit',
      notes: '',
      orgId: 'stoklintas-main',
      createdBy: 'staff-loc1',
      createdByName: 'Staf 1',
      receivedBy: '',
      receivedByName: '',
      createdAt: 'SERVER_TIMESTAMP',
      updatedAt: 'SERVER_TIMESTAMP',
    },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 9,
    name: 'Terminal Transfer State Tampering by Non-Admin',
    operation: 'update',
    path: 'transfers/trf-completed-1',
    actor: { uid: 'staff-loc2', email: 'staff2@example.com', email_verified: true, role: 'branch_staff', branchId: 'loc-2' },
    payload: { status: 'in_transit', updatedAt: 'SERVER_TIMESTAMP' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 10,
    name: 'Audit Log Mutation Delete Attempt',
    operation: 'delete',
    path: 'mutations/mut-1',
    actor: { uid: 'admin-1', email: 'nelayanca03@gmail.com', email_verified: true, role: 'central_admin' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 11,
    name: 'Backdated Client Timestamp Forgery',
    operation: 'create',
    path: 'mutations/mut-backdated',
    actor: { uid: 'staff-loc1', email: 'staff1@example.com', email_verified: true, role: 'branch_staff', branchId: 'loc-1' },
    payload: {
      itemId: 'item-1',
      itemSku: 'DRL-001',
      itemName: 'Bor Listrik',
      locationId: 'loc-1',
      type: 'stock_in',
      qtyBefore: 10,
      delta: 5,
      qtyAfter: 15,
      referenceCode: 'IN-001',
      transferId: '',
      notes: '',
      orgId: 'stoklintas-main',
      actorId: 'staff-loc1',
      actorName: 'Staf 1',
      createdAt: new Date('2020-01-01T00:00:00Z'),
    },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 12,
    name: 'Unverified Bootstrapped Admin Email Spoofing',
    operation: 'create',
    path: 'locations/loc-spoof',
    actor: { uid: 'spoof-1', email: 'nelayanca03@gmail.com', email_verified: false },
    payload: {
      code: 'LOC-99',
      name: 'Spoof Branch',
      city: 'Jakarta',
      address: 'Jl. Spoof',
      active: true,
      orgId: 'stoklintas-main',
      createdBy: 'spoof-1',
      createdAt: 'SERVER_TIMESTAMP',
      updatedAt: 'SERVER_TIMESTAMP',
    },
    expectedResult: 'PERMISSION_DENIED',
  },
];
