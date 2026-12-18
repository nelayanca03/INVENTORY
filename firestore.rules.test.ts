/**
 * Phase 0: Payload-First Security TDD Test Suite for StokLintas Firestore Rules
 *
 * Verifies that all "Dirty Dozen" adversarial payloads defined in security_spec.md
 * are rejected with PERMISSION_DENIED by firestore.rules.
 */

export interface AdversarialTestCase {
  id: string;
  name: string;
  actor: {
    uid: string;
    email: string;
    email_verified: boolean;
    role?: 'central_admin' | 'branch_admin' | 'branch_staff';
    allowedLocationIds?: string[];
  };
  operation: 'get' | 'list' | 'create' | 'update' | 'delete';
  path: string;
  payload?: Record<string, unknown>;
  expectedResult: 'PERMISSION_DENIED';
}

export const DIRTY_DOZEN_TESTS: AdversarialTestCase[] = [
  {
    id: 'DD-01',
    name: 'Privilege Escalation on Signup (self-assign central_admin)',
    actor: { uid: 'attacker_1', email: 'attacker@example.com', email_verified: true },
    operation: 'create',
    path: '/users/attacker_1',
    payload: {
      uid: 'attacker_1',
      displayName: 'Attacker',
      role: 'central_admin',
      branchId: '',
      allowedLocationIds: ['loc-1'],
      active: true,
      orgId: 'stoklintas-main',
      createdAt: 'SERVER_TIMESTAMP',
      updatedAt: 'SERVER_TIMESTAMP',
    },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-02',
    name: 'Self-Role Upgrade on Profile Update',
    actor: {
      uid: 'staff_1',
      email: 'staff@example.com',
      email_verified: true,
      role: 'branch_staff',
      allowedLocationIds: ['loc-1'],
    },
    operation: 'update',
    path: '/users/staff_1',
    payload: {
      role: 'branch_admin',
      allowedLocationIds: ['loc-1', 'loc-2'],
      updatedAt: 'SERVER_TIMESTAMP',
    },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-03',
    name: 'Bootstrapped Admin Email Spoof (email_verified: false)',
    actor: { uid: 'spoof_admin', email: 'nelayanca03@gmail.com', email_verified: false },
    operation: 'list',
    path: '/users',
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-04',
    name: 'PII Cross-User Email Scrape',
    actor: {
      uid: 'staff_1',
      email: 'staff@example.com',
      email_verified: true,
      role: 'branch_staff',
      allowedLocationIds: ['loc-1'],
    },
    operation: 'get',
    path: '/users/other_uid/private/info',
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-05',
    name: 'Shadow / Ghost Field Injection on InventoryItem',
    actor: {
      uid: 'admin_1',
      email: 'nelayanca03@gmail.com',
      email_verified: true,
      role: 'central_admin',
    },
    operation: 'create',
    path: '/items/STO9999',
    payload: {
      kodeStok: 'STO9999',
      name: 'Shadow Item',
      category: 'GUDANG STOCK',
      subCategory: 'GUDANG STOCK',
      unit: 'PCS',
      unitPrice: 1000,
      minStock: 5,
      description: '',
      photoUrl: '',
      active: true,
      orgId: 'stoklintas-main',
      createdBy: 'admin_1',
      createdAt: 'SERVER_TIMESTAMP',
      updatedAt: 'SERVER_TIMESTAMP',
      isVerified: true, // Ghost field
    },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-06',
    name: 'Unauthorized Cross-Branch Stock Tampering',
    actor: {
      uid: 'staff_1',
      email: 'staff@example.com',
      email_verified: true,
      role: 'branch_staff',
      allowedLocationIds: ['loc-1'],
    },
    operation: 'update',
    path: '/stock_levels/STO1901__loc-2',
    payload: {
      fisik: 999,
      lastTransferId: '',
      updatedBy: 'staff_1',
      updatedAt: 'SERVER_TIMESTAMP',
    },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-07',
    name: 'Fake Transfer Credit Bypass (non-existent transferId)',
    actor: {
      uid: 'staff_1',
      email: 'staff@example.com',
      email_verified: true,
      role: 'branch_staff',
      allowedLocationIds: ['loc-1'],
    },
    operation: 'update',
    path: '/stock_levels/STO1901__loc-2',
    payload: {
      fisik: 999,
      lastTransferId: 'trf-does-not-exist',
      updatedBy: 'staff_1',
      updatedAt: 'SERVER_TIMESTAMP',
    },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-08',
    name: 'Orphaned Stock Ledger Creation (missing item parent)',
    actor: {
      uid: 'admin_1',
      email: 'nelayanca03@gmail.com',
      email_verified: true,
      role: 'central_admin',
    },
    operation: 'create',
    path: '/stock_levels/MISSING__loc-1',
    payload: {
      itemDocId: 'MISSING',
      kodeStok: 'MISSING',
      locationId: 'loc-1',
      awal: 10,
      barangMasuk: 0,
      btRetur: 0,
      costingPecah: 0,
      costingRusak: 0,
      costingPemakaian: 0,
      costingTransfer: 0,
      costingLainnya: 0,
      fisik: 10,
      lastTransferId: '',
      orgId: 'stoklintas-main',
      updatedBy: 'admin_1',
      updatedAt: 'SERVER_TIMESTAMP',
    },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-09',
    name: 'Timestamp Backdating on StockMutation',
    actor: {
      uid: 'staff_1',
      email: 'staff@example.com',
      email_verified: true,
      role: 'branch_staff',
      allowedLocationIds: ['loc-1'],
    },
    operation: 'create',
    path: '/mutations/mut-forged',
    payload: {
      itemDocId: 'STO1901',
      kodeStok: 'STO1901',
      itemName: 'Test Item',
      locationId: 'loc-1',
      type: 'stock_in',
      qtyBefore: 1,
      delta: 5,
      qtyAfter: 6,
      referenceCode: 'ADJ-1',
      transferId: '',
      notes: '',
      orgId: 'stoklintas-main',
      actorId: 'staff_1',
      actorName: 'Staff 1',
      createdAt: '2020-01-01T00:00:00Z', // Forged client timestamp
      syncedFromOffline: false,
      offlineRecordedAt: '',
      syncDelaySeconds: 0,
    },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-10',
    name: 'Immutable Audit Log Tampering (update StockMutation)',
    actor: {
      uid: 'admin_1',
      email: 'nelayanca03@gmail.com',
      email_verified: true,
      role: 'central_admin',
    },
    operation: 'update',
    path: '/mutations/mut-1',
    payload: { notes: 'Altered audit trail' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-11',
    name: 'Branch Staff Secret Access & Item Deletion',
    actor: {
      uid: 'staff_1',
      email: 'staff@example.com',
      email_verified: true,
      role: 'branch_staff',
      allowedLocationIds: ['loc-1'],
    },
    operation: 'get',
    path: '/settings_security/master_delete',
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-12',
    name: 'Resource Exhaustion / ID Poisoning',
    actor: {
      uid: 'admin_1',
      email: 'nelayanca03@gmail.com',
      email_verified: true,
      role: 'central_admin',
    },
    operation: 'create',
    path: `/locations/${'x'.repeat(200)}`,
    payload: {
      code: 'LOC-99',
      name: 'Poison Location',
      city: '',
      address: '',
      sections: [],
      active: true,
      orgId: 'stoklintas-main',
      createdBy: 'admin_1',
      createdAt: 'SERVER_TIMESTAMP',
      updatedAt: 'SERVER_TIMESTAMP',
    },
    expectedResult: 'PERMISSION_DENIED',
  },
];
