import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import type { Request, Response, NextFunction } from 'express';

// =============================================================================
// Types (Erasable TS only for Node native & tsx compatibility)
// =============================================================================

type UserRole = 'central_admin' | 'branch_admin' | 'branch_staff';

type MutationType =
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

interface StoredUser {
  id: string; // normalized login username/ID
  displayName: string;
  role: UserRole;
  branchId: string;
  allowedLocationIds?: string[];
  active: boolean;
  passwordSalt: string;
  passwordHash: string;
  createdAt: string;
  updatedAt: string;
}

interface PublicUser {
  id: string;
  displayName: string;
  role: UserRole;
  branchId: string;
  allowedLocationIds: string[];
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

interface LocationRecord {
  id: string;
  code: string;
  name: string;
  city: string;
  address: string;
  sections?: string[];
  active: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

interface InventoryItemRecord {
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

interface StockLedgerRecord {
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

interface TransferRecord {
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
}

interface MutationRecord {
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
}

interface OpnameEntryRecord {
  kodeStok: string;
  fisikAwal: number;
  fisikSesudah: number;
  notes: string;
}

interface OpnameSessionRecord {
  id: string; // `${locationId}__${checkDate}`
  locationId: string;
  checkDate: string; // YYYY-MM-DD
  entries: OpnameEntryRecord[];
  notes: string;
  updatedBy: string;
  updatedByName: string;
  updatedAt: string;
}

type OpnameLogAction = 'add' | 'subtract' | 'save_opname';

interface OpnameLogRecord {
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
}

interface StoreData {
  seeded: boolean;
  periodLabel: string;
  allowInsufficientStockTransfer: boolean;
  masterDeletePasswordSalt?: string;
  masterDeletePasswordHash?: string;
  processedOfflineOpIds?: string[];
  users: StoredUser[];
  locations: LocationRecord[];
  items: InventoryItemRecord[];
  stockLevels: StockLedgerRecord[];
  opnameSessions: OpnameSessionRecord[];
  opnameLogs: OpnameLogRecord[];
  transfers: TransferRecord[];
  mutations: MutationRecord[];
}

interface AuthenticatedRequest extends Request {
  user?: PublicUser;
}

// =============================================================================
// Constants & Security Helpers
// =============================================================================

function resolvePort(): number {
  if (process.env.PORT) {
    const parsed = Number(process.env.PORT);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  const portFlagIdx = process.argv.indexOf('--port');
  if (portFlagIdx !== -1 && process.argv[portFlagIdx + 1]) {
    const parsed = Number(process.argv[portFlagIdx + 1]);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 3000;
}

function resolveDataDir(): string {
  const preferred = path.resolve(process.cwd(), 'data');
  try {
    fs.mkdirSync(preferred, { recursive: true });
    fs.accessSync(preferred, fs.constants.W_OK);
    return preferred;
  } catch {
    const fallback = path.join(os.tmpdir(), 'stoklintas-data');
    fs.mkdirSync(fallback, { recursive: true });
    return fallback;
  }
}

const PORT = resolvePort();
const DATA_DIR = resolveDataDir();
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const DATA_FILE = path.join(DATA_DIR, 'inventory-store.json');
const SESSION_SECRET =
  process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const SESSION_TTL_MS = 1000 * 60 * 60 * 12; // 12 hours

const VALID_ROLES: UserRole[] = ['central_admin', 'branch_admin', 'branch_staff'];

function sanitizeKodeStok(raw: unknown): string {
  return String(raw ?? '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '-')
    .replace(/[^A-Z0-9\-_.]/g, '')
    .slice(0, 40);
}

function sanitizeUserId(raw: unknown): string {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '')
    .slice(0, 40);
}

function sanitizeLocationCode(raw: unknown): string {
  return String(raw ?? '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '-')
    .replace(/[^A-Z0-9-]/g, '')
    .slice(0, 32);
}

function sanitizeLocationSections(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of raw) {
    const clean = String(entry ?? '')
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

function resolveAllowedLocationIds(u: {
  role: UserRole;
  branchId?: string;
  allowedLocationIds?: string[];
}): string[] {
  if (u.role === 'central_admin') return [];
  if (Array.isArray(u.allowedLocationIds)) {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const id of u.allowedLocationIds) {
      const clean = String(id ?? '').trim().slice(0, 64);
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      out.push(clean);
    }
    return out;
  }
  const legacy = String(u.branchId ?? '').trim().slice(0, 64);
  return legacy ? [legacy] : [];
}

function sanitizePhotoUrl(raw: unknown): string {
  const val = String(raw ?? '').trim().slice(0, 500);
  if (!val) return '';
  if (
    val.startsWith('/api/photos/') ||
    val.startsWith('/catalog-photos/') ||
    val.startsWith('local://') ||
    val.startsWith('/src/assets/') ||
    val.startsWith('/assets/') ||
    val.startsWith('https://') ||
    val.startsWith('http://')
  ) {
    return val;
  }
  return '';
}

const BUILTIN_CATALOG_PHOTO_CODES: ReadonlySet<string> = (() => {
  const codes = new Set<string>();
  const dirs = [
    path.resolve(process.cwd(), 'public', 'catalog-photos'),
    path.resolve(process.cwd(), 'dist', 'catalog-photos'),
  ];
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    try {
      for (const file of fs.readdirSync(dir)) {
        if (file.toLowerCase().endsWith('.jpg')) {
          codes.add(file.slice(0, -4).toUpperCase());
        }
      }
    } catch {
      // ignore read errors
    }
  }
  return codes;
})();

function withCatalogPhoto<T extends { kodeStok: string; photoUrl: string }>(item: T): T {
  if (item.photoUrl && item.photoUrl.trim() !== '') {
    return item;
  }
  const code = item.kodeStok.trim().toUpperCase();
  if (!code || !BUILTIN_CATALOG_PHOTO_CODES.has(code)) {
    return item;
  }
  return { ...item, photoUrl: `/catalog-photos/${code}.jpg` };
}

function validateImageMagicBytes(buf: Buffer, mime: string): boolean {
  if (buf.length < 12) return false;
  if (mime === 'image/jpeg') {
    return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (mime === 'image/png') {
    return (
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
    );
  }
  if (mime === 'image/webp') {
    return (
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  return false;
}

function clampNonNegativeInt(raw: unknown, max = 10_000_000): number {
  const n = Math.round(Number(raw ?? 0));
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(max, n);
}

/**
 * Strict integer parser for stock quantities: rejects empty strings, booleans,
 * decimals, negative numbers, NaN/Infinity, and values above max.
 */
function parseStrictNonNegativeInt(raw: unknown, max = 10_000_000): number | null {
  if (raw === null || raw === undefined || typeof raw === 'boolean') return null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || !/^\d+$/.test(trimmed)) return null;
    const n = Number(trimmed);
    if (!Number.isSafeInteger(n) || n < 0 || n > max) return null;
    return n;
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || !Number.isInteger(raw) || raw < 0 || raw > max) return null;
    return raw;
  }
  return null;
}

function extractClientRequestId(rawBody: unknown): string | undefined {
  if (!rawBody || typeof rawBody !== 'object') return undefined;
  const body = rawBody as { _clientRequestId?: unknown; _offlineMeta?: { opId?: unknown } };
  const raw = body._clientRequestId ?? body._offlineMeta?.opId;
  if (typeof raw !== 'string') return undefined;
  const clean = raw
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 64);
  return clean || undefined;
}

function makeId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
}

function hashPassword(password: string, existingSalt?: string): { salt: string; hash: string } {
  const salt = existingSalt || crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, hash: derived };
}

function verifyPassword(password: string, salt: string, expectedHash: string): boolean {
  const actual = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHash, 'hex');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

function toPublicUser(u: StoredUser): PublicUser {
  const allowedLocationIds = resolveAllowedLocationIds(u);
  return {
    id: u.id,
    displayName: u.displayName,
    role: u.role,
    branchId: allowedLocationIds[0] || '',
    allowedLocationIds,
    active: u.active,
    createdAt: u.createdAt,
    updatedAt: u.updatedAt,
  };
}

function signSessionToken(userId: string): string {
  const payload = Buffer.from(
    JSON.stringify({ sub: userId, exp: Date.now() + SESSION_TTL_MS })
  ).toString('base64url');
  const sig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(payload)
    .digest('base64url');
  return `${payload}.${sig}`;
}

function verifySessionToken(token: string): string | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(payload)
    .digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      sub?: string;
      exp?: number;
    };
    if (!parsed.sub || !parsed.exp || parsed.exp < Date.now()) {
      return null;
    }
    return parsed.sub;
  } catch {
    return null;
  }
}

function computeSaldoAkhir(ledger: StockLedgerRecord): number {
  const costingTotal =
    ledger.costingPecah +
    ledger.costingRusak +
    ledger.costingPemakaian +
    ledger.costingTransfer +
    ledger.costingLainnya;
  return Math.max(0, ledger.awal + ledger.barangMasuk - ledger.btRetur - costingTotal);
}

interface OfflineSyncFields {
  opId?: string;
  syncedFromOffline?: boolean;
  offlineRecordedAt?: string;
  syncDelaySeconds?: number;
}

function extractOfflineSyncMeta(rawBody: unknown, nowIso: string): OfflineSyncFields {
  if (!rawBody || typeof rawBody !== 'object') return {};
  const meta = (rawBody as { _offlineMeta?: unknown })._offlineMeta;
  if (!meta || typeof meta !== 'object') return {};
  const rawRecorded = String((meta as { offlineRecordedAt?: unknown }).offlineRecordedAt ?? '').trim();
  const rawOpId = String((meta as { opId?: unknown }).opId ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 48);
  const recordedMs = Date.parse(rawRecorded);
  if (!Number.isFinite(recordedMs)) return {};
  const nowMs = Date.parse(nowIso);
  const maxAgeMs = 90 * 24 * 60 * 60 * 1000;
  const clampedMs = Math.max(nowMs - maxAgeMs, Math.min(nowMs, recordedMs));
  const syncDelaySeconds = Math.max(0, Math.round((nowMs - clampedMs) / 1000));
  return {
    opId: rawOpId || undefined,
    syncedFromOffline: true,
    offlineRecordedAt: new Date(clampedMs).toISOString(),
    syncDelaySeconds,
  };
}

function toOfflineAuditProps(meta: OfflineSyncFields): {
  syncedFromOffline?: boolean;
  offlineRecordedAt?: string;
  syncDelaySeconds?: number;
} {
  if (!meta.syncedFromOffline) return {};
  return {
    syncedFromOffline: true,
    offlineRecordedAt: meta.offlineRecordedAt,
    syncDelaySeconds: meta.syncDelaySeconds,
  };
}

// =============================================================================
// Persistent Store & SSE Broadcast
// =============================================================================

function createDefaultStore(): StoreData {
  const now = new Date().toISOString();
  return {
    seeded: false,
    periodLabel: "19 NOV - 11 DES '26",
    allowInsufficientStockTransfer: false,
    users: [],
    locations: [
      {
        id: 'loc-1',
        code: 'LOC-01',
        name: 'Lokasi 1 — Gudang Pusat',
        city: 'Medan',
        address: 'Gudang Utama Cemara',
        active: true,
        createdBy: 'system',
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'loc-2',
        code: 'LOC-02',
        name: 'Lokasi 2 — Cabang Outlet',
        city: 'Medan',
        address: 'Cabang Operasional 2',
        active: true,
        createdBy: 'system',
        createdAt: now,
        updatedAt: now,
      },
    ],
    items: [],
    stockLevels: [],
    opnameSessions: [],
    opnameLogs: [],
    transfers: [],
    mutations: [],
  };
}

function deduplicateMasterItems(items: InventoryItemRecord[]): InventoryItemRecord[] {
  const byCode = new Map<string, InventoryItemRecord>();
  for (const raw of items) {
    const kodeStok = sanitizeKodeStok(raw?.kodeStok);
    if (!kodeStok) continue;
    const normalized: InventoryItemRecord = { ...raw, kodeStok };
    const existing = byCode.get(kodeStok);
    if (!existing) {
      byCode.set(kodeStok, normalized);
      continue;
    }
    // Automatically remove duplicate Kode Stok: keep 1 canonical entry, preserving photo & latest details
    const existingTs = Date.parse(existing.updatedAt || existing.createdAt || '') || 0;
    const incomingTs = Date.parse(normalized.updatedAt || normalized.createdAt || '') || 0;
    const newer = incomingTs >= existingTs ? normalized : existing;
    const older = incomingTs >= existingTs ? existing : normalized;
    byCode.set(kodeStok, {
      ...newer,
      kodeStok,
      name: newer.name || older.name,
      category: newer.category || older.category || 'GUDANG STOCK',
      subCategory: newer.subCategory || older.subCategory || newer.category || 'GUDANG STOCK',
      unit: newer.unit || older.unit || 'PCS',
      unitPrice: newer.unitPrice > 0 ? newer.unitPrice : older.unitPrice,
      photoUrl: newer.photoUrl || older.photoUrl || '',
      description: newer.description || older.description || '',
      createdAt: older.createdAt || newer.createdAt,
      createdBy: older.createdBy || newer.createdBy,
    });
  }
  return Array.from(byCode.values());
}

function deduplicateStockLevels(levels: StockLedgerRecord[]): StockLedgerRecord[] {
  const byKey = new Map<string, StockLedgerRecord>();
  for (const raw of levels) {
    const kodeStok = sanitizeKodeStok(raw?.kodeStok);
    const locationId = String(raw?.locationId ?? '').trim();
    if (!kodeStok || !locationId) continue;
    const key = `${kodeStok}__${locationId}`;
    const normalized: StockLedgerRecord = {
      ...raw,
      id: key,
      kodeStok,
      locationId,
      awal: clampNonNegativeInt(raw?.awal),
      barangMasuk: clampNonNegativeInt(raw?.barangMasuk),
      btRetur: clampNonNegativeInt(raw?.btRetur),
      costingPecah: clampNonNegativeInt(raw?.costingPecah),
      costingRusak: clampNonNegativeInt(raw?.costingRusak),
      costingPemakaian: clampNonNegativeInt(raw?.costingPemakaian),
      costingTransfer: clampNonNegativeInt(raw?.costingTransfer),
      costingLainnya: clampNonNegativeInt(raw?.costingLainnya),
      fisik: clampNonNegativeInt(raw?.fisik),
    };
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, normalized);
      continue;
    }
    const existingTs = Date.parse(existing.updatedAt || '') || 0;
    const incomingTs = Date.parse(normalized.updatedAt || '') || 0;
    if (incomingTs >= existingTs) {
      byKey.set(key, normalized);
    }
  }
  return Array.from(byKey.values());
}

function loadStore(): StoreData {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const raw = fs.readFileSync(DATA_FILE, 'utf8');
      const parsed = JSON.parse(raw) as Partial<StoreData>;
      const fallback = createDefaultStore();
      const rawItems = Array.isArray(parsed.items) ? parsed.items : [];
      const rawLevels = Array.isArray(parsed.stockLevels) ? parsed.stockLevels : [];
      return {
        seeded: Boolean(parsed.seeded),
        periodLabel: typeof parsed.periodLabel === 'string' ? parsed.periodLabel : fallback.periodLabel,
        allowInsufficientStockTransfer: Boolean(parsed.allowInsufficientStockTransfer),
        masterDeletePasswordSalt:
          typeof parsed.masterDeletePasswordSalt === 'string' ? parsed.masterDeletePasswordSalt : '',
        masterDeletePasswordHash:
          typeof parsed.masterDeletePasswordHash === 'string' ? parsed.masterDeletePasswordHash : '',
        processedOfflineOpIds: Array.isArray(parsed.processedOfflineOpIds)
          ? parsed.processedOfflineOpIds.filter((id): id is string => typeof id === 'string').slice(-2000)
          : [],
        users: Array.isArray(parsed.users) ? parsed.users : [],
        locations: Array.isArray(parsed.locations) && parsed.locations.length > 0 ? parsed.locations : fallback.locations,
        items: deduplicateMasterItems(rawItems),
        stockLevels: deduplicateStockLevels(rawLevels),
        opnameSessions: Array.isArray(parsed.opnameSessions) ? parsed.opnameSessions : [],
        opnameLogs: Array.isArray(parsed.opnameLogs) ? parsed.opnameLogs : [],
        transfers: Array.isArray(parsed.transfers) ? parsed.transfers : [],
        mutations: Array.isArray(parsed.mutations) ? parsed.mutations : [],
      };
    }
  } catch (err) {
    console.error('Failed to read store, initializing fresh state:', err);
  }
  return createDefaultStore();
}

let store: StoreData = loadStore();

// Sync env-configured admin override if provided
function getEnvAdminCredentials(): { id: string; password: string } | null {
  const pw = (process.env.ADMIN_INITIAL_PASSWORD || '').trim();
  if (!pw) return null;
  const id = sanitizeUserId(process.env.ADMIN_INITIAL_ID || 'admin') || 'admin';
  return { id, password: pw };
}

function hasAnyAdmin(): boolean {
  if (getEnvAdminCredentials()) return true;
  return store.users.some((u) => u.role === 'central_admin' && u.active);
}

const sseClients = new Set<Response>();

function isDuplicateOfflineOp(opId?: string): boolean {
  if (!opId) return false;
  return Boolean(store.processedOfflineOpIds?.includes(opId));
}

function markOfflineOpProcessed(opId?: string): void {
  if (!opId) return;
  if (!Array.isArray(store.processedOfflineOpIds)) {
    store.processedOfflineOpIds = [];
  }
  if (!store.processedOfflineOpIds.includes(opId)) {
    store.processedOfflineOpIds.push(opId);
    if (store.processedOfflineOpIds.length > 2000) {
      store.processedOfflineOpIds = store.processedOfflineOpIds.slice(-2000);
    }
  }
}

function saveStoreAndBroadcast(): void {
  store.items = deduplicateMasterItems(store.items);
  store.stockLevels = deduplicateStockLevels(store.stockLevels);

  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmpFile = `${DATA_FILE}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpFile, JSON.stringify(store, null, 2), 'utf8');
    fs.renameSync(tmpFile, DATA_FILE);
  } catch (err) {
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }

  const payload = `data: ${JSON.stringify({ type: 'sync', ts: Date.now() })}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

function findOrInitLedger(
  kodeStok: string,
  locationId: string,
  actorId: string,
  now: string
): StockLedgerRecord {
  const id = `${kodeStok}__${locationId}`;
  let record = store.stockLevels.find((s) => s.id === id);
  if (!record) {
    record = {
      id,
      kodeStok,
      locationId,
      awal: 0,
      barangMasuk: 0,
      btRetur: 0,
      costingPecah: 0,
      costingRusak: 0,
      costingPemakaian: 0,
      costingTransfer: 0,
      costingLainnya: 0,
      fisik: 0,
      updatedBy: actorId,
      updatedAt: now,
    };
    store.stockLevels.push(record);
  }
  return record;
}

// =============================================================================
// Auth Middleware
// =============================================================================

function resolveUserById(userId: string): PublicUser | null {
  const envAdmin = getEnvAdminCredentials();
  if (envAdmin && userId === envAdmin.id) {
    const existing = store.users.find((u) => u.id === envAdmin.id);
    if (existing) {
      return { ...toPublicUser(existing), role: 'central_admin', active: true };
    }
    const now = new Date().toISOString();
    return {
      id: envAdmin.id,
      displayName: 'Admin Pusat',
      role: 'central_admin',
      branchId: '',
      allowedLocationIds: [],
      active: true,
      createdAt: now,
      updatedAt: now,
    };
  }
  const found = store.users.find((u) => u.id === userId && u.active);
  return found ? toPublicUser(found) : null;
}

function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Sesi tidak valid. Silakan masuk kembali.' });
    return;
  }
  const token = authHeader.slice(7).trim();
  const userId = verifySessionToken(token);
  if (!userId) {
    res.status(401).json({ error: 'Sesi berakhir. Silakan login ulang.' });
    return;
  }
  const user = resolveUserById(userId);
  if (!user) {
    res.status(401).json({ error: 'Akun tidak aktif atau tidak ditemukan.' });
    return;
  }
  req.user = user;
  next();
}

function requireCentralAdmin(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  if (!req.user || req.user.role !== 'central_admin') {
    res.status(403).json({ error: 'Hanya Admin Pusat yang memiliki akses ke tindakan ini.' });
    return;
  }
  next();
}

function canManageLocation(user: PublicUser, locationId: string): boolean {
  if (user.role === 'central_admin') return true;
  if (!locationId) return false;
  return resolveAllowedLocationIds(user).includes(locationId);
}

// =============================================================================
// Express App & API Routes
// =============================================================================

async function startServer(): Promise<void> {
  const app = express();
  app.set('trust proxy', true);
  app.use(express.json({ limit: '4mb' }));

  // Prevent browsers, proxies, or service workers from caching JSON API responses
  app.use('/api', (req, res, next) => {
    res.setHeader('X-StokLintas-API', '1');
    if (!req.path.startsWith('/photos/')) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    }
    next();
  });

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, timestamp: new Date().toISOString() });
  });

  // --- Auth Status & Setup ---
  app.get('/api/auth/status', (_req, res) => {
    const envConfigured = Boolean(getEnvAdminCredentials());
    res.json({
      setupRequired: !hasAnyAdmin(),
      envAdminConfigured: envConfigured,
    });
  });

  app.post('/api/auth/setup-admin', (req, res) => {
    if (hasAnyAdmin()) {
      res.status(409).json({
        error: 'Akun Admin Pusat sudah terdaftar. Silakan masuk menggunakan ID dan password.',
      });
      return;
    }

    const userId = sanitizeUserId(req.body?.id);
    const displayName = String(req.body?.displayName ?? '').trim().slice(0, 100);
    const password = String(req.body?.password ?? '');

    if (userId.length < 3) {
      res.status(400).json({ error: 'ID Login minimal 3 karakter (huruf, angka, titik, atau strip).' });
      return;
    }
    if (displayName.length < 2) {
      res.status(400).json({ error: 'Nama lengkap minimal 2 karakter.' });
      return;
    }
    if (password.length < 6) {
      res.status(400).json({ error: 'Password minimal 6 karakter.' });
      return;
    }

    const now = new Date().toISOString();
    const { salt, hash } = hashPassword(password);
    const adminUser: StoredUser = {
      id: userId,
      displayName,
      role: 'central_admin',
      branchId: '',
      allowedLocationIds: [],
      active: true,
      passwordSalt: salt,
      passwordHash: hash,
      createdAt: now,
      updatedAt: now,
    };

    store.users.push(adminUser);
    saveStoreAndBroadcast();

    const token = signSessionToken(adminUser.id);
    res.status(201).json({ token, user: toPublicUser(adminUser) });
  });

  app.post('/api/auth/login', (req, res) => {
    const userId = sanitizeUserId(req.body?.id);
    const password = String(req.body?.password ?? '');

    if (!userId || !password) {
      res.status(400).json({ error: 'ID dan password wajib diisi.' });
      return;
    }

    // Check env-configured central admin override first
    const envAdmin = getEnvAdminCredentials();
    if (envAdmin && userId === envAdmin.id) {
      const a = Buffer.from(password);
      const b = Buffer.from(envAdmin.password);
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
        const user = resolveUserById(envAdmin.id)!;
        const token = signSessionToken(user.id);
        res.json({ token, user });
        return;
      }
      res.status(401).json({ error: 'ID atau password salah.' });
      return;
    }

    if (!hasAnyAdmin()) {
      res.status(409).json({
        error:
          'Belum ada akun Admin Pusat yang terdaftar di server. Silakan buat akun Admin Pusat terlebih dahulu.',
        setupRequired: true,
      });
      return;
    }

    const found = store.users.find((u) => u.id === userId);
    if (!found || !found.active) {
      res.status(401).json({ error: 'ID atau password salah, atau akun sedang dinonaktifkan.' });
      return;
    }

    if (!verifyPassword(password, found.passwordSalt, found.passwordHash)) {
      res.status(401).json({ error: 'ID atau password salah.' });
      return;
    }

    const token = signSessionToken(found.id);
    res.json({ token, user: toPublicUser(found) });
  });

  app.get('/api/auth/me', requireAuth, (req: AuthenticatedRequest, res) => {
    res.json({ user: req.user });
  });

  // --- Real-Time SSE Stream (Bearer-authenticated via fetch streaming) ---
  app.get('/api/events', requireAuth, (req: AuthenticatedRequest, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    res.write(`data: ${JSON.stringify({ type: 'connected', ts: Date.now() })}\n\n`);

    sseClients.add(res);
    const keepAlive = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(keepAlive);
        sseClients.delete(res);
      }
    }, 25_000);

    req.on('close', () => {
      clearInterval(keepAlive);
      sseClients.delete(res);
    });
  });

  // --- Full Snapshot Read ---
  app.get('/api/snapshot', requireAuth, (req: AuthenticatedRequest, res) => {
    const isAdmin = req.user!.role === 'central_admin';
    res.json({
      seeded: store.seeded,
      periodLabel: store.periodLabel,
      allowInsufficientStockTransfer: Boolean(store.allowInsufficientStockTransfer),
      hasCustomMasterDeletePassword: Boolean(
        store.masterDeletePasswordSalt && store.masterDeletePasswordHash
      ),
      currentUser: req.user,
      locations: store.locations.map((l) => ({
        ...l,
        sections: Array.isArray(l.sections) ? l.sections : [],
      })),
      items: store.items.map(withCatalogPhoto),
      stockLevels: store.stockLevels,
      opnameSessions: store.opnameSessions.slice(0, 365),
      opnameLogs: isAdmin ? store.opnameLogs.slice(0, 600) : [],
      transfers: store.transfers.slice(0, 500),
      mutations: isAdmin ? store.mutations.slice(0, 600) : [],
      users: isAdmin ? store.users.map(toPublicUser) : [],
    });
  });

  // --- Admin: Account Management (Only Central Admin can create/edit accounts) ---
  app.post('/api/users', requireAuth, requireCentralAdmin, (req: AuthenticatedRequest, res) => {
    const userId = sanitizeUserId(req.body?.id);
    const displayName = String(req.body?.displayName ?? '').trim().slice(0, 100);
    const password = String(req.body?.password ?? '');
    const role = req.body?.role as UserRole;

    if (userId.length < 3) {
      res.status(400).json({ error: 'ID akun minimal 3 karakter.' });
      return;
    }
    if (store.users.some((u) => u.id === userId) || getEnvAdminCredentials()?.id === userId) {
      res.status(409).json({ error: `ID akun "${userId}" sudah digunakan.` });
      return;
    }
    if (displayName.length < 2) {
      res.status(400).json({ error: 'Nama pengguna minimal 2 karakter.' });
      return;
    }
    if (password.length < 6) {
      res.status(400).json({ error: 'Password minimal 6 karakter.' });
      return;
    }
    if (!VALID_ROLES.includes(role)) {
      res.status(400).json({ error: 'Level akses tidak valid.' });
      return;
    }

    const validLocIds = new Set(store.locations.map((l) => l.id));
    let allowedLocationIds: string[] = [];
    if (role !== 'central_admin') {
      if (Array.isArray(req.body?.allowedLocationIds)) {
        const seen = new Set<string>();
        for (const rawId of req.body.allowedLocationIds as unknown[]) {
          const clean = String(rawId ?? '').trim().slice(0, 64);
          if (clean && validLocIds.has(clean) && !seen.has(clean)) {
            seen.add(clean);
            allowedLocationIds.push(clean);
          }
        }
      } else if (typeof req.body?.branchId === 'string' && req.body.branchId.trim()) {
        const clean = req.body.branchId.trim().slice(0, 64);
        if (validLocIds.has(clean)) {
          allowedLocationIds = [clean];
        }
      }
    }
    const branchId = allowedLocationIds[0] || '';

    const now = new Date().toISOString();
    const { salt, hash } = hashPassword(password);
    const created: StoredUser = {
      id: userId,
      displayName,
      role,
      branchId,
      allowedLocationIds,
      active: true,
      passwordSalt: salt,
      passwordHash: hash,
      createdAt: now,
      updatedAt: now,
    };
    store.users.push(created);
    saveStoreAndBroadcast();
    res.status(201).json({ user: toPublicUser(created) });
  });

  app.patch('/api/users/:id', requireAuth, requireCentralAdmin, (req: AuthenticatedRequest, res) => {
    const targetId = sanitizeUserId(req.params.id);
    const target = store.users.find((u) => u.id === targetId);
    if (!target) {
      res.status(404).json({ error: 'Akun tidak ditemukan.' });
      return;
    }

    const nextDisplayName =
      req.body?.displayName !== undefined
        ? String(req.body.displayName).trim().slice(0, 100)
        : target.displayName;
    const nextRole =
      req.body?.role !== undefined ? (req.body.role as UserRole) : target.role;
    const nextActive =
      typeof req.body?.active === 'boolean' ? req.body.active : target.active;
    const nextPassword =
      typeof req.body?.password === 'string' && req.body.password.length > 0
        ? req.body.password
        : null;

    if (!VALID_ROLES.includes(nextRole)) {
      res.status(400).json({ error: 'Level akses tidak valid.' });
      return;
    }
    if (target.id === req.user!.id && (!nextActive || nextRole !== 'central_admin')) {
      res.status(400).json({ error: 'Anda tidak dapat menurunkan atau menonaktifkan akun Admin Anda sendiri.' });
      return;
    }
    if (nextPassword && nextPassword.length < 6) {
      res.status(400).json({ error: 'Password baru minimal 6 karakter.' });
      return;
    }

    const validLocIds = new Set(store.locations.map((l) => l.id));
    let nextAllowedLocationIds: string[] = [];
    if (nextRole !== 'central_admin') {
      if (Array.isArray(req.body?.allowedLocationIds)) {
        const seen = new Set<string>();
        for (const rawId of req.body.allowedLocationIds as unknown[]) {
          const clean = String(rawId ?? '').trim().slice(0, 64);
          if (clean && validLocIds.has(clean) && !seen.has(clean)) {
            seen.add(clean);
            nextAllowedLocationIds.push(clean);
          }
        }
      } else if (req.body?.branchId !== undefined) {
        const clean = String(req.body.branchId ?? '').trim().slice(0, 64);
        nextAllowedLocationIds = clean && validLocIds.has(clean) ? [clean] : [];
      } else {
        nextAllowedLocationIds = resolveAllowedLocationIds(target).filter((id) =>
          validLocIds.has(id)
        );
      }
    }

    target.displayName = nextDisplayName || target.displayName;
    target.role = nextRole;
    target.allowedLocationIds = nextAllowedLocationIds;
    target.branchId = nextAllowedLocationIds[0] || '';
    target.active = nextActive;
    if (nextPassword) {
      const { salt, hash } = hashPassword(nextPassword);
      target.passwordSalt = salt;
      target.passwordHash = hash;
    }
    target.updatedAt = new Date().toISOString();

    saveStoreAndBroadcast();
    res.json({ user: toPublicUser(target) });
  });

  // --- Period Label (Admin) ---
  app.patch('/api/settings/period', requireAuth, requireCentralAdmin, (req, res) => {
    const label = String(req.body?.periodLabel ?? '').trim().slice(0, 60);
    if (!label) {
      res.status(400).json({ error: 'Label periode tidak boleh kosong.' });
      return;
    }
    store.periodLabel = label;
    saveStoreAndBroadcast();
    res.json({ periodLabel: store.periodLabel });
  });

  // --- Transfer Policy (Admin Only: Allow/Disallow Insufficient Stock Transfer) ---
  app.patch('/api/settings/transfer-policy', requireAuth, requireCentralAdmin, (req, res) => {
    if (typeof req.body?.allowInsufficientStockTransfer !== 'boolean') {
      res.status(400).json({ error: 'Nilai pengaturan transfer harus berupa boolean (true/false).' });
      return;
    }
    store.allowInsufficientStockTransfer = req.body.allowInsufficientStockTransfer;
    saveStoreAndBroadcast();
    res.json({ allowInsufficientStockTransfer: store.allowInsufficientStockTransfer });
  });

  // --- Master Data Delete Password Policy (Admin Only) ---
  app.patch(
    '/api/settings/master-delete-password',
    requireAuth,
    requireCentralAdmin,
    (req: AuthenticatedRequest, res) => {
      const currentAdminPassword = String(req.body?.currentAdminPassword ?? '');
      const clearCustom = Boolean(req.body?.clear);
      const newPassword = String(req.body?.newPassword ?? '');

      const adminRecord = store.users.find((u) => u.id === req.user!.id);
      if (
        !adminRecord ||
        !currentAdminPassword ||
        !verifyPassword(currentAdminPassword, adminRecord.passwordSalt, adminRecord.passwordHash)
      ) {
        res.status(403).json({
          error: 'Password login Admin Pusat salah. Verifikasi gagal.',
        });
        return;
      }

      if (clearCustom) {
        store.masterDeletePasswordSalt = '';
        store.masterDeletePasswordHash = '';
        saveStoreAndBroadcast();
        res.json({ hasCustomMasterDeletePassword: false });
        return;
      }

      if (newPassword.length < 6) {
        res.status(400).json({
          error: 'Password hapus Master Data minimal 6 karakter.',
        });
        return;
      }

      const { salt, hash } = hashPassword(newPassword);
      store.masterDeletePasswordSalt = salt;
      store.masterDeletePasswordHash = hash;
      saveStoreAndBroadcast();
      res.json({ hasCustomMasterDeletePassword: true });
    }
  );

  // --- Locations Management (Admin) ---
  app.post('/api/locations', requireAuth, requireCentralAdmin, (req: AuthenticatedRequest, res) => {
    const code = sanitizeLocationCode(req.body?.code);
    const name = String(req.body?.name ?? '').trim().slice(0, 100);
    const city = String(req.body?.city ?? '').trim().slice(0, 80);
    const address = String(req.body?.address ?? '').trim().slice(0, 250);
    const sections = sanitizeLocationSections(req.body?.sections);

    if (code.length < 2) {
      res.status(400).json({ error: 'Kode lokasi minimal 2 karakter.' });
      return;
    }
    if (store.locations.some((l) => l.code === code)) {
      res.status(409).json({ error: `Kode lokasi "${code}" sudah terdaftar.` });
      return;
    }
    if (name.length < 2) {
      res.status(400).json({ error: 'Nama lokasi minimal 2 karakter.' });
      return;
    }

    const now = new Date().toISOString();
    const loc: LocationRecord = {
      id: makeId('loc'),
      code,
      name,
      city,
      address,
      sections,
      active: true,
      createdBy: req.user!.id,
      createdAt: now,
      updatedAt: now,
    };
    store.locations.push(loc);
    saveStoreAndBroadcast();
    res.status(201).json({ location: loc });
  });

  app.patch('/api/locations/:id', requireAuth, requireCentralAdmin, (req, res) => {
    const loc = store.locations.find((l) => l.id === req.params.id);
    if (!loc) {
      res.status(404).json({ error: 'Lokasi tidak ditemukan.' });
      return;
    }
    if (typeof req.body?.active === 'boolean') loc.active = req.body.active;
    if (typeof req.body?.name === 'string' && req.body.name.trim().length >= 2) {
      loc.name = req.body.name.trim().slice(0, 100);
    }
    if (typeof req.body?.city === 'string') loc.city = req.body.city.trim().slice(0, 80);
    if (typeof req.body?.address === 'string') loc.address = req.body.address.trim().slice(0, 250);
    if (req.body?.sections !== undefined) {
      loc.sections = sanitizeLocationSections(req.body.sections);
    }
    loc.updatedAt = new Date().toISOString();
    saveStoreAndBroadcast();
    res.json({ location: { ...loc, sections: Array.isArray(loc.sections) ? loc.sections : [] } });
  });

  app.post('/api/locations/:id/delete', requireAuth, requireCentralAdmin, (req, res) => {
    const locId = String(req.params.id ?? '').trim();
    const target = store.locations.find((l) => l.id === locId);
    if (!target) {
      res.status(404).json({ error: 'Lokasi tidak ditemukan.' });
      return;
    }
    if (store.locations.length <= 1) {
      res.status(400).json({ error: 'Tidak dapat menghapus lokasi terakhir. Minimal harus tersisa 1 lokasi.' });
      return;
    }

    const remainingLocations = store.locations.filter((l) => l.id !== locId);
    const now = new Date().toISOString();

    // Remove the deleted location from non-admin users' allowedLocationIds without granting unintended locations
    let affectedUsersCount = 0;
    for (const u of store.users) {
      if (u.role !== 'central_admin') {
        const currentAllowed = resolveAllowedLocationIds(u);
        if (currentAllowed.includes(locId)) {
          const nextAllowed = currentAllowed.filter((id) => id !== locId);
          u.allowedLocationIds = nextAllowed;
          u.branchId = nextAllowed[0] || '';
          u.updatedAt = now;
          affectedUsersCount++;
        }
      }
    }

    const stockBefore = store.stockLevels.length;
    store.stockLevels = store.stockLevels.filter((s) => s.locationId !== locId);
    const deletedStockCount = stockBefore - store.stockLevels.length;

    store.opnameSessions = store.opnameSessions.filter((sess) => sess.locationId !== locId);
    store.locations = remainingLocations;

    saveStoreAndBroadcast();
    res.json({
      deletedLocationId: locId,
      deletedLocationName: target.name,
      deletedStockCount,
      reassignedUsersCount: affectedUsersCount,
      fallbackLocationName: '',
    });
  });

  // --- Master Items (Keyed Strictly by kodeStok) ---
  app.post('/api/items', requireAuth, (req: AuthenticatedRequest, res) => {
    const kodeStok = sanitizeKodeStok(req.body?.kodeStok);
    const name = String(req.body?.name ?? '').trim().slice(0, 140);
    const category = (String(req.body?.category ?? '').trim() || 'GUDANG STOCK').slice(0, 60);
    const subCategory = (String(req.body?.subCategory ?? '').trim() || category).slice(0, 60);
    const unit = (String(req.body?.unit ?? '').trim() || 'PCS').slice(0, 24);
    const unitPrice = clampNonNegativeInt(req.body?.unitPrice, 1_000_000_000);
    const minStock = clampNonNegativeInt(req.body?.minStock, 1_000_000);
    const description = String(req.body?.description ?? '').trim().slice(0, 400);
    const photoUrl = sanitizePhotoUrl(req.body?.photoUrl);
    const initialStocks = Array.isArray(req.body?.initialStocks)
      ? (req.body.initialStocks as { locationId?: string; qty?: number; section?: string }[])
      : [];

    if (kodeStok.length < 2) {
      res.status(400).json({ error: 'Kode Stok minimal 2 karakter.' });
      return;
    }
    if (store.items.some((i) => i.kodeStok === kodeStok)) {
      res.status(409).json({ error: `Kode Stok "${kodeStok}" sudah terdaftar.` });
      return;
    }
    if (name.length < 2) {
      res.status(400).json({ error: 'Nama item minimal 2 karakter.' });
      return;
    }

    const now = new Date().toISOString();
    const requestId = extractClientRequestId(req.body);
    const offlineMeta = extractOfflineSyncMeta(req.body, now);
    const dedupId = requestId || offlineMeta.opId;
    if (isDuplicateOfflineOp(dedupId)) {
      res.status(200).json({ deduplicated: true });
      return;
    }

    // Deduplicate and strictly validate initialStocks per locationId
    const initialByLoc = new Map<string, { qty: number; section: string }>();
    for (const entry of initialStocks) {
      const locId = String(entry.locationId ?? '').trim();
      if (!locId) continue;
      const rawQty: unknown = entry.qty;
      if (rawQty === undefined || rawQty === null || rawQty === '' || rawQty === 0 || rawQty === '0') {
        continue;
      }
      const parsedQty = parseStrictNonNegativeInt(rawQty);
      if (parsedQty === null) {
        res.status(400).json({ error: 'Stok awal harus berupa bilangan bulat >= 0 (tanpa desimal).' });
        return;
      }
      if (parsedQty > 0 && !initialByLoc.has(locId)) {
        const section = String(entry.section ?? '').trim().slice(0, 60);
        initialByLoc.set(locId, { qty: parsedQty, section });
      }
    }

    const item: InventoryItemRecord = {
      kodeStok,
      name,
      category,
      subCategory,
      unit,
      unitPrice,
      minStock,
      description,
      photoUrl,
      active: true,
      createdBy: req.user!.id,
      createdAt: now,
      updatedAt: now,
    };
    store.items.push(item);

    for (const [locId, { qty, section }] of initialByLoc.entries()) {
      if (!store.locations.some((l) => l.id === locId)) continue;
      if (!canManageLocation(req.user!, locId)) continue;

      const ledger = findOrInitLedger(kodeStok, locId, req.user!.id, now);
      ledger.awal = qty;
      ledger.fisik = qty;
      ledger.updatedBy = req.user!.id;
      ledger.updatedAt = now;

      store.mutations.unshift({
        id: makeId('mut'),
        kodeStok,
        itemName: name,
        locationId: locId,
        type: 'stock_in',
        qtyBefore: 0,
        delta: qty,
        qtyAfter: qty,
        referenceCode: `INIT-${kodeStok}`,
        transferId: '',
        notes: section
          ? `[Bagian: ${section}] Stok awal saat input barang baru`
          : 'Stok awal saat input barang baru',
        actorId: req.user!.id,
        actorName: req.user!.displayName,
        createdAt: now,
        ...toOfflineAuditProps(offlineMeta),
      });
    }

    markOfflineOpProcessed(dedupId);
    saveStoreAndBroadcast();
    res.status(201).json({ item });
  });

  app.patch('/api/items/:kodeStok', requireAuth, (req: AuthenticatedRequest, res) => {
    const kodeStok = sanitizeKodeStok(req.params.kodeStok);
    const item = store.items.find((i) => i.kodeStok === kodeStok);
    if (!item) {
      res.status(404).json({ error: `Kode Stok "${kodeStok}" tidak ditemukan.` });
      return;
    }

    if (req.user!.role === 'branch_staff') {
      if (typeof req.body?.description === 'string') {
        item.description = req.body.description.trim().slice(0, 400);
      }
      if (typeof req.body?.photoUrl === 'string') {
        item.photoUrl = sanitizePhotoUrl(req.body.photoUrl);
      }
    } else {
      if (typeof req.body?.name === 'string' && req.body.name.trim().length >= 2) {
        item.name = req.body.name.trim().slice(0, 140);
      }
      if (typeof req.body?.category === 'string' && req.body.category.trim()) {
        item.category = req.body.category.trim().slice(0, 60);
      }
      if (typeof req.body?.subCategory === 'string' && req.body.subCategory.trim()) {
        item.subCategory = req.body.subCategory.trim().slice(0, 60);
      }
      if (typeof req.body?.unit === 'string' && req.body.unit.trim()) {
        item.unit = req.body.unit.trim().slice(0, 24);
      }
      if (req.body?.unitPrice !== undefined) {
        item.unitPrice = clampNonNegativeInt(req.body.unitPrice, 1_000_000_000);
      }
      if (req.body?.minStock !== undefined) {
        item.minStock = clampNonNegativeInt(req.body.minStock, 1_000_000);
      }
      if (typeof req.body?.description === 'string') {
        item.description = req.body.description.trim().slice(0, 400);
      }
      if (typeof req.body?.photoUrl === 'string') {
        item.photoUrl = sanitizePhotoUrl(req.body.photoUrl);
      }
    }
    item.updatedAt = new Date().toISOString();
    saveStoreAndBroadcast();
    res.json({ item });
  });

  // --- Shared Master Item Photo Upload & Serving (Visible Across All Locations) ---
  app.post('/api/photos', requireAuth, (req: AuthenticatedRequest, res) => {
    const dataUrl = String(req.body?.dataUrl ?? '').trim();
    const kodeStok = req.body?.kodeStok ? sanitizeKodeStok(req.body.kodeStok) : '';
    const attachToItem = Boolean(req.body?.attachToItem);

    const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
    if (!match) {
      res.status(400).json({ error: 'Format gambar harus JPG, PNG, atau WebP.' });
      return;
    }

    const mime = match[1];
    const base64Data = match[2];
    const buf = Buffer.from(base64Data, 'base64');
    if (buf.length === 0 || buf.length > 2 * 1024 * 1024) {
      res.status(400).json({ error: 'Ukuran gambar maksimal 2 MB.' });
      return;
    }
    if (!validateImageMagicBytes(buf, mime)) {
      res.status(400).json({ error: 'Isi file gambar tidak valid.' });
      return;
    }

    const ext = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg';
    const prefix = kodeStok ? kodeStok.replace(/[^A-Z0-9_-]/g, '') : 'ITEM';
    const filename = `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    const targetPath = path.resolve(UPLOADS_DIR, filename);
    if (!targetPath.startsWith(UPLOADS_DIR + path.sep)) {
      res.status(400).json({ error: 'Nama file tidak valid.' });
      return;
    }
    fs.writeFileSync(targetPath, buf);

    const photoUrl = `/api/photos/${filename}`;
    let updatedItem: InventoryItemRecord | undefined;

    if (attachToItem && kodeStok) {
      const item = store.items.find((i) => i.kodeStok === kodeStok);
      if (item) {
        item.photoUrl = photoUrl;
        item.updatedAt = new Date().toISOString();
        updatedItem = item;
        saveStoreAndBroadcast();
      }
    }

    res.status(201).json({ photoUrl, item: updatedItem });
  });

  app.get('/api/photos/:filename', (req, res) => {
    const filename = String(req.params.filename ?? '');
    if (!/^[A-Za-z0-9_-]+\.(jpg|png|webp)$/.test(filename)) {
      res.status(400).end();
      return;
    }
    const targetPath = path.resolve(UPLOADS_DIR, filename);
    if (!targetPath.startsWith(UPLOADS_DIR + path.sep) || !fs.existsSync(targetPath)) {
      res.status(404).end();
      return;
    }
    const ext = path.extname(filename).toLowerCase();
    const contentType =
      ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
    res.setHeader('Content-Type', contentType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.sendFile(targetPath);
  });

  const verifyMasterDeletePassword = (
    reqUser: PublicUser,
    suppliedPassword: string
  ): { ok: boolean; error?: string } => {
    if (!suppliedPassword) {
      return {
        ok: false,
        error: 'Masukkan password konfirmasi untuk menghapus data Master / inventory.',
      };
    }
    if (store.masterDeletePasswordSalt && store.masterDeletePasswordHash) {
      const valid = verifyPassword(
        suppliedPassword,
        store.masterDeletePasswordSalt,
        store.masterDeletePasswordHash
      );
      if (!valid) {
        return {
          ok: false,
          error: 'Password hapus Master Data salah. Penghapusan dibatalkan.',
        };
      }
      return { ok: true };
    }
    const currentUserRecord = store.users.find((u) => u.id === reqUser.id);
    if (
      !currentUserRecord ||
      !verifyPassword(
        suppliedPassword,
        currentUserRecord.passwordSalt,
        currentUserRecord.passwordHash
      )
    ) {
      return {
        ok: false,
        error: 'Password konfirmasi salah. Masukkan password akun Anda untuk melanjutkan hapus.',
      };
    }
    return { ok: true };
  };

  // --- Delete Data by Selected Location(s) or All (Password-Protected) ---
  app.post('/api/data/delete', requireAuth, (req: AuthenticatedRequest, res) => {
    if (req.user!.role === 'branch_staff') {
      res.status(403).json({
        error: 'Staf Cabang tidak memiliki izin untuk menghapus data inventory.',
      });
      return;
    }

    const pwCheck = verifyMasterDeletePassword(req.user!, String(req.body?.password ?? ''));
    if (!pwCheck.ok) {
      res.status(403).json({ error: pwCheck.error });
      return;
    }

    const scope = req.body?.scope === 'all' ? 'all' : 'locations';
    const cleanOrphanItems = req.body?.cleanOrphanItems !== false;
    const includeHistory = Boolean(req.body?.includeHistory);

    if (scope === 'all') {
      if (req.user!.role !== 'central_admin') {
        res.status(403).json({
          error: 'Hanya Admin Pusat yang dapat menghapus seluruh data semua lokasi dan Master.',
        });
        return;
      }

      const deletedItemCount = store.items.length;
      const deletedStockCount = store.stockLevels.length;
      const deletedOpnameCount = store.opnameSessions.length;
      let deletedHistoryCount = 0;

      store.items = [];
      store.stockLevels = [];
      store.opnameSessions = [];
      store.seeded = false;

      if (includeHistory) {
        deletedHistoryCount = store.mutations.length + store.transfers.length;
        store.mutations = [];
        store.transfers = [];
      }

      saveStoreAndBroadcast();
      res.json({
        deletedItemCount,
        deletedStockCount,
        deletedOpnameCount,
        deletedHistoryCount,
      });
      return;
    }

    const rawLocIds: unknown[] = Array.isArray(req.body?.locationIds) ? req.body.locationIds : [];
    const locationIds: string[] = Array.from(
      new Set<string>(rawLocIds.map((v) => String(v ?? '').trim()).filter(Boolean))
    );

    if (locationIds.length === 0) {
      res.status(400).json({ error: 'Pilih minimal satu lokasi yang akan dihapus datanya.' });
      return;
    }

    for (const locId of locationIds) {
      if (!store.locations.some((l) => l.id === locId)) {
        res.status(400).json({ error: `Lokasi "${locId}" tidak ditemukan.` });
        return;
      }
      if (!canManageLocation(req.user!, locId)) {
        res.status(403).json({
          error: 'Anda hanya dapat menghapus data pada lokasi cabang yang menjadi tanggung jawab Anda.',
        });
        return;
      }
    }

    const targetSet = new Set(locationIds);
    const prevStockLen = store.stockLevels.length;
    const prevOpnameLen = store.opnameSessions.length;

    store.stockLevels = store.stockLevels.filter((s) => !targetSet.has(s.locationId));
    store.opnameSessions = store.opnameSessions.filter((s) => !targetSet.has(s.locationId));

    const deletedStockCount = prevStockLen - store.stockLevels.length;
    const deletedOpnameCount = prevOpnameLen - store.opnameSessions.length;

    let deletedHistoryCount = 0;
    if (includeHistory) {
      const prevMutLen = store.mutations.length;
      const prevTrfLen = store.transfers.length;
      store.mutations = store.mutations.filter((m) => !targetSet.has(m.locationId));
      store.transfers = store.transfers.filter(
        (t) => !targetSet.has(t.fromLocationId) && !targetSet.has(t.toLocationId)
      );
      deletedHistoryCount =
        prevMutLen - store.mutations.length + (prevTrfLen - store.transfers.length);
    }

    let deletedItemCount = 0;
    if (cleanOrphanItems) {
      const activeCodes = new Set<string>();
      for (const s of store.stockLevels) activeCodes.add(s.kodeStok);
      for (const sess of store.opnameSessions) {
        for (const entry of sess.entries) activeCodes.add(entry.kodeStok);
      }
      const prevItemLen = store.items.length;
      store.items = store.items.filter((item) => activeCodes.has(item.kodeStok));
      deletedItemCount = prevItemLen - store.items.length;
      if (store.items.length === 0) {
        store.seeded = false;
      }
    }

    saveStoreAndBroadcast();
    res.json({
      deletedItemCount,
      deletedStockCount,
      deletedOpnameCount,
      deletedHistoryCount,
    });
  });

  // --- Delete Single Item from Selected Location(s) or Permanently from Master (Password-Protected) ---
  app.post('/api/items/:kodeStok/delete', requireAuth, (req: AuthenticatedRequest, res) => {
    if (req.user!.role === 'branch_staff') {
      res.status(403).json({
        error: 'Staf Cabang tidak memiliki izin untuk menghapus item.',
      });
      return;
    }

    const pwCheck = verifyMasterDeletePassword(req.user!, String(req.body?.password ?? ''));
    if (!pwCheck.ok) {
      res.status(403).json({ error: pwCheck.error });
      return;
    }

    const kodeStok = sanitizeKodeStok(req.params.kodeStok);
    const item = store.items.find((i) => i.kodeStok === kodeStok);
    if (!item) {
      res.status(404).json({ error: `Kode Stok "${kodeStok}" tidak ditemukan.` });
      return;
    }

    const scope = req.body?.scope === 'all' ? 'all' : 'locations';

    if (scope === 'all') {
      if (req.user!.role !== 'central_admin') {
        res.status(403).json({
          error: 'Hanya Admin Pusat yang dapat menghapus barang secara permanen dari Master.',
        });
        return;
      }
      store.items = store.items.filter((i) => i.kodeStok !== kodeStok);
      store.stockLevels = store.stockLevels.filter((s) => s.kodeStok !== kodeStok);
      store.opnameSessions = store.opnameSessions
        .map((sess) => ({
          ...sess,
          entries: sess.entries.filter((e) => e.kodeStok !== kodeStok),
        }))
        .filter((sess) => sess.entries.length > 0);
      if (store.items.length === 0) store.seeded = false;

      saveStoreAndBroadcast();
      res.json({ removedFromMaster: true, kodeStok });
      return;
    }

    const rawLocIds: unknown[] = Array.isArray(req.body?.locationIds) ? req.body.locationIds : [];
    const locationIds: string[] = Array.from(
      new Set<string>(rawLocIds.map((v) => String(v ?? '').trim()).filter(Boolean))
    );
    if (locationIds.length === 0) {
      res.status(400).json({ error: 'Pilih minimal satu lokasi.' });
      return;
    }

    for (const locId of locationIds) {
      if (!canManageLocation(req.user!, locId)) {
        res.status(403).json({
          error: 'Anda tidak memiliki akses menghapus data di lokasi tersebut.',
        });
        return;
      }
    }

    const targetSet = new Set(locationIds);
    store.stockLevels = store.stockLevels.filter(
      (s) => !(s.kodeStok === kodeStok && targetSet.has(s.locationId))
    );
    store.opnameSessions = store.opnameSessions
      .map((sess) =>
        targetSet.has(sess.locationId)
          ? { ...sess, entries: sess.entries.filter((e) => e.kodeStok !== kodeStok) }
          : sess
      )
      .filter((sess) => sess.entries.length > 0);

    const stillExistsElsewhere =
      store.stockLevels.some((s) => s.kodeStok === kodeStok) ||
      store.opnameSessions.some((sess) => sess.entries.some((e) => e.kodeStok === kodeStok));

    let removedFromMaster = false;
    if (!stillExistsElsewhere && req.body?.cleanIfOrphan !== false) {
      store.items = store.items.filter((i) => i.kodeStok !== kodeStok);
      removedFromMaster = true;
      if (store.items.length === 0) store.seeded = false;
    }

    saveStoreAndBroadcast();
    res.json({ removedFromMaster, kodeStok });
  });

  // --- Clear Mutation History (Central Admin Only) ---
  app.post('/api/mutations/clear', requireAuth, requireCentralAdmin, (req: AuthenticatedRequest, res) => {

    const requestedLoc = String(req.body?.locationId ?? 'all').trim();
    const beforeCount = store.mutations.length;

    if (req.user!.role === 'central_admin' && (!requestedLoc || requestedLoc === 'all')) {
      store.mutations = [];
      saveStoreAndBroadcast();
      res.json({ deletedCount: beforeCount, remainingCount: 0 });
      return;
    }

    const targetLocId =
      requestedLoc && requestedLoc !== 'all' ? requestedLoc : req.user!.branchId;
    if (!targetLocId) {
      res.status(400).json({ error: 'Lokasi mutasi tidak valid.' });
      return;
    }
    if (!canManageLocation(req.user!, targetLocId)) {
      res.status(403).json({
        error: 'Anda hanya dapat menghapus riwayat mutasi untuk lokasi cabang Anda sendiri.',
      });
      return;
    }

    store.mutations = store.mutations.filter((m) => m.locationId !== targetLocId);
    const deletedCount = beforeCount - store.mutations.length;
    saveStoreAndBroadcast();
    res.json({ deletedCount, remainingCount: store.mutations.length });
  });

  // --- Stock Adjustment / Costing / Opname (Keyed by kodeStok + locationId) ---
  app.post('/api/stock/adjust', requireAuth, (req: AuthenticatedRequest, res) => {
    const kodeStok = sanitizeKodeStok(req.body?.kodeStok);
    const locationId = String(req.body?.locationId ?? '').trim();
    const mode = String(req.body?.mode ?? '') as MutationType;
    const parsedAmount = parseStrictNonNegativeInt(req.body?.amount);
    const referenceCode = String(req.body?.referenceCode ?? '').trim().slice(0, 64);
    const notes = String(req.body?.notes ?? '').trim().slice(0, 300);

    if (parsedAmount === null) {
      res.status(400).json({
        error: 'Jumlah stok harus berupa bilangan bulat >= 0 (tanpa tanda koma, desimal, atau huruf).',
      });
      return;
    }
    const amount = parsedAmount;

    const item = store.items.find((i) => i.kodeStok === kodeStok);
    if (!item) {
      res.status(404).json({ error: `Kode Stok "${kodeStok}" tidak ditemukan.` });
      return;
    }
    if (!store.locations.some((l) => l.id === locationId && l.active)) {
      res.status(400).json({ error: 'Lokasi tidak valid atau nonaktif.' });
      return;
    }
    if (!canManageLocation(req.user!, locationId)) {
      res.status(403).json({ error: 'Anda tidak memiliki akses untuk mengubah stok lokasi ini.' });
      return;
    }

    const now = new Date().toISOString();
    const requestId = extractClientRequestId(req.body);
    const offlineMeta = extractOfflineSyncMeta(req.body, now);
    const dedupId = requestId || offlineMeta.opId;
    if (isDuplicateOfflineOp(dedupId)) {
      res.status(200).json({ deduplicated: true });
      return;
    }

    const ledger = findOrInitLedger(kodeStok, locationId, req.user!.id, now);
    const saldoBefore = computeSaldoAkhir(ledger);
    const fisikBefore = ledger.fisik;

    let delta = 0;
    let qtyBefore = saldoBefore;
    let qtyAfter = saldoBefore;

    if (mode === 'stock_in') {
      if (amount <= 0) {
        res.status(400).json({ error: 'Jumlah barang masuk harus lebih dari 0.' });
        return;
      }
      if (ledger.fisik + amount > 10_000_000 || ledger.barangMasuk + amount > 10_000_000) {
        res.status(400).json({ error: 'Jumlah melebihi batas maksimum pencatatan stok (10.000.000).' });
        return;
      }
      ledger.barangMasuk += amount;
      ledger.fisik += amount;
      delta = amount;
      qtyAfter = computeSaldoAkhir(ledger);
    } else if (
      mode === 'bt_retur' ||
      mode === 'costing_pecah' ||
      mode === 'costing_rusak' ||
      mode === 'costing_pemakaian' ||
      mode === 'costing_lainnya'
    ) {
      if (amount <= 0) {
        res.status(400).json({ error: 'Jumlah pengurangan harus lebih dari 0.' });
        return;
      }
      if (amount > saldoBefore) {
        res.status(400).json({ error: `Saldo tersedia hanya ${saldoBefore} ${item.unit}.` });
        return;
      }
      if (mode === 'bt_retur') ledger.btRetur += amount;
      if (mode === 'costing_pecah') ledger.costingPecah += amount;
      if (mode === 'costing_rusak') ledger.costingRusak += amount;
      if (mode === 'costing_pemakaian') ledger.costingPemakaian += amount;
      if (mode === 'costing_lainnya') ledger.costingLainnya += amount;
      ledger.fisik = Math.max(0, ledger.fisik - amount);
      delta = -amount;
      qtyAfter = computeSaldoAkhir(ledger);
    } else if (mode === 'opname') {
      qtyBefore = fisikBefore;
      ledger.fisik = amount;
      qtyAfter = amount;
      delta = qtyAfter - qtyBefore;
    } else {
      res.status(400).json({ error: 'Jenis pencatatan stok tidak valid.' });
      return;
    }

    ledger.updatedBy = req.user!.id;
    ledger.updatedAt = now;

    store.mutations.unshift({
      id: makeId('mut'),
      kodeStok: item.kodeStok,
      itemName: item.name,
      locationId,
      type: mode,
      qtyBefore,
      delta,
      qtyAfter,
      referenceCode: referenceCode || `ADJ-${Date.now().toString().slice(-6)}`,
      transferId: '',
      notes,
      actorId: req.user!.id,
      actorName: req.user!.displayName,
      createdAt: now,
      ...toOfflineAuditProps(offlineMeta),
    });

    markOfflineOpProcessed(dedupId);
    saveStoreAndBroadcast();
    res.json({ ledger, saldoAkhir: computeSaldoAkhir(ledger) });
  });

  // --- Date-Based Stock Opname / Pengecekan Sebelum & Sesudah ---
  app.post('/api/opname', requireAuth, (req: AuthenticatedRequest, res) => {
    const locationId = String(req.body?.locationId ?? '').trim();
    const checkDate = String(req.body?.checkDate ?? '').trim();
    const sessionNotes = String(req.body?.notes ?? '').trim().slice(0, 300);
    const applyToLiveStock = req.body?.applyToLiveStock !== false;
    const rawEntries = Array.isArray(req.body?.entries) ? req.body.entries : [];

    if (!/^\d{4}-\d{2}-\d{2}$/.test(checkDate)) {
      res.status(400).json({ error: 'Format tanggal pengecekan harus YYYY-MM-DD.' });
      return;
    }
    const loc = store.locations.find((l) => l.id === locationId && l.active);
    if (!loc) {
      res.status(400).json({ error: 'Lokasi pengecekan tidak valid atau nonaktif.' });
      return;
    }
    if (!canManageLocation(req.user!, locationId)) {
      res.status(403).json({
        error: 'Anda tidak memiliki akses untuk melakukan opname di lokasi ini.',
      });
      return;
    }
    if (rawEntries.length === 0) {
      res.status(400).json({ error: 'Minimal satu item harus diisi saat menyimpan pengecekan.' });
      return;
    }

    const now = new Date().toISOString();
    const requestId = extractClientRequestId(req.body);
    const offlineMeta = extractOfflineSyncMeta(req.body, now);
    const dedupId = requestId || offlineMeta.opId;
    if (isDuplicateOfflineOp(dedupId)) {
      res.status(200).json({ deduplicated: true });
      return;
    }
    const offlineProps = toOfflineAuditProps(offlineMeta);
    const refCode = `OPN-${checkDate.replace(/-/g, '')}`;
    const sessionId = `${locationId}__${checkDate}`;
    const existingSession = store.opnameSessions.find((s) => s.id === sessionId);
    const mergedMap = new Map<string, OpnameEntryRecord>();
    if (existingSession) {
      for (const prev of existingSession.entries) {
        mergedMap.set(prev.kodeStok, { ...prev });
      }
    }

    // Deduplicate & strictly validate all incoming opname entries before applying any write
    const dedupEntries = new Map<
      string,
      { item: InventoryItemRecord; fisikAwal: number; fisikSesudah: number; entryNotes: string }
    >();
    for (const raw of rawEntries) {
      const kodeStok = sanitizeKodeStok(raw?.kodeStok);
      const item = store.items.find((i) => i.kodeStok === kodeStok);
      if (!item) continue;

      const parsedSesudah = parseStrictNonNegativeInt(raw?.fisikSesudah);
      if (parsedSesudah === null) {
        res.status(400).json({
          error: `Nilai fisik sesudah untuk ${kodeStok} tidak valid (harus bilangan bulat >= 0).`,
        });
        return;
      }
      const existingLedger = store.stockLevels.find(
        (s) => s.kodeStok === kodeStok && s.locationId === locationId
      );
      const parsedAwal =
        raw?.fisikAwal !== undefined && raw?.fisikAwal !== null && raw?.fisikAwal !== ''
          ? parseStrictNonNegativeInt(raw.fisikAwal)
          : existingLedger?.fisik ?? 0;
      if (parsedAwal === null) {
        res.status(400).json({
          error: `Nilai fisik awal untuk ${kodeStok} tidak valid.`,
        });
        return;
      }

      const entryNotes = String(raw?.notes ?? '').trim().slice(0, 200);
      dedupEntries.set(kodeStok, {
        item,
        fisikAwal: parsedAwal,
        fisikSesudah: parsedSesudah,
        entryNotes,
      });
    }

    if (dedupEntries.size === 0) {
      res.status(400).json({ error: 'Tidak ada Kode Stok valid yang ditemukan.' });
      return;
    }

    let checkedCount = 0;
    let changedCount = 0;

    for (const [kodeStok, entry] of dedupEntries.entries()) {
      const { item, fisikAwal, fisikSesudah, entryNotes } = entry;

      mergedMap.set(kodeStok, {
        kodeStok,
        fisikAwal,
        fisikSesudah,
        notes: entryNotes,
      });
      checkedCount++;

      const delta = fisikSesudah - fisikAwal;
      if (delta !== 0) changedCount++;

      if (applyToLiveStock) {
        const ledger = findOrInitLedger(kodeStok, locationId, req.user!.id, now);
        ledger.awal = fisikSesudah;
        ledger.barangMasuk = 0;
        ledger.btRetur = 0;
        ledger.costingPecah = 0;
        ledger.costingRusak = 0;
        ledger.costingPemakaian = 0;
        ledger.costingTransfer = 0;
        ledger.costingLainnya = 0;
        ledger.fisik = fisikSesudah;
        ledger.updatedBy = req.user!.id;
        ledger.updatedAt = now;
      }

      store.opnameLogs.unshift({
        id: makeId('olog'),
        locationId: loc.id,
        locationCode: loc.code,
        locationName: loc.name,
        checkDate,
        kodeStok: item.kodeStok,
        itemName: item.name,
        action: 'save_opname',
        delta,
        totalBefore: fisikAwal,
        totalAfter: fisikSesudah,
        spot: '',
        notes: entryNotes || sessionNotes || `Simpan opname ${checkDate}`,
        actorId: req.user!.id,
        actorName: req.user!.displayName,
        createdAt: now,
        ...offlineProps,
      });

      if (delta !== 0 || !existingSession) {
        store.mutations.unshift({
          id: makeId('mut'),
          kodeStok: item.kodeStok,
          itemName: item.name,
          locationId,
          type: 'opname',
          qtyBefore: fisikAwal,
          delta,
          qtyAfter: fisikSesudah,
          referenceCode: refCode,
          transferId: '',
          notes:
            entryNotes ||
            sessionNotes ||
            `Pengecekan stok tanggal ${checkDate} (${fisikAwal} -> ${fisikSesudah})`,
          actorId: req.user!.id,
          actorName: req.user!.displayName,
          createdAt: now,
          ...offlineProps,
        });
      }
    }

    if (store.opnameLogs.length > 2000) {
      store.opnameLogs = store.opnameLogs.slice(0, 2000);
    }

    const sessionRecord: OpnameSessionRecord = {
      id: sessionId,
      locationId,
      checkDate,
      entries: Array.from(mergedMap.values()),
      notes: sessionNotes,
      updatedBy: req.user!.id,
      updatedByName: req.user!.displayName,
      updatedAt: now,
    };

    const existingIdx = store.opnameSessions.findIndex((s) => s.id === sessionId);
    if (existingIdx >= 0) {
      store.opnameSessions[existingIdx] = sessionRecord;
    } else {
      store.opnameSessions.unshift(sessionRecord);
    }

    // Keep newest dates first
    store.opnameSessions.sort((a, b) => b.checkDate.localeCompare(a.checkDate));

    markOfflineOpProcessed(dedupId);
    saveStoreAndBroadcast();
    res.json({
      session: sessionRecord,
      checkedCount,
      changedCount,
    });
  });

  // --- Real-Time Opname Step Audit Log (+ / - during stock check, viewable by Central Admin) ---
  app.post('/api/opname/log', requireAuth, (req: AuthenticatedRequest, res) => {
    const locationId = String(req.body?.locationId ?? '').trim();
    const checkDate = String(req.body?.checkDate ?? '').trim();
    const kodeStok = sanitizeKodeStok(req.body?.kodeStok);
    const action = req.body?.action === 'subtract' ? 'subtract' : 'add';
    const rawDelta = Math.round(Number(req.body?.delta ?? 0));
    const totalBefore = clampNonNegativeInt(req.body?.totalBefore);
    const totalAfter = clampNonNegativeInt(req.body?.totalAfter);
    const spot = String(req.body?.spot ?? '').trim().slice(0, 60);
    const notes = String(req.body?.notes ?? '').trim().slice(0, 200);

    if (!/^\d{4}-\d{2}-\d{2}$/.test(checkDate)) {
      res.status(400).json({ error: 'Format tanggal tidak valid.' });
      return;
    }
    const loc = store.locations.find((l) => l.id === locationId && l.active);
    if (!loc) {
      res.status(400).json({ error: 'Lokasi tidak valid.' });
      return;
    }
    if (!canManageLocation(req.user!, locationId)) {
      res.status(403).json({ error: 'Anda tidak memiliki akses untuk lokasi ini.' });
      return;
    }
    const item = store.items.find((i) => i.kodeStok === kodeStok);
    if (!item) {
      res.status(404).json({ error: 'Kode Stok tidak ditemukan.' });
      return;
    }

    const now = new Date().toISOString();
    const requestId = extractClientRequestId(req.body);
    const offlineMeta = extractOfflineSyncMeta(req.body, now);
    const dedupId = requestId || offlineMeta.opId;
    if (isDuplicateOfflineOp(dedupId)) {
      res.status(200).json({ deduplicated: true });
      return;
    }

    const boundedDelta = Math.max(-10_000_000, Math.min(10_000_000, Number.isFinite(rawDelta) ? rawDelta : 0));
    const logEntry: OpnameLogRecord = {
      id: makeId('olog'),
      locationId: loc.id,
      locationCode: loc.code,
      locationName: loc.name,
      checkDate,
      kodeStok: item.kodeStok,
      itemName: item.name,
      action,
      delta: boundedDelta,
      totalBefore,
      totalAfter,
      spot,
      notes,
      actorId: req.user!.id,
      actorName: req.user!.displayName,
      createdAt: now,
      ...toOfflineAuditProps(offlineMeta),
    };

    store.opnameLogs.unshift(logEntry);
    if (store.opnameLogs.length > 2000) {
      store.opnameLogs = store.opnameLogs.slice(0, 2000);
    }
    markOfflineOpProcessed(dedupId);
    saveStoreAndBroadcast();
    res.status(201).json({ log: logEntry });
  });

  // --- Direct Inter-Location Transfer (NO status — immediately sent & received!) ---
  app.post('/api/transfers', requireAuth, (req: AuthenticatedRequest, res) => {
    const kodeStok = sanitizeKodeStok(req.body?.kodeStok);
    const fromLocationId = String(req.body?.fromLocationId ?? '').trim();
    const toLocationId = String(req.body?.toLocationId ?? '').trim();
    const parsedQty = parseStrictNonNegativeInt(req.body?.qty);
    const notes = String(req.body?.notes ?? '').trim().slice(0, 300);

    if (parsedQty === null || parsedQty <= 0) {
      res.status(400).json({
        error: 'Jumlah transfer harus berupa bilangan bulat lebih dari 0 (tanpa desimal).',
      });
      return;
    }
    const qty = parsedQty;

    const item = store.items.find((i) => i.kodeStok === kodeStok);
    if (!item) {
      res.status(404).json({ error: `Kode Stok "${kodeStok}" tidak ditemukan.` });
      return;
    }
    if (!fromLocationId || !toLocationId || fromLocationId === toLocationId) {
      res.status(400).json({ error: 'Lokasi asal dan lokasi tujuan harus berbeda.' });
      return;
    }
    const fromLoc = store.locations.find((l) => l.id === fromLocationId && l.active);
    const toLoc = store.locations.find((l) => l.id === toLocationId && l.active);
    if (!fromLoc || !toLoc) {
      res.status(400).json({ error: 'Lokasi asal atau tujuan tidak aktif.' });
      return;
    }
    if (!canManageLocation(req.user!, fromLocationId)) {
      res.status(403).json({
        error: 'Anda hanya dapat mengirim transfer keluar dari lokasi cabang Anda.',
      });
      return;
    }

    const now = new Date().toISOString();
    const requestId = extractClientRequestId(req.body);
    const offlineMeta = extractOfflineSyncMeta(req.body, now);
    const dedupId = requestId || offlineMeta.opId;
    if (isDuplicateOfflineOp(dedupId)) {
      res.status(200).json({ deduplicated: true });
      return;
    }
    const offlineProps = toOfflineAuditProps(offlineMeta);

    const fromLedger = findOrInitLedger(kodeStok, fromLocationId, req.user!.id, now);
    const fromAvailable = fromLedger.fisik;
    const isShortStockOverride = qty > fromAvailable;

    if (isShortStockOverride && !store.allowInsufficientStockTransfer) {
      res.status(400).json({
        error: `Stok di ${fromLoc.name} tidak mencukupi (tersedia ${fromAvailable} ${item.unit}, diminta ${qty} ${item.unit}).`,
      });
      return;
    }

    const toLedger = findOrInitLedger(kodeStok, toLocationId, req.user!.id, now);
    if (toLedger.fisik + qty > 10_000_000 || toLedger.barangMasuk + qty > 10_000_000) {
      res.status(400).json({ error: 'Jumlah stok tujuan melebihi batas maksimum (10.000.000).' });
      return;
    }
    const toAvailableBefore = toLedger.fisik;

    // Immediately deduct from origin and credit destination
    fromLedger.costingTransfer += qty;
    fromLedger.fisik = Math.max(0, fromLedger.fisik - qty);
    fromLedger.updatedBy = req.user!.id;
    fromLedger.updatedAt = now;

    toLedger.barangMasuk += qty;
    toLedger.fisik += qty;
    toLedger.updatedBy = req.user!.id;
    toLedger.updatedAt = now;

    const transferId = makeId('trf');
    const year = new Date().getFullYear();
    let transferCode = `TRF-${year}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    while (store.transfers.some((t) => t.transferCode === transferCode)) {
      transferCode = `TRF-${year}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    }
    const overrideSuffix = isShortStockOverride
      ? ` [Override stok kurang: tersedia ${fromAvailable}]`
      : '';
    const finalNotes = notes ? `${notes}${overrideSuffix}` : overrideSuffix.trim();

    const transfer: TransferRecord = {
      id: transferId,
      transferCode,
      kodeStok: item.kodeStok,
      itemName: item.name,
      fromLocationId,
      toLocationId,
      qty,
      notes: finalNotes,
      createdBy: req.user!.id,
      createdByName: req.user!.displayName,
      createdAt: now,
      ...offlineProps,
    };
    store.transfers.unshift(transfer);

    store.mutations.unshift({
      id: makeId('mut'),
      kodeStok: item.kodeStok,
      itemName: item.name,
      locationId: toLocationId,
      type: 'transfer_in',
      qtyBefore: toAvailableBefore,
      delta: qty,
      qtyAfter: toLedger.fisik,
      referenceCode: transferCode,
      transferId,
      notes: finalNotes || `Diterima langsung dari ${fromLoc.code}`,
      actorId: req.user!.id,
      actorName: req.user!.displayName,
      createdAt: now,
      ...offlineProps,
    });

    store.mutations.unshift({
      id: makeId('mut'),
      kodeStok: item.kodeStok,
      itemName: item.name,
      locationId: fromLocationId,
      type: 'transfer_out',
      qtyBefore: fromAvailable,
      delta: -qty,
      qtyAfter: fromLedger.fisik,
      referenceCode: transferCode,
      transferId,
      notes: finalNotes || `Terkirim langsung ke ${toLoc.code}`,
      actorId: req.user!.id,
      actorName: req.user!.displayName,
      createdAt: now,
      ...offlineProps,
    });

    markOfflineOpProcessed(dedupId);
    saveStoreAndBroadcast();
    res.status(201).json({ transfer });
  });

  // --- Bulk Import Based Strictly on Kode Stok (Central Admin Only) ---
  app.post('/api/import', requireAuth, requireCentralAdmin, (req: AuthenticatedRequest, res) => {
    const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
    const mode = req.body?.mode === 'add' ? 'add' : 'set';
    const targetLocationId = String(req.body?.locationId ?? '').trim();

    if (rows.length === 0) {
      res.status(400).json({ error: 'Tidak ada baris data untuk diimpor.' });
      return;
    }
    if (!store.locations.some((l) => l.id === targetLocationId && l.active)) {
      res.status(400).json({ error: 'Pilih lokasi tujuan import yang aktif.' });
      return;
    }
    if (!canManageLocation(req.user!, targetLocationId)) {
      res.status(403).json({ error: 'Anda tidak memiliki akses import untuk lokasi ini.' });
      return;
    }

    const now = new Date().toISOString();
    const requestId = extractClientRequestId(req.body);
    const offlineMeta = extractOfflineSyncMeta(req.body, now);
    const dedupId = requestId || offlineMeta.opId;
    if (isDuplicateOfflineOp(dedupId)) {
      res.status(200).json({ deduplicated: true, importedCount: 0, skippedCount: 0 });
      return;
    }

    const batchRef = `IMP-${now.slice(2, 10).replace(/-/g, '')}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    let importedCount = 0;
    let skippedCount = 0;
    let duplicateCount = 0;
    const seenInBatch = new Set<string>();
    const batchBeforeByCode = new Map<string, number>();
    const batchAfterByCode = new Map<string, number>();
    const batchNameByCode = new Map<string, string>();

    for (const raw of rows) {
      const kodeStok = sanitizeKodeStok(raw?.productCode ?? raw?.kodeStok);
      const name = String(raw?.productName ?? raw?.name ?? '').trim().slice(0, 140);
      if (kodeStok.length < 2 || name.length < 2) {
        skippedCount++;
        continue;
      }
      // Prevent duplicate Kode Stok rows in the same Excel batch from double-adding or silently overwriting
      if (seenInBatch.has(kodeStok)) {
        duplicateCount++;
        skippedCount++;
        continue;
      }

      const rawQtyVal = raw?.opnameQty ?? raw?.qty ?? 0;
      const parsedQty = parseStrictNonNegativeInt(rawQtyVal);
      if (parsedQty === null) {
        skippedCount++;
        continue;
      }
      seenInBatch.add(kodeStok);

      const category = (String(raw?.category ?? '').trim() || 'GUDANG STOCK').slice(0, 60);
      const subCategory = (String(raw?.subCategory ?? '').trim() || category).slice(0, 60);
      const unit = (String(raw?.unit ?? '').trim() || 'PCS').slice(0, 24);
      const qty = parsedQty;
      const unitPrice = raw?.unitPrice !== undefined ? clampNonNegativeInt(raw.unitPrice, 1_000_000_000) : null;

      let item = store.items.find((i) => i.kodeStok === kodeStok);
      if (!item) {
        item = {
          kodeStok,
          name,
          category,
          subCategory,
          unit,
          unitPrice: unitPrice ?? 0,
          minStock: 5,
          description: '',
          photoUrl: '',
          active: true,
          createdBy: req.user!.id,
          createdAt: now,
          updatedAt: now,
        };
        store.items.push(item);
      } else {
        item.name = name;
        item.category = category;
        item.subCategory = subCategory;
        item.unit = unit;
        if (unitPrice !== null && unitPrice > 0) item.unitPrice = unitPrice;
        item.updatedAt = now;
      }

      const ledger = findOrInitLedger(kodeStok, targetLocationId, req.user!.id, now);
      const qtyBefore = computeSaldoAkhir(ledger);
      if (!batchBeforeByCode.has(kodeStok)) {
        batchBeforeByCode.set(kodeStok, qtyBefore);
      }

      if (mode === 'add') {
        ledger.barangMasuk = Math.min(10_000_000, ledger.barangMasuk + qty);
        ledger.fisik = Math.min(10_000_000, ledger.fisik + qty);
      } else {
        // Set Opname Qty: reset period opening & physical to imported Opname Qty
        ledger.awal = qty;
        ledger.barangMasuk = 0;
        ledger.btRetur = 0;
        ledger.costingPecah = 0;
        ledger.costingRusak = 0;
        ledger.costingPemakaian = 0;
        ledger.costingTransfer = 0;
        ledger.costingLainnya = 0;
        ledger.fisik = qty;
      }
      ledger.updatedBy = req.user!.id;
      ledger.updatedAt = now;

      const qtyAfter = computeSaldoAkhir(ledger);
      batchAfterByCode.set(kodeStok, qtyAfter);
      batchNameByCode.set(kodeStok, item.name);
      importedCount++;
    }

    const uniqueCodes = Array.from(batchAfterByCode.keys());
    if (uniqueCodes.length > 0) {
      let totalQtyBefore = 0;
      let totalQtyAfter = 0;
      for (const code of uniqueCodes) {
        totalQtyBefore += batchBeforeByCode.get(code) ?? 0;
        totalQtyAfter += batchAfterByCode.get(code) ?? 0;
      }
      const totalDelta = totalQtyAfter - totalQtyBefore;
      const isSingle = uniqueCodes.length === 1;
      const sampleCodes =
        uniqueCodes.slice(0, 4).join(', ') +
        (uniqueCodes.length > 4 ? `, +${uniqueCodes.length - 4} lainnya` : '');

      store.mutations.unshift({
        id: makeId('mut'),
        kodeStok: isSingle ? uniqueCodes[0] : `BATCH (${uniqueCodes.length} item)`,
        itemName: isSingle
          ? batchNameByCode.get(uniqueCodes[0]) || uniqueCodes[0]
          : `Import Massal (${uniqueCodes.length} Kode Stok)`,
        locationId: targetLocationId,
        type: 'import',
        qtyBefore: totalQtyBefore,
        delta: totalDelta,
        qtyAfter: totalQtyAfter,
        referenceCode: batchRef,
        transferId: '',
        notes: isSingle
          ? mode === 'add'
            ? `Import tambah (+${totalDelta})`
            : `Import Opname Qty = ${totalQtyAfter}`
          : `Rekap ${uniqueCodes.length} barang (${mode === 'add' ? 'Tambah Stok' : 'Set Opname Qty'}): ${sampleCodes}`,
        actorId: req.user!.id,
        actorName: req.user!.displayName,
        createdAt: now,
        ...toOfflineAuditProps(offlineMeta),
      });
    }

    markOfflineOpProcessed(dedupId);
    saveStoreAndBroadcast();
    res.json({
      importedCount: uniqueCodes.length,
      totalRowsProcessed: importedCount,
      skippedCount,
      duplicateCount,
    });
  });

  // --- Bulk Import Master Barang Only (Central Admin Only) ---
  app.post('/api/import/master', requireAuth, requireCentralAdmin, (req: AuthenticatedRequest, res) => {
    const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
    if (rows.length === 0) {
      res.status(400).json({ error: 'Tidak ada baris data master untuk diimpor.' });
      return;
    }

    const now = new Date().toISOString();
    const requestId = extractClientRequestId(req.body);
    const offlineMeta = extractOfflineSyncMeta(req.body, now);
    const dedupId = requestId || offlineMeta.opId;
    if (isDuplicateOfflineOp(dedupId)) {
      res.status(200).json({
        deduplicated: true,
        createdCount: 0,
        updatedCount: 0,
        skippedCount: 0,
        totalMaster: store.items.length,
      });
      return;
    }

    let createdCount = 0;
    let updatedCount = 0;
    let skippedCount = 0;
    const seenInBatch = new Set<string>();

    for (const raw of rows) {
      const kodeStok = sanitizeKodeStok(raw?.productCode ?? raw?.kodeStok);
      const name = String(raw?.productName ?? raw?.name ?? '').trim().slice(0, 140);
      if (kodeStok.length < 2 || name.length < 2 || seenInBatch.has(kodeStok)) {
        skippedCount++;
        continue;
      }

      const category = (String(raw?.category ?? '').trim() || 'GUDANG STOCK').slice(0, 60);
      const subCategory = (String(raw?.subCategory ?? '').trim() || category).slice(0, 60);
      const unit = (String(raw?.unit ?? '').trim() || 'PCS').slice(0, 24);
      const unitPrice =
        raw?.unitPrice !== undefined ? clampNonNegativeInt(raw.unitPrice, 1_000_000_000) : null;
      const incomingPhoto = raw?.photoUrl ? sanitizePhotoUrl(raw.photoUrl) : '';

      let item = store.items.find((i) => i.kodeStok === kodeStok);
      if (!item) {
        item = {
          kodeStok,
          name,
          category,
          subCategory,
          unit,
          unitPrice: unitPrice ?? 0,
          minStock: 5,
          description: '',
          photoUrl: incomingPhoto,
          active: true,
          createdBy: req.user!.id,
          createdAt: now,
          updatedAt: now,
        };
        store.items.push(item);
        createdCount++;
      } else {
        item.name = name;
        item.category = category;
        item.subCategory = subCategory;
        item.unit = unit;
        if (unitPrice !== null && unitPrice > 0) item.unitPrice = unitPrice;
        if (incomingPhoto) item.photoUrl = incomingPhoto;
        item.updatedAt = now;
        updatedCount++;
      }
      seenInBatch.add(kodeStok);
    }

    markOfflineOpProcessed(dedupId);
    saveStoreAndBroadcast();
    res.json({
      createdCount,
      updatedCount,
      skippedCount,
      totalMaster: store.items.length,
    });
  });

  // --- One-time Demo Seed Matching Attached Inventory Table ---
  app.post('/api/seed', requireAuth, requireCentralAdmin, (req: AuthenticatedRequest, res) => {
    if (store.seeded || store.items.length > 0) {
      res.json({ seeded: false, message: 'Data katalog sudah tersedia.' });
      return;
    }

    const now = new Date().toISOString();
    const loc1 = store.locations[0]?.id || 'loc-1';
    const loc2 = store.locations[1]?.id || 'loc-2';

    const seedRows = [
      {
        kodeStok: 'STO1901',
        name: 'STANDING LOLLIPOP AKRILIK 18*18 CM (16 LUBANG)',
        category: 'GUDANG STOCK',
        subCategory: 'GUDANG STOCK',
        unit: 'PCS',
        unitPrice: 138000,
        awal1: 4,
        fisik1: 4,
        awal2: 2,
      },
      {
        kodeStok: 'STO1781',
        name: 'CANGKIR ESPRESSO HITAM 170 ML + PIRING ALAS',
        category: 'GUDANG STOCK',
        subCategory: 'GUDANG STOCK',
        unit: 'PCS',
        unitPrice: 1,
        awal1: 9,
        fisik1: 9,
        awal2: 6,
      },
      {
        kodeStok: 'STO1782',
        name: 'CANGKIR ESPRESSO HITAM 60 ML + PIRING ALAS',
        category: 'GUDANG STOCK',
        subCategory: 'GUDANG STOCK',
        unit: 'PCS',
        unitPrice: 1,
        awal1: 12,
        fisik1: 12,
        awal2: 8,
      },
      {
        kodeStok: 'STO1785',
        name: 'HOT PLATE BESI BULAT D-9 INCI',
        category: 'GUDANG STOCK',
        subCategory: 'GUDANG STOCK',
        unit: 'PCS',
        unitPrice: 1,
        awal1: 14,
        fisik1: 13,
        awal2: 5,
      },
      {
        kodeStok: 'STO0004',
        name: 'HOT PLATE BESI OVAL 27*18 CM',
        category: 'GUDANG STOCK',
        subCategory: 'GUDANG STOCK',
        unit: 'PCS',
        unitPrice: 1,
        awal1: 8,
        fisik1: 8,
        awal2: 4,
      },
      {
        kodeStok: 'STO0006',
        name: 'ALAS STEAMAN 18"',
        category: 'GUDANG STOCK',
        subCategory: 'GUDANG STOCK',
        unit: 'PCS',
        unitPrice: 62100,
        awal1: 6,
        fisik1: 6,
        awal2: 3,
      },
      {
        kodeStok: 'STO0010',
        name: 'ALAS STEAMAN ALUMINIUM BULAT 12 INCI',
        category: 'GUDANG STOCK',
        subCategory: 'GUDANG STOCK',
        unit: 'PCS',
        unitPrice: 41400,
        awal1: 2,
        fisik1: 1,
        awal2: 2,
      },
      {
        kodeStok: 'STO0011',
        name: 'ALAS STEAMER 17"',
        category: 'GUDANG STOCK',
        subCategory: 'GUDANG STOCK',
        unit: 'PCS',
        unitPrice: 55611,
        awal1: 0,
        fisik1: 0,
        awal2: 2,
      },
      {
        kodeStok: 'STO0428',
        name: 'ASBAK ROKOK KERAMIK PUTIH',
        category: 'Keramik',
        subCategory: 'GUDANG STOCK',
        unit: 'PCS',
        unitPrice: 17300,
        awal1: 13,
        fisik1: 13,
        awal2: 10,
      },
      {
        kodeStok: 'STO0014',
        name: 'BAKI KARET BULAT D-14 INCI',
        category: 'GUDANG STOCK',
        subCategory: 'GUDANG STOCK',
        unit: 'PCS',
        unitPrice: 63250,
        awal1: 46,
        fisik1: 46,
        awal2: 15,
      },
      {
        kodeStok: 'STO1749',
        name: 'BAKI PETAK KARET 35*55 CM',
        category: 'GUDANG STOCK',
        subCategory: 'GUDANG STOCK',
        unit: 'PCS',
        unitPrice: 81075,
        awal1: 29,
        fisik1: 29,
        awal2: 12,
      },
    ];

    for (const row of seedRows) {
      store.items.push({
        kodeStok: row.kodeStok,
        name: row.name,
        category: row.category,
        subCategory: row.subCategory,
        unit: row.unit,
        unitPrice: row.unitPrice,
        minStock: 3,
        description: '',
        photoUrl: '',
        active: true,
        createdBy: req.user!.id,
        createdAt: now,
        updatedAt: now,
      });

      const l1 = findOrInitLedger(row.kodeStok, loc1, req.user!.id, now);
      l1.awal = row.fisik1;
      l1.fisik = row.fisik1;

      const l2 = findOrInitLedger(row.kodeStok, loc2, req.user!.id, now);
      l2.awal = row.awal2;
      l2.fisik = row.awal2;
    }

    const todayStr = now.slice(0, 10);
    store.opnameSessions.unshift({
      id: `${loc1}__${todayStr}`,
      locationId: loc1,
      checkDate: todayStr,
      entries: seedRows.map((row) => ({
        kodeStok: row.kodeStok,
        fisikAwal: row.awal1,
        fisikSesudah: row.fisik1,
        notes: row.awal1 !== row.fisik1 ? 'Selisih saat pengecekan fisik' : '',
      })),
      notes: 'Contoh hasil pengecekan awal',
      updatedBy: req.user!.id,
      updatedByName: req.user!.displayName,
      updatedAt: now,
    });

    store.seeded = true;
    saveStoreAndBroadcast();
    res.json({
      seeded: true,
      message: `Berhasil memuat ${seedRows.length} data contoh inventory.`,
    });
  });

  // Always return JSON 404 for unmatched /api/* routes instead of falling through to SPA HTML
  app.all('/api/*', (req, res) => {
    res.status(404).json({
      error: `Endpoint API tidak ditemukan: ${req.method} ${req.originalUrl}`,
    });
  });

  // Global JSON error handler for /api/* so Express never returns HTML or raw error objects
  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (!req.path.startsWith('/api')) {
      next(err);
      return;
    }
    const status =
      typeof err === 'object' &&
      err !== null &&
      'status' in err &&
      typeof (err as { status?: unknown }).status === 'number'
        ? (err as { status: number }).status
        : 500;
    const isSyntaxError =
      err instanceof SyntaxError && status >= 400 && status < 500;
    console.error('[API Error]', req.method, req.originalUrl, err);
    res.status(status >= 400 && status < 600 ? status : 500).json({
      error: isSyntaxError
        ? 'Format data permintaan tidak valid (JSON).'
        : 'Terjadi gangguan pada server saat memproses permintaan. Silakan coba lagi.',
    });
  });

  // --- Frontend Serving (Vite dev middleware or static dist) ---
  const distDir = path.resolve(process.cwd(), 'dist');
  const distIndex = path.join(distDir, 'index.html');
  const isProduction =
    process.env.NODE_ENV === 'production' ||
    (process.env.npm_lifecycle_event === 'start' && fs.existsSync(distIndex));

  if (isProduction) {
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(distIndex);
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(
      `StokLintas server running on http://0.0.0.0:${PORT} (${isProduction ? 'production' : 'development'})`
    );
  });
}

void startServer();
