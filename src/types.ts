export type UserRole = 'central_admin' | 'branch_admin' | 'branch_staff';

export type MutationType =
  | 'stock_in'
  | 'bt_retur'
  | 'costing_pecah'
  | 'costing_rusak'
  | 'costing_pemakaian'
  | 'costing_lainnya'
  | 'opname'
  | 'transfer_out'
  | 'transfer_in'
  | 'import';

export type ViewTab =
  | 'inventory'
  | 'opname'
  | 'master'
  | 'transfers'
  | 'mutations'
  | 'import_export'
  | 'branches';

export interface UserProfile {
  id: string; // Firebase Auth UID
  email?: string; // Loaded from Firebase Auth or isolated /users/{uid}/private/info
  displayName: string;
  role: UserRole;
  branchId: string; // Legacy primary location ID (first of allowedLocationIds or '')
  allowedLocationIds?: string[]; // 0, 1, or multiple location IDs for non-central-admin
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface LocationDoc {
  id: string;
  code: string;
  name: string;
  city: string;
  address: string;
  sections?: string[]; // Bagian / area within this location (e.g. Dapur, Bar, Gudang)
  active: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface InventoryItem {
  kodeStok: string; // Canonical primary key (Product Code)
  name: string;
  category: string;
  subCategory: string;
  unit: string;
  unitPrice: number;
  minStock: number;
  description: string;
  photoUrl: string;
  active: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface StockLedger {
  id: string; // `${kodeStok}__${locationId}`
  kodeStok: string;
  locationId: string;
  awal: number;
  barangMasuk: number;
  btRetur: number;
  costingPecah: number;
  costingRusak: number;
  costingPemakaian: number;
  costingTransfer: number;
  costingLainnya: number;
  fisik: number;
  updatedBy: string;
  updatedAt: string;
}

export interface StockTransfer {
  id: string;
  transferCode: string;
  kodeStok: string;
  itemName: string;
  fromLocationId: string;
  toLocationId: string;
  qty: number;
  notes: string;
  createdBy: string;
  createdByName: string;
  createdAt: string;
  syncedFromOffline?: boolean;
  offlineRecordedAt?: string;
  syncDelaySeconds?: number;
  pendingSync?: boolean;
}

export interface StockMutation {
  id: string;
  kodeStok: string;
  itemName: string;
  locationId: string;
  type: MutationType;
  qtyBefore: number;
  delta: number;
  qtyAfter: number;
  referenceCode: string;
  transferId: string;
  notes: string;
  actorId: string;
  actorName: string;
  createdAt: string;
  syncedFromOffline?: boolean;
  offlineRecordedAt?: string;
  syncDelaySeconds?: number;
  pendingSync?: boolean;
}

export interface OpnameEntry {
  kodeStok: string;
  fisikAwal: number;
  fisikSesudah: number;
  notes: string;
}

export interface OpnameSession {
  id: string; // `${locationId}__${checkDate}`
  locationId: string;
  checkDate: string; // YYYY-MM-DD
  entries: OpnameEntry[];
  notes: string;
  updatedBy: string;
  updatedByName: string;
  updatedAt: string;
}

export type OpnameLogAction = 'add' | 'subtract' | 'save_opname';

export interface OpnameLogEntry {
  id: string;
  locationId: string;
  locationCode: string;
  locationName: string;
  checkDate: string;
  kodeStok: string;
  itemName: string;
  action: OpnameLogAction;
  delta: number;
  totalBefore: number;
  totalAfter: number;
  spot: string;
  notes: string;
  actorId: string;
  actorName: string;
  createdAt: string;
  syncedFromOffline?: boolean;
  offlineRecordedAt?: string;
  syncDelaySeconds?: number;
  pendingSync?: boolean;
}

export interface OpnameLiveEntry {
  id: string;
  locationId: string;
  checkDate: string; // YYYY-MM-DD
  kodeStok: string;
  itemName: string;
  section: string; // Bagian / lantai (e.g. Lantai 1, Gudang, or '')
  delta: number; // positive (+), negative (-), or 0 (explicit zero check)
  notes: string;
  actorId: string;
  actorName: string;
  createdAt: string;
  pendingSync?: boolean;
}

export interface AppSnapshot {
  seeded: boolean;
  periodLabel: string;
  allowInsufficientStockTransfer?: boolean;
  hasCustomMasterDeletePassword?: boolean;
  cloudinaryCloudName?: string;
  cloudinaryUploadPreset?: string;
  cloudinaryFolder?: string;
  currentUser?: UserProfile;
  locations: LocationDoc[];
  items: InventoryItem[];
  stockLevels: StockLedger[];
  opnameSessions: OpnameSession[];
  opnameLogs?: OpnameLogEntry[];
  opnameLiveEntries?: OpnameLiveEntry[];
  transfers: StockTransfer[];
  mutations: StockMutation[];
  users: UserProfile[];
}

export interface ParsedImportRow {
  rowNumber: number;
  no: number;
  productName: string;
  productCode: string;
  category: string;
  subCategory: string;
  unit: string;
  opnameQty: number;
  unitPrice?: number;
  error?: string;
}

export const SCHEMA_LIMITS = {
  kodeStokPattern: /^[A-Z0-9\-_.]+$/,
  locationCodePattern: /^[A-Z0-9-]+$/,
  userIdPattern: /^[a-z0-9._-]+$/,
  displayNameMax: 100,
  locationCodeMax: 32,
  locationNameMax: 100,
  cityMax: 80,
  addressMax: 250,
  kodeStokMax: 40,
  itemNameMax: 140,
  categoryMax: 60,
  unitMax: 24,
  descriptionMax: 400,
  photoUrlMax: 500,
  notesMax: 300,
  referenceCodeMax: 64,
  maxQty: 10_000_000,
} as const;

export function sanitizeKodeStok(raw: string): string {
  return raw
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '-')
    .replace(/[^A-Z0-9\-_.]/g, '')
    .slice(0, SCHEMA_LIMITS.kodeStokMax);
}

export function sanitizeLocationCode(raw: string): string {
  return raw
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '-')
    .replace(/[^A-Z0-9-]/g, '')
    .slice(0, SCHEMA_LIMITS.locationCodeMax);
}

export function sanitizeLocationSections(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of raw) {
    const clean = String(item ?? '')
      .trim()
      .replace(/\s+/g, ' ')
      .slice(0, 60);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(clean);
    if (result.length >= 50) break;
  }
  return result;
}

export function getUserAllowedLocationIds(
  user: Pick<UserProfile, 'role' | 'branchId' | 'allowedLocationIds'>
): string[] {
  if (user.role === 'central_admin') return [];
  if (Array.isArray(user.allowedLocationIds)) {
    return user.allowedLocationIds.filter((id) => typeof id === 'string' && id.trim().length > 0);
  }
  return user.branchId ? [user.branchId] : [];
}

export function canUserAccessLocation(
  user: Pick<UserProfile, 'role' | 'branchId' | 'allowedLocationIds'>,
  locationId: string
): boolean {
  if (user.role === 'central_admin') return true;
  if (!locationId) return false;
  return getUserAllowedLocationIds(user).includes(locationId);
}

export function computeSaldoAkhir(ledger?: StockLedger | null): number {
  if (!ledger) return 0;
  const costingTotal =
    ledger.costingPecah +
    ledger.costingRusak +
    ledger.costingPemakaian +
    ledger.costingTransfer +
    ledger.costingLainnya;
  return Math.max(0, ledger.awal + ledger.barangMasuk - ledger.btRetur - costingTotal);
}

export function formatLedgerQty(val: number): string {
  if (!val) return '-';
  if (val < 0) return `(${Math.abs(val).toLocaleString('id-ID')})`;
  return val.toLocaleString('id-ID');
}

export function formatLedgerValue(val: number): string {
  if (!val) return '-';
  if (val < 0) return `(${Math.abs(val).toLocaleString('id-ID')})`;
  return val.toLocaleString('id-ID');
}

export const ROLE_LABELS: Record<UserRole, string> = {
  central_admin: 'Admin Pusat',
  branch_admin: 'Admin Cabang',
  branch_staff: 'Staf Cabang',
};

export const MUTATION_TYPE_LABELS: Record<MutationType, string> = {
  stock_in: 'Barang Masuk',
  bt_retur: 'BT Retur',
  costing_pecah: 'Costing · Pecah',
  costing_rusak: 'Costing · Rusak',
  costing_pemakaian: 'Costing · Pemakaian',
  costing_lainnya: 'Costing · Lainnya',
  opname: 'Stock Opname (Fisik)',
  transfer_out: 'Transfer Keluar',
  transfer_in: 'Transfer Masuk',
  import: 'Import Massal',
};

export function formatSyncDelay(seconds?: number): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) {
    return 'Input Offline';
  }
  const totalSec = Math.round(seconds);
  if (totalSec < 60) {
    return `Telat ${Math.max(1, totalSec)} dtk`;
  }
  const totalMin = Math.floor(totalSec / 60);
  if (totalMin < 60) {
    return `Telat ${totalMin} mnt`;
  }
  const hours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  if (hours < 24) {
    return remMin > 0 ? `Telat ${hours} jam ${remMin} mnt` : `Telat ${hours} jam`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `Telat ${days} hari ${remHours} jam` : `Telat ${days} hari`;
}
