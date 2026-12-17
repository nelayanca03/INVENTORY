import {
  canUserAccessLocation,
  computeSaldoAkhir,
  getUserAllowedLocationIds,
  sanitizeKodeStok,
  sanitizeLocationCode,
  sanitizeLocationSections,
  type AppSnapshot,
  type InventoryItem,
  type LocationDoc,
  type MutationType,
  type OpnameEntry,
  type OpnameLogAction,
  type OpnameLogEntry,
  type OpnameSession,
  type StockLedger,
  type StockMutation,
  type StockTransfer,
  type UserProfile,
  type UserRole,
} from '../types';
import { withCatalogPhoto } from './catalogPhotos';

interface StoredLocalUser extends UserProfile {
  passwordSalt: string;
  passwordHash: string;
}

interface LocalStoreData {
  seeded: boolean;
  periodLabel: string;
  allowInsufficientStockTransfer: boolean;
  masterDeletePasswordSalt?: string;
  masterDeletePasswordHash?: string;
  processedOfflineOpIds?: string[];
  users: StoredLocalUser[];
  locations: LocationDoc[];
  items: InventoryItem[];
  stockLevels: StockLedger[];
  opnameSessions: OpnameSession[];
  opnameLogs: OpnameLogEntry[];
  transfers: StockTransfer[];
  mutations: StockMutation[];
}

export interface LocalApiResult {
  status: number;
  body: Record<string, unknown>;
}

const DB_NAME = 'stoklintas-standalone-v1';
const DB_VERSION = 1;
const STATE_STORE = 'state';
const STATE_KEY = 'store';

const PHOTO_DB_NAME = 'stoklintas-photos';
const PHOTO_STORE_NAME = 'photos';
const PHOTO_DB_VERSION = 1;

const VALID_ROLES: UserRole[] = ['central_admin', 'branch_admin', 'branch_staff'];

// Active sessions stay strictly in JS memory (never localStorage or sessionStorage)
const activeSessions = new Map<string, { userId: string; exp: number }>();
const SESSION_TTL_MS = 1000 * 60 * 60 * 12;

const syncListeners = new Set<() => void>();
let syncChannel: BroadcastChannel | null = null;

function ensureSyncChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === 'undefined') return null;
  if (!syncChannel) {
    syncChannel = new BroadcastChannel('stoklintas-local-sync');
    syncChannel.onmessage = () => {
      cachedStore = null;
      for (const listener of syncListeners) {
        listener();
      }
    };
  }
  return syncChannel;
}

export function subscribeLocalSync(onSync: () => void): () => void {
  ensureSyncChannel();
  syncListeners.add(onSync);
  return () => {
    syncListeners.delete(onSync);
  };
}

function notifyLocalSync(): void {
  for (const listener of syncListeners) {
    listener();
  }
  try {
    ensureSyncChannel()?.postMessage({ type: 'sync', ts: Date.now() });
  } catch {
    // ignore BroadcastChannel errors in restricted contexts
  }
}

function sanitizeUserId(raw: unknown): string {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '')
    .slice(0, 40);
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

function clampNonNegativeInt(raw: unknown, max = 10_000_000): number {
  const n = Math.round(Number(raw ?? 0));
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(max, n);
}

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

function extractClientRequestId(rawBody: Record<string, unknown>): string | undefined {
  const meta = rawBody._offlineMeta as { opId?: unknown } | undefined;
  const raw = rawBody._clientRequestId ?? meta?.opId;
  if (typeof raw !== 'string') return undefined;
  const clean = raw
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 64);
  return clean || undefined;
}

function randomHex(bytes: number): string {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

function makeId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${randomHex(3)}`;
}

interface OfflineSyncFields {
  opId?: string;
  syncedFromOffline?: boolean;
  offlineRecordedAt?: string;
  syncDelaySeconds?: number;
}

function extractOfflineSyncMeta(rawBody: Record<string, unknown>, nowIso: string): OfflineSyncFields {
  const meta = rawBody._offlineMeta;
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

function isDuplicateOfflineOpLocal(store: LocalStoreData, opId?: string): boolean {
  if (!opId) return false;
  return Boolean(store.processedOfflineOpIds?.includes(opId));
}

function markOfflineOpProcessedLocal(store: LocalStoreData, opId?: string): void {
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

async function hashPasswordWeb(
  password: string,
  existingSalt?: string
): Promise<{ salt: string; hash: string }> {
  const salt = existingSalt || randomHex(16);
  const enc = new TextEncoder();

  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const keyMaterial = await crypto.subtle.importKey(
      'raw',
      enc.encode(password),
      { name: 'PBKDF2' },
      false,
      ['deriveBits']
    );
    const derivedBits = await crypto.subtle.deriveBits(
      {
        name: 'PBKDF2',
        salt: enc.encode(salt),
        iterations: 100_000,
        hash: 'SHA-256',
      },
      keyMaterial,
      256
    );
    const hash = Array.from(new Uint8Array(derivedBits), (b) =>
      b.toString(16).padStart(2, '0')
    ).join('');
    return { salt, hash };
  }

  // Fallback for non-secure HTTP local testing if WebCrypto subtle is unavailable
  let acc = 2166136261;
  const input = `${salt}:${password}`;
  for (let i = 0; i < input.length; i++) {
    acc ^= input.charCodeAt(i);
    acc = Math.imul(acc, 16777619);
  }
  return { salt, hash: (acc >>> 0).toString(16).padStart(8, '0') };
}

async function verifyPasswordWeb(
  password: string,
  salt: string,
  expectedHash: string
): Promise<boolean> {
  const { hash } = await hashPasswordWeb(password, salt);
  if (hash.length !== expectedHash.length) return false;
  let diff = 0;
  for (let i = 0; i < hash.length; i++) {
    diff |= hash.charCodeAt(i) ^ expectedHash.charCodeAt(i);
  }
  return diff === 0;
}

function toPublicUser(u: StoredLocalUser): UserProfile {
  const allowedLocationIds = getUserAllowedLocationIds(u);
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

function createSessionToken(userId: string): string {
  const token = `local_${randomHex(24)}`;
  activeSessions.set(token, { userId, exp: Date.now() + SESSION_TTL_MS });
  return token;
}

function resolveSessionUser(store: LocalStoreData, token: string | null): UserProfile | null {
  if (!token) return null;
  const sess = activeSessions.get(token);
  if (!sess || sess.exp < Date.now()) {
    if (sess) activeSessions.delete(token);
    return null;
  }
  const found = store.users.find((u) => u.id === sess.userId && u.active);
  return found ? toPublicUser(found) : null;
}

function canManageLocation(user: UserProfile, locationId: string): boolean {
  return canUserAccessLocation(user, locationId);
}

function createDefaultStore(): LocalStoreData {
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

function deduplicateMasterItems(items: InventoryItem[]): InventoryItem[] {
  const byCode = new Map<string, InventoryItem>();
  for (const raw of items) {
    const kodeStok = sanitizeKodeStok(String(raw?.kodeStok ?? ''));
    if (!kodeStok) continue;
    const normalized: InventoryItem = { ...raw, kodeStok };
    const existing = byCode.get(kodeStok);
    if (!existing) {
      byCode.set(kodeStok, normalized);
      continue;
    }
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

function deduplicateStockLevels(levels: StockLedger[]): StockLedger[] {
  const byKey = new Map<string, StockLedger>();
  for (const raw of levels) {
    const kodeStok = sanitizeKodeStok(String(raw?.kodeStok ?? ''));
    const locationId = String(raw?.locationId ?? '').trim();
    if (!kodeStok || !locationId) continue;
    const key = `${kodeStok}__${locationId}`;
    const normalized: StockLedger = {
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

function openStateDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STATE_STORE)) {
        db.createObjectStore(STATE_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

let cachedStore: LocalStoreData | null = null;

async function loadLocalStore(): Promise<LocalStoreData> {
  if (cachedStore) return cachedStore;
  const fallback = createDefaultStore();
  try {
    const db = await openStateDb();
    const raw = await new Promise<Partial<LocalStoreData> | null>((resolve, reject) => {
      const tx = db.transaction(STATE_STORE, 'readonly');
      const req = tx.objectStore(STATE_STORE).get(STATE_KEY);
      req.onsuccess = () => resolve((req.result as Partial<LocalStoreData>) || null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    if (raw) {
      cachedStore = {
        seeded: Boolean(raw.seeded),
        periodLabel: typeof raw.periodLabel === 'string' ? raw.periodLabel : fallback.periodLabel,
        allowInsufficientStockTransfer: Boolean(raw.allowInsufficientStockTransfer),
        masterDeletePasswordSalt:
          typeof raw.masterDeletePasswordSalt === 'string' ? raw.masterDeletePasswordSalt : '',
        masterDeletePasswordHash:
          typeof raw.masterDeletePasswordHash === 'string' ? raw.masterDeletePasswordHash : '',
        processedOfflineOpIds: Array.isArray(raw.processedOfflineOpIds)
          ? raw.processedOfflineOpIds.filter((id): id is string => typeof id === 'string').slice(-2000)
          : [],
        users: Array.isArray(raw.users) ? raw.users : [],
        locations:
          Array.isArray(raw.locations) && raw.locations.length > 0
            ? raw.locations
            : fallback.locations,
        items: deduplicateMasterItems(Array.isArray(raw.items) ? raw.items : []),
        stockLevels: deduplicateStockLevels(Array.isArray(raw.stockLevels) ? raw.stockLevels : []),
        opnameSessions: Array.isArray(raw.opnameSessions) ? raw.opnameSessions : [],
        opnameLogs: Array.isArray(raw.opnameLogs) ? raw.opnameLogs : [],
        transfers: Array.isArray(raw.transfers) ? raw.transfers : [],
        mutations: Array.isArray(raw.mutations) ? raw.mutations : [],
      };
      return cachedStore;
    }
  } catch {
    // IndexedDB unavailable — keep in-memory store
  }
  cachedStore = fallback;
  return cachedStore;
}

async function saveLocalStore(store: LocalStoreData): Promise<void> {
  store.items = deduplicateMasterItems(store.items);
  store.stockLevels = deduplicateStockLevels(store.stockLevels);
  cachedStore = store;
  try {
    const db = await openStateDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STATE_STORE, 'readwrite');
      tx.objectStore(STATE_STORE).put(store, STATE_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // ignore storage quota errors
  }
  notifyLocalSync();
}

async function savePhotoDataUrlToIndexedDb(dataUrl: string): Promise<string> {
  const photoId = `ph-${Date.now().toString(36)}-${randomHex(3)}`;
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(PHOTO_DB_NAME, PHOTO_DB_VERSION);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains(PHOTO_STORE_NAME)) {
        d.createObjectStore(PHOTO_STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(PHOTO_STORE_NAME, 'readwrite');
    tx.objectStore(PHOTO_STORE_NAME).put(dataUrl, photoId);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
  return `local://${photoId}`;
}

function findOrInitLedger(
  store: LocalStoreData,
  kodeStok: string,
  locationId: string,
  actorId: string,
  now: string
): StockLedger {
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

function hasAnyAdmin(store: LocalStoreData): boolean {
  return store.users.some((u) => u.role === 'central_admin' && u.active);
}

// Serialize all write requests in standalone mode so concurrent inputs never overwrite each other
let writeMutexTail: Promise<void> = Promise.resolve();

function withLocalWriteLock<T>(task: () => Promise<T>): Promise<T> {
  const result = writeMutexTail.then(task, task);
  writeMutexTail = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

export async function handleLocalApiRequest(
  endpoint: string,
  method: string,
  body: Record<string, unknown> | undefined,
  token: string | null
): Promise<LocalApiResult> {
  if (method !== 'GET' && method !== 'HEAD') {
    return withLocalWriteLock(() => executeLocalApiRequest(endpoint, method, body, token));
  }
  return executeLocalApiRequest(endpoint, method, body, token);
}

async function executeLocalApiRequest(
  endpoint: string,
  method: string,
  body: Record<string, unknown> | undefined,
  token: string | null
): Promise<LocalApiResult> {
  const store = await loadLocalStore();
  const payload = body || {};
  const cleanPath = endpoint.split('?')[0];

  // --- Auth Status ---
  if (method === 'GET' && cleanPath === '/api/auth/status') {
    return {
      status: 200,
      body: {
        setupRequired: !hasAnyAdmin(store),
        envAdminConfigured: false,
      },
    };
  }

  // --- First-Run Admin Setup ---
  if (method === 'POST' && cleanPath === '/api/auth/setup-admin') {
    if (hasAnyAdmin(store)) {
      return {
        status: 409,
        body: {
          error: 'Akun Admin Pusat sudah terdaftar. Silakan masuk menggunakan ID dan password.',
        },
      };
    }

    const userId = sanitizeUserId(payload.id);
    const displayName = String(payload.displayName ?? '').trim().slice(0, 100);
    const password = String(payload.password ?? '');

    if (userId.length < 3) {
      return {
        status: 400,
        body: { error: 'ID Login minimal 3 karakter (huruf, angka, titik, atau strip).' },
      };
    }
    if (displayName.length < 2) {
      return { status: 400, body: { error: 'Nama lengkap minimal 2 karakter.' } };
    }
    if (password.length < 6) {
      return { status: 400, body: { error: 'Password minimal 6 karakter.' } };
    }

    const now = new Date().toISOString();
    const { salt, hash } = await hashPasswordWeb(password);
    const adminUser: StoredLocalUser = {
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
    await saveLocalStore(store);

    const newToken = createSessionToken(adminUser.id);
    return { status: 201, body: { token: newToken, user: toPublicUser(adminUser) } };
  }

  // --- Login ---
  if (method === 'POST' && cleanPath === '/api/auth/login') {
    const userId = sanitizeUserId(payload.id);
    const password = String(payload.password ?? '');

    if (!userId || !password) {
      return { status: 400, body: { error: 'ID dan password wajib diisi.' } };
    }

    if (!hasAnyAdmin(store)) {
      return {
        status: 409,
        body: {
          error:
            'Belum ada akun Admin Pusat yang terdaftar. Silakan buat akun Admin Pusat terlebih dahulu.',
          setupRequired: true,
        },
      };
    }

    const found = store.users.find((u) => u.id === userId);
    if (!found || !found.active) {
      return {
        status: 401,
        body: { error: 'ID atau password salah, atau akun sedang dinonaktifkan.' },
      };
    }

    const valid = await verifyPasswordWeb(password, found.passwordSalt, found.passwordHash);
    if (!valid) {
      return { status: 401, body: { error: 'ID atau password salah.' } };
    }

    const newToken = createSessionToken(found.id);
    return { status: 200, body: { token: newToken, user: toPublicUser(found) } };
  }

  // --- Protected Routes ---
  const user = resolveSessionUser(store, token);
  if (!user) {
    return { status: 401, body: { error: 'Sesi tidak valid. Silakan masuk kembali.' } };
  }

  if (method === 'GET' && cleanPath === '/api/auth/me') {
    return { status: 200, body: { user } };
  }

  if (method === 'GET' && cleanPath === '/api/snapshot') {
    const isAdmin = user.role === 'central_admin';
    const snap: AppSnapshot = {
      seeded: store.seeded,
      periodLabel: store.periodLabel,
      allowInsufficientStockTransfer: Boolean(store.allowInsufficientStockTransfer),
      hasCustomMasterDeletePassword: Boolean(
        store.masterDeletePasswordSalt && store.masterDeletePasswordHash
      ),
      currentUser: user,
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
    };
    return { status: 200, body: snap as unknown as Record<string, unknown> };
  }

  // --- Users (Central Admin Only) ---
  if (method === 'POST' && cleanPath === '/api/users') {
    if (user.role !== 'central_admin') {
      return {
        status: 403,
        body: { error: 'Hanya Admin Pusat yang memiliki akses ke tindakan ini.' },
      };
    }
    const userId = sanitizeUserId(payload.id);
    const displayName = String(payload.displayName ?? '').trim().slice(0, 100);
    const password = String(payload.password ?? '');
    const role = payload.role as UserRole;

    if (userId.length < 3) return { status: 400, body: { error: 'ID akun minimal 3 karakter.' } };
    if (store.users.some((u) => u.id === userId)) {
      return { status: 409, body: { error: `ID akun "${userId}" sudah digunakan.` } };
    }
    if (displayName.length < 2) {
      return { status: 400, body: { error: 'Nama pengguna minimal 2 karakter.' } };
    }
    if (password.length < 6) {
      return { status: 400, body: { error: 'Password minimal 6 karakter.' } };
    }
    if (!VALID_ROLES.includes(role)) {
      return { status: 400, body: { error: 'Level akses tidak valid.' } };
    }

    const validLocIds = new Set(store.locations.map((l) => l.id));
    let allowedLocationIds: string[] = [];
    if (role !== 'central_admin') {
      if (Array.isArray(payload.allowedLocationIds)) {
        const seen = new Set<string>();
        for (const rawId of payload.allowedLocationIds as unknown[]) {
          const clean = String(rawId ?? '').trim().slice(0, 64);
          if (clean && validLocIds.has(clean) && !seen.has(clean)) {
            seen.add(clean);
            allowedLocationIds.push(clean);
          }
        }
      } else if (typeof payload.branchId === 'string' && payload.branchId.trim()) {
        const clean = payload.branchId.trim().slice(0, 64);
        if (validLocIds.has(clean)) allowedLocationIds = [clean];
      }
    }
    const branchId = allowedLocationIds[0] || '';

    const now = new Date().toISOString();
    const { salt, hash } = await hashPasswordWeb(password);
    const created: StoredLocalUser = {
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
    await saveLocalStore(store);
    return { status: 201, body: { user: toPublicUser(created) } };
  }

  const userPatchMatch = /^\/api\/users\/([^/]+)$/.exec(cleanPath);
  if (method === 'PATCH' && userPatchMatch) {
    if (user.role !== 'central_admin') {
      return {
        status: 403,
        body: { error: 'Hanya Admin Pusat yang memiliki akses ke tindakan ini.' },
      };
    }
    const targetId = sanitizeUserId(decodeURIComponent(userPatchMatch[1]));
    const target = store.users.find((u) => u.id === targetId);
    if (!target) return { status: 404, body: { error: 'Akun tidak ditemukan.' } };

    const nextDisplayName =
      payload.displayName !== undefined
        ? String(payload.displayName).trim().slice(0, 100)
        : target.displayName;
    const nextRole = payload.role !== undefined ? (payload.role as UserRole) : target.role;
    const nextActive = typeof payload.active === 'boolean' ? payload.active : target.active;
    const nextPassword =
      typeof payload.password === 'string' && payload.password.length > 0 ? payload.password : null;

    if (!VALID_ROLES.includes(nextRole)) {
      return { status: 400, body: { error: 'Level akses tidak valid.' } };
    }
    if (target.id === user.id && (!nextActive || nextRole !== 'central_admin')) {
      return {
        status: 400,
        body: {
          error: 'Anda tidak dapat menurunkan atau menonaktifkan akun Admin Anda sendiri.',
        },
      };
    }
    if (nextPassword && nextPassword.length < 6) {
      return { status: 400, body: { error: 'Password baru minimal 6 karakter.' } };
    }

    const validLocIds = new Set(store.locations.map((l) => l.id));
    let nextAllowedLocationIds: string[] = [];
    if (nextRole !== 'central_admin') {
      if (Array.isArray(payload.allowedLocationIds)) {
        const seen = new Set<string>();
        for (const rawId of payload.allowedLocationIds as unknown[]) {
          const clean = String(rawId ?? '').trim().slice(0, 64);
          if (clean && validLocIds.has(clean) && !seen.has(clean)) {
            seen.add(clean);
            nextAllowedLocationIds.push(clean);
          }
        }
      } else if (payload.branchId !== undefined) {
        const clean = String(payload.branchId ?? '').trim().slice(0, 64);
        nextAllowedLocationIds = clean && validLocIds.has(clean) ? [clean] : [];
      } else {
        nextAllowedLocationIds = getUserAllowedLocationIds(target).filter((id) =>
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
      const { salt, hash } = await hashPasswordWeb(nextPassword);
      target.passwordSalt = salt;
      target.passwordHash = hash;
    }
    target.updatedAt = new Date().toISOString();
    await saveLocalStore(store);
    return { status: 200, body: { user: toPublicUser(target) } };
  }

  // --- Settings ---
  if (method === 'PATCH' && cleanPath === '/api/settings/period') {
    if (user.role !== 'central_admin') {
      return {
        status: 403,
        body: { error: 'Hanya Admin Pusat yang memiliki akses ke tindakan ini.' },
      };
    }
    const label = String(payload.periodLabel ?? '').trim().slice(0, 60);
    if (!label) return { status: 400, body: { error: 'Label periode tidak boleh kosong.' } };
    store.periodLabel = label;
    await saveLocalStore(store);
    return { status: 200, body: { periodLabel: store.periodLabel } };
  }

  if (method === 'PATCH' && cleanPath === '/api/settings/transfer-policy') {
    if (user.role !== 'central_admin') {
      return {
        status: 403,
        body: { error: 'Hanya Admin Pusat yang memiliki akses ke tindakan ini.' },
      };
    }
    if (typeof payload.allowInsufficientStockTransfer !== 'boolean') {
      return {
        status: 400,
        body: { error: 'Nilai pengaturan transfer harus berupa boolean (true/false).' },
      };
    }
    store.allowInsufficientStockTransfer = payload.allowInsufficientStockTransfer;
    await saveLocalStore(store);
    return {
      status: 200,
      body: { allowInsufficientStockTransfer: store.allowInsufficientStockTransfer },
    };
  }

  if (method === 'PATCH' && cleanPath === '/api/settings/master-delete-password') {
    if (user.role !== 'central_admin') {
      return {
        status: 403,
        body: { error: 'Hanya Admin Pusat yang memiliki akses ke tindakan ini.' },
      };
    }
    const currentAdminPassword = String(payload.currentAdminPassword ?? '');
    const clearCustom = Boolean(payload.clear);
    const newPassword = String(payload.newPassword ?? '');

    const adminRecord = store.users.find((u) => u.id === user.id);
    const validAdmin =
      Boolean(adminRecord && currentAdminPassword) &&
      (await verifyPasswordWeb(
        currentAdminPassword,
        adminRecord!.passwordSalt,
        adminRecord!.passwordHash
      ));
    if (!validAdmin) {
      return {
        status: 403,
        body: { error: 'Password login Admin Pusat salah. Verifikasi gagal.' },
      };
    }

    if (clearCustom) {
      store.masterDeletePasswordSalt = '';
      store.masterDeletePasswordHash = '';
      await saveLocalStore(store);
      return { status: 200, body: { hasCustomMasterDeletePassword: false } };
    }

    if (newPassword.length < 6) {
      return { status: 400, body: { error: 'Password hapus Master Data minimal 6 karakter.' } };
    }

    const { salt, hash } = await hashPasswordWeb(newPassword);
    store.masterDeletePasswordSalt = salt;
    store.masterDeletePasswordHash = hash;
    await saveLocalStore(store);
    return { status: 200, body: { hasCustomMasterDeletePassword: true } };
  }

  // --- Locations ---
  if (method === 'POST' && cleanPath === '/api/locations') {
    if (user.role !== 'central_admin') {
      return {
        status: 403,
        body: { error: 'Hanya Admin Pusat yang memiliki akses ke tindakan ini.' },
      };
    }
    const code = sanitizeLocationCode(String(payload.code ?? ''));
    const name = String(payload.name ?? '').trim().slice(0, 100);
    const city = String(payload.city ?? '').trim().slice(0, 80);
    const address = String(payload.address ?? '').trim().slice(0, 250);
    const sections = sanitizeLocationSections(payload.sections);

    if (code.length < 2) return { status: 400, body: { error: 'Kode lokasi minimal 2 karakter.' } };
    if (store.locations.some((l) => l.code === code)) {
      return { status: 409, body: { error: `Kode lokasi "${code}" sudah terdaftar.` } };
    }
    if (name.length < 2) return { status: 400, body: { error: 'Nama lokasi minimal 2 karakter.' } };

    const now = new Date().toISOString();
    const loc: LocationDoc = {
      id: makeId('loc'),
      code,
      name,
      city,
      address,
      sections,
      active: true,
      createdBy: user.id,
      createdAt: now,
      updatedAt: now,
    };
    store.locations.push(loc);
    await saveLocalStore(store);
    return { status: 201, body: { location: loc } };
  }

  const locDeleteMatch = /^\/api\/locations\/([^/]+)\/delete$/.exec(cleanPath);
  if (method === 'POST' && locDeleteMatch) {
    if (user.role !== 'central_admin') {
      return {
        status: 403,
        body: { error: 'Hanya Admin Pusat yang memiliki akses ke tindakan ini.' },
      };
    }
    const locId = decodeURIComponent(locDeleteMatch[1]).trim();
    const target = store.locations.find((l) => l.id === locId);
    if (!target) return { status: 404, body: { error: 'Lokasi tidak ditemukan.' } };
    if (store.locations.length <= 1) {
      return {
        status: 400,
        body: { error: 'Tidak dapat menghapus lokasi terakhir. Minimal harus tersisa 1 lokasi.' },
      };
    }

    const remainingLocations = store.locations.filter((l) => l.id !== locId);
    const now = new Date().toISOString();
    let affectedUsersCount = 0;
    for (const u of store.users) {
      if (u.role !== 'central_admin') {
        const currentAllowed = getUserAllowedLocationIds(u);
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
    await saveLocalStore(store);
    return {
      status: 200,
      body: {
        deletedLocationId: locId,
        deletedLocationName: target.name,
        deletedStockCount,
        reassignedUsersCount: affectedUsersCount,
        fallbackLocationName: '',
      },
    };
  }

  const locPatchMatch = /^\/api\/locations\/([^/]+)$/.exec(cleanPath);
  if (method === 'PATCH' && locPatchMatch) {
    if (user.role !== 'central_admin') {
      return {
        status: 403,
        body: { error: 'Hanya Admin Pusat yang memiliki akses ke tindakan ini.' },
      };
    }
    const locId = decodeURIComponent(locPatchMatch[1]);
    const loc = store.locations.find((l) => l.id === locId);
    if (!loc) return { status: 404, body: { error: 'Lokasi tidak ditemukan.' } };
    if (typeof payload.active === 'boolean') loc.active = payload.active;
    if (typeof payload.name === 'string' && payload.name.trim().length >= 2) {
      loc.name = payload.name.trim().slice(0, 100);
    }
    if (typeof payload.city === 'string') loc.city = payload.city.trim().slice(0, 80);
    if (typeof payload.address === 'string') loc.address = payload.address.trim().slice(0, 250);
    if (payload.sections !== undefined) {
      loc.sections = sanitizeLocationSections(payload.sections);
    }
    loc.updatedAt = new Date().toISOString();
    await saveLocalStore(store);
    return {
      status: 200,
      body: { location: { ...loc, sections: Array.isArray(loc.sections) ? loc.sections : [] } },
    };
  }

  // --- Master Items ---
  if (method === 'POST' && cleanPath === '/api/items') {
    const kodeStok = sanitizeKodeStok(String(payload.kodeStok ?? ''));
    const name = String(payload.name ?? '').trim().slice(0, 140);
    const category = (String(payload.category ?? '').trim() || 'GUDANG STOCK').slice(0, 60);
    const subCategory = (String(payload.subCategory ?? '').trim() || category).slice(0, 60);
    const unit = (String(payload.unit ?? '').trim() || 'PCS').slice(0, 24);
    const unitPrice = clampNonNegativeInt(payload.unitPrice, 1_000_000_000);
    const minStock = clampNonNegativeInt(payload.minStock, 1_000_000);
    const description = String(payload.description ?? '').trim().slice(0, 400);
    const photoUrl = sanitizePhotoUrl(payload.photoUrl);
    const initialStocks = Array.isArray(payload.initialStocks)
      ? (payload.initialStocks as { locationId?: string; qty?: number; section?: string }[])
      : [];

    if (kodeStok.length < 2) return { status: 400, body: { error: 'Kode Stok minimal 2 karakter.' } };
    if (store.items.some((i) => i.kodeStok === kodeStok)) {
      return { status: 409, body: { error: `Kode Stok "${kodeStok}" sudah terdaftar.` } };
    }
    if (name.length < 2) return { status: 400, body: { error: 'Nama item minimal 2 karakter.' } };

    const now = new Date().toISOString();
    const requestId = extractClientRequestId(payload);
    const offlineMeta = extractOfflineSyncMeta(payload, now);
    const dedupId = requestId || offlineMeta.opId;
    if (isDuplicateOfflineOpLocal(store, dedupId)) {
      return { status: 200, body: { deduplicated: true } };
    }

    const initialByLoc = new Map<string, { qty: number; section: string }>();
    for (const entry of initialStocks) {
      const locId = String(entry.locationId ?? '').trim();
      if (!locId) continue;
      if (entry.qty === undefined || entry.qty === null || entry.qty === 0 || String(entry.qty) === '' || String(entry.qty) === '0') {
        continue;
      }
      const parsedQty = parseStrictNonNegativeInt(entry.qty);
      if (parsedQty === null) {
        return {
          status: 400,
          body: { error: 'Stok awal harus berupa bilangan bulat >= 0 (tanpa desimal).' },
        };
      }
      if (parsedQty > 0 && !initialByLoc.has(locId)) {
        const section = String(entry.section ?? '').trim().slice(0, 60);
        initialByLoc.set(locId, { qty: parsedQty, section });
      }
    }

    const item: InventoryItem = {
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
      createdBy: user.id,
      createdAt: now,
      updatedAt: now,
    };
    store.items.push(item);

    for (const [locId, { qty, section }] of initialByLoc.entries()) {
      if (!store.locations.some((l) => l.id === locId)) continue;
      if (!canManageLocation(user, locId)) continue;

      const ledger = findOrInitLedger(store, kodeStok, locId, user.id, now);
      ledger.awal = qty;
      ledger.fisik = qty;
      ledger.updatedBy = user.id;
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
        actorId: user.id,
        actorName: user.displayName,
        createdAt: now,
        ...toOfflineAuditProps(offlineMeta),
      });
    }

    markOfflineOpProcessedLocal(store, dedupId);
    await saveLocalStore(store);
    return { status: 201, body: { item } };
  }

  const verifyDeletePasswordLocal = async (
    suppliedPassword: string
  ): Promise<{ ok: boolean; error?: string }> => {
    if (!suppliedPassword) {
      return {
        ok: false,
        error: 'Masukkan password konfirmasi untuk menghapus data Master / inventory.',
      };
    }
    if (store.masterDeletePasswordSalt && store.masterDeletePasswordHash) {
      const valid = await verifyPasswordWeb(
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
    const userRecord = store.users.find((u) => u.id === user.id);
    const validUser =
      Boolean(userRecord) &&
      (await verifyPasswordWeb(
        suppliedPassword,
        userRecord!.passwordSalt,
        userRecord!.passwordHash
      ));
    if (!validUser) {
      return {
        ok: false,
        error: 'Password konfirmasi salah. Masukkan password akun Anda untuk melanjutkan hapus.',
      };
    }
    return { ok: true };
  };

  const itemDeleteMatch = /^\/api\/items\/([^/]+)\/delete$/.exec(cleanPath);
  if (method === 'POST' && itemDeleteMatch) {
    if (user.role === 'branch_staff') {
      return { status: 403, body: { error: 'Staf Cabang tidak memiliki izin untuk menghapus item.' } };
    }
    const pwCheck = await verifyDeletePasswordLocal(String(payload.password ?? ''));
    if (!pwCheck.ok) {
      return { status: 403, body: { error: pwCheck.error } };
    }
    const kodeStok = sanitizeKodeStok(decodeURIComponent(itemDeleteMatch[1]));
    const item = store.items.find((i) => i.kodeStok === kodeStok);
    if (!item) return { status: 404, body: { error: `Kode Stok "${kodeStok}" tidak ditemukan.` } };

    const scope = payload.scope === 'all' ? 'all' : 'locations';
    if (scope === 'all') {
      if (user.role !== 'central_admin') {
        return {
          status: 403,
          body: {
            error: 'Hanya Admin Pusat yang dapat menghapus barang secara permanen dari Master.',
          },
        };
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
      await saveLocalStore(store);
      return { status: 200, body: { removedFromMaster: true, kodeStok } };
    }

    const rawLocIds: unknown[] = Array.isArray(payload.locationIds) ? payload.locationIds : [];
    const locationIds = Array.from(
      new Set<string>(rawLocIds.map((v) => String(v ?? '').trim()).filter(Boolean))
    );
    if (locationIds.length === 0) {
      return { status: 400, body: { error: 'Pilih minimal satu lokasi.' } };
    }
    for (const locId of locationIds) {
      if (!canManageLocation(user, locId)) {
        return {
          status: 403,
          body: { error: 'Anda tidak memiliki akses menghapus data di lokasi tersebut.' },
        };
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
    if (!stillExistsElsewhere && payload.cleanIfOrphan !== false) {
      store.items = store.items.filter((i) => i.kodeStok !== kodeStok);
      removedFromMaster = true;
      if (store.items.length === 0) store.seeded = false;
    }

    await saveLocalStore(store);
    return { status: 200, body: { removedFromMaster, kodeStok } };
  }

  const itemPatchMatch = /^\/api\/items\/([^/]+)$/.exec(cleanPath);
  if (method === 'PATCH' && itemPatchMatch) {
    const kodeStok = sanitizeKodeStok(decodeURIComponent(itemPatchMatch[1]));
    const item = store.items.find((i) => i.kodeStok === kodeStok);
    if (!item) return { status: 404, body: { error: `Kode Stok "${kodeStok}" tidak ditemukan.` } };

    if (user.role === 'branch_staff') {
      if (typeof payload.description === 'string') {
        item.description = payload.description.trim().slice(0, 400);
      }
      if (typeof payload.photoUrl === 'string') {
        item.photoUrl = sanitizePhotoUrl(payload.photoUrl);
      }
    } else {
      if (typeof payload.name === 'string' && payload.name.trim().length >= 2) {
        item.name = payload.name.trim().slice(0, 140);
      }
      if (typeof payload.category === 'string' && payload.category.trim()) {
        item.category = payload.category.trim().slice(0, 60);
      }
      if (typeof payload.subCategory === 'string' && payload.subCategory.trim()) {
        item.subCategory = payload.subCategory.trim().slice(0, 60);
      }
      if (typeof payload.unit === 'string' && payload.unit.trim()) {
        item.unit = payload.unit.trim().slice(0, 24);
      }
      if (payload.unitPrice !== undefined) {
        item.unitPrice = clampNonNegativeInt(payload.unitPrice, 1_000_000_000);
      }
      if (payload.minStock !== undefined) {
        item.minStock = clampNonNegativeInt(payload.minStock, 1_000_000);
      }
      if (typeof payload.description === 'string') {
        item.description = payload.description.trim().slice(0, 400);
      }
      if (typeof payload.photoUrl === 'string') {
        item.photoUrl = sanitizePhotoUrl(payload.photoUrl);
      }
    }
    item.updatedAt = new Date().toISOString();
    await saveLocalStore(store);
    return { status: 200, body: { item } };
  }

  // --- Photos ---
  if (method === 'POST' && cleanPath === '/api/photos') {
    const dataUrl = String(payload.dataUrl ?? '').trim();
    const kodeStok = payload.kodeStok ? sanitizeKodeStok(String(payload.kodeStok)) : '';
    const attachToItem = Boolean(payload.attachToItem);

    if (!/^data:(image\/(?:jpeg|png|webp));base64,[A-Za-z0-9+/=]+$/.test(dataUrl)) {
      return { status: 400, body: { error: 'Format gambar harus JPG, PNG, atau WebP.' } };
    }

    const photoUrl = await savePhotoDataUrlToIndexedDb(dataUrl);
    let updatedItem: InventoryItem | undefined;
    if (attachToItem && kodeStok) {
      const item = store.items.find((i) => i.kodeStok === kodeStok);
      if (item) {
        item.photoUrl = photoUrl;
        item.updatedAt = new Date().toISOString();
        updatedItem = item;
        await saveLocalStore(store);
      }
    }
    return { status: 201, body: { photoUrl, item: updatedItem } };
  }

  // --- Delete Data ---
  if (method === 'POST' && cleanPath === '/api/data/delete') {
    if (user.role === 'branch_staff') {
      return {
        status: 403,
        body: { error: 'Staf Cabang tidak memiliki izin untuk menghapus data inventory.' },
      };
    }
    const pwCheck = await verifyDeletePasswordLocal(String(payload.password ?? ''));
    if (!pwCheck.ok) {
      return { status: 403, body: { error: pwCheck.error } };
    }

    const scope = payload.scope === 'all' ? 'all' : 'locations';
    const cleanOrphanItems = payload.cleanOrphanItems !== false;
    const includeHistory = Boolean(payload.includeHistory);

    if (scope === 'all') {
      if (user.role !== 'central_admin') {
        return {
          status: 403,
          body: {
            error: 'Hanya Admin Pusat yang dapat menghapus seluruh data semua lokasi dan Master.',
          },
        };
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
      await saveLocalStore(store);
      return {
        status: 200,
        body: { deletedItemCount, deletedStockCount, deletedOpnameCount, deletedHistoryCount },
      };
    }

    const rawLocIds: unknown[] = Array.isArray(payload.locationIds) ? payload.locationIds : [];
    const locationIds = Array.from(
      new Set<string>(rawLocIds.map((v) => String(v ?? '').trim()).filter(Boolean))
    );
    if (locationIds.length === 0) {
      return { status: 400, body: { error: 'Pilih minimal satu lokasi yang akan dihapus datanya.' } };
    }
    for (const locId of locationIds) {
      if (!store.locations.some((l) => l.id === locId)) {
        return { status: 400, body: { error: `Lokasi "${locId}" tidak ditemukan.` } };
      }
      if (!canManageLocation(user, locId)) {
        return {
          status: 403,
          body: {
            error:
              'Anda hanya dapat menghapus data pada lokasi cabang yang menjadi tanggung jawab Anda.',
          },
        };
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
      if (store.items.length === 0) store.seeded = false;
    }

    await saveLocalStore(store);
    return {
      status: 200,
      body: { deletedItemCount, deletedStockCount, deletedOpnameCount, deletedHistoryCount },
    };
  }

  // --- Clear Mutations (Central Admin Only) ---
  if (method === 'POST' && cleanPath === '/api/mutations/clear') {
    if (user.role !== 'central_admin') {
      return {
        status: 403,
        body: { error: 'Hanya Admin Pusat yang dapat mengakses atau menghapus riwayat mutasi.' },
      };
    }
    const requestedLoc = String(payload.locationId ?? 'all').trim();
    const beforeCount = store.mutations.length;
    if (user.role === 'central_admin' && (!requestedLoc || requestedLoc === 'all')) {
      store.mutations = [];
      await saveLocalStore(store);
      return { status: 200, body: { deletedCount: beforeCount, remainingCount: 0 } };
    }
    const targetLocId = requestedLoc && requestedLoc !== 'all' ? requestedLoc : user.branchId;
    if (!targetLocId) return { status: 400, body: { error: 'Lokasi mutasi tidak valid.' } };
    if (!canManageLocation(user, targetLocId)) {
      return {
        status: 403,
        body: {
          error: 'Anda hanya dapat menghapus riwayat mutasi untuk lokasi cabang Anda sendiri.',
        },
      };
    }
    store.mutations = store.mutations.filter((m) => m.locationId !== targetLocId);
    const deletedCount = beforeCount - store.mutations.length;
    await saveLocalStore(store);
    return { status: 200, body: { deletedCount, remainingCount: store.mutations.length } };
  }

  // --- Stock Adjust ---
  if (method === 'POST' && cleanPath === '/api/stock/adjust') {
    const kodeStok = sanitizeKodeStok(String(payload.kodeStok ?? ''));
    const locationId = String(payload.locationId ?? '').trim();
    const mode = String(payload.mode ?? '') as MutationType;
    const parsedAmount = parseStrictNonNegativeInt(payload.amount);
    const referenceCode = String(payload.referenceCode ?? '').trim().slice(0, 64);
    const notes = String(payload.notes ?? '').trim().slice(0, 300);

    if (parsedAmount === null) {
      return {
        status: 400,
        body: {
          error:
            'Jumlah stok harus berupa bilangan bulat >= 0 (tanpa tanda koma, desimal, atau huruf).',
        },
      };
    }
    const amount = parsedAmount;

    const item = store.items.find((i) => i.kodeStok === kodeStok);
    if (!item) return { status: 404, body: { error: `Kode Stok "${kodeStok}" tidak ditemukan.` } };
    if (!store.locations.some((l) => l.id === locationId && l.active)) {
      return { status: 400, body: { error: 'Lokasi tidak valid atau nonaktif.' } };
    }
    if (!canManageLocation(user, locationId)) {
      return {
        status: 403,
        body: { error: 'Anda tidak memiliki akses untuk mengubah stok lokasi ini.' },
      };
    }

    const now = new Date().toISOString();
    const requestId = extractClientRequestId(payload);
    const offlineMeta = extractOfflineSyncMeta(payload, now);
    const dedupId = requestId || offlineMeta.opId;
    if (isDuplicateOfflineOpLocal(store, dedupId)) {
      return { status: 200, body: { deduplicated: true } };
    }
    const ledger = findOrInitLedger(store, kodeStok, locationId, user.id, now);
    const saldoBefore = computeSaldoAkhir(ledger);
    const fisikBefore = ledger.fisik;
    let delta = 0;
    let qtyBefore = saldoBefore;
    let qtyAfter = saldoBefore;

    if (mode === 'stock_in') {
      if (amount <= 0) {
        return { status: 400, body: { error: 'Jumlah barang masuk harus lebih dari 0.' } };
      }
      if (ledger.fisik + amount > 10_000_000 || ledger.barangMasuk + amount > 10_000_000) {
        return {
          status: 400,
          body: { error: 'Jumlah melebihi batas maksimum pencatatan stok (10.000.000).' },
        };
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
        return { status: 400, body: { error: 'Jumlah pengurangan harus lebih dari 0.' } };
      }
      if (amount > saldoBefore) {
        return {
          status: 400,
          body: { error: `Saldo tersedia hanya ${saldoBefore} ${item.unit}.` },
        };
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
      return { status: 400, body: { error: 'Jenis pencatatan stok tidak valid.' } };
    }

    ledger.updatedBy = user.id;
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
      actorId: user.id,
      actorName: user.displayName,
      createdAt: now,
      ...toOfflineAuditProps(offlineMeta),
    });

    markOfflineOpProcessedLocal(store, dedupId);
    await saveLocalStore(store);
    return { status: 200, body: { ledger, saldoAkhir: computeSaldoAkhir(ledger) } };
  }

  // --- Opname Session ---
  if (method === 'POST' && cleanPath === '/api/opname') {
    const locationId = String(payload.locationId ?? '').trim();
    const checkDate = String(payload.checkDate ?? '').trim();
    const sessionNotes = String(payload.notes ?? '').trim().slice(0, 300);
    const applyToLiveStock = payload.applyToLiveStock !== false;
    const rawEntries = Array.isArray(payload.entries) ? payload.entries : [];

    if (!/^\d{4}-\d{2}-\d{2}$/.test(checkDate)) {
      return { status: 400, body: { error: 'Format tanggal pengecekan harus YYYY-MM-DD.' } };
    }
    const loc = store.locations.find((l) => l.id === locationId && l.active);
    if (!loc) return { status: 400, body: { error: 'Lokasi pengecekan tidak valid atau nonaktif.' } };
    if (!canManageLocation(user, locationId)) {
      return {
        status: 403,
        body: { error: 'Anda tidak memiliki akses untuk melakukan opname di lokasi ini.' },
      };
    }
    if (rawEntries.length === 0) {
      return {
        status: 400,
        body: { error: 'Minimal satu item harus diisi saat menyimpan pengecekan.' },
      };
    }

    const now = new Date().toISOString();
    const requestId = extractClientRequestId(payload);
    const offlineMeta = extractOfflineSyncMeta(payload, now);
    const dedupId = requestId || offlineMeta.opId;
    if (isDuplicateOfflineOpLocal(store, dedupId)) {
      return { status: 200, body: { deduplicated: true } };
    }
    const offlineProps = toOfflineAuditProps(offlineMeta);
    const refCode = `OPN-${checkDate.replace(/-/g, '')}`;
    const sessionId = `${locationId}__${checkDate}`;
    const existingSession = store.opnameSessions.find((s) => s.id === sessionId);
    const mergedMap = new Map<string, OpnameEntry>();
    if (existingSession) {
      for (const prev of existingSession.entries) {
        mergedMap.set(prev.kodeStok, { ...prev });
      }
    }

    const dedupEntries = new Map<
      string,
      { item: InventoryItem; fisikAwal: number; fisikSesudah: number; entryNotes: string }
    >();
    for (const raw of rawEntries as Record<string, unknown>[]) {
      const kodeStok = sanitizeKodeStok(String(raw?.kodeStok ?? ''));
      const item = store.items.find((i) => i.kodeStok === kodeStok);
      if (!item) continue;

      const parsedSesudah = parseStrictNonNegativeInt(raw?.fisikSesudah);
      if (parsedSesudah === null) {
        return {
          status: 400,
          body: {
            error: `Nilai fisik sesudah untuk ${kodeStok} tidak valid (harus bilangan bulat >= 0).`,
          },
        };
      }
      const existingLedger = store.stockLevels.find(
        (s) => s.kodeStok === kodeStok && s.locationId === locationId
      );
      const parsedAwal =
        raw?.fisikAwal !== undefined && raw?.fisikAwal !== null && raw?.fisikAwal !== ''
          ? parseStrictNonNegativeInt(raw.fisikAwal)
          : existingLedger?.fisik ?? 0;
      if (parsedAwal === null) {
        return {
          status: 400,
          body: { error: `Nilai fisik awal untuk ${kodeStok} tidak valid.` },
        };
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
      return { status: 400, body: { error: 'Tidak ada Kode Stok valid yang ditemukan.' } };
    }

    let checkedCount = 0;
    let changedCount = 0;

    for (const [kodeStok, entry] of dedupEntries.entries()) {
      const { item, fisikAwal, fisikSesudah, entryNotes } = entry;

      mergedMap.set(kodeStok, { kodeStok, fisikAwal, fisikSesudah, notes: entryNotes });
      checkedCount++;
      const delta = fisikSesudah - fisikAwal;
      if (delta !== 0) changedCount++;

      if (applyToLiveStock) {
        const ledger = findOrInitLedger(store, kodeStok, locationId, user.id, now);
        ledger.awal = fisikSesudah;
        ledger.barangMasuk = 0;
        ledger.btRetur = 0;
        ledger.costingPecah = 0;
        ledger.costingRusak = 0;
        ledger.costingPemakaian = 0;
        ledger.costingTransfer = 0;
        ledger.costingLainnya = 0;
        ledger.fisik = fisikSesudah;
        ledger.updatedBy = user.id;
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
        actorId: user.id,
        actorName: user.displayName,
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
          actorId: user.id,
          actorName: user.displayName,
          createdAt: now,
          ...offlineProps,
        });
      }
    }

    if (store.opnameLogs.length > 2000) store.opnameLogs = store.opnameLogs.slice(0, 2000);

    const sessionRecord: OpnameSession = {
      id: sessionId,
      locationId,
      checkDate,
      entries: Array.from(mergedMap.values()),
      notes: sessionNotes,
      updatedBy: user.id,
      updatedByName: user.displayName,
      updatedAt: now,
    };

    const existingIdx = store.opnameSessions.findIndex((s) => s.id === sessionId);
    if (existingIdx >= 0) {
      store.opnameSessions[existingIdx] = sessionRecord;
    } else {
      store.opnameSessions.unshift(sessionRecord);
    }
    store.opnameSessions.sort((a, b) => b.checkDate.localeCompare(a.checkDate));
    markOfflineOpProcessedLocal(store, dedupId);
    await saveLocalStore(store);
    return { status: 200, body: { session: sessionRecord, checkedCount, changedCount } };
  }

  // --- Opname Step Audit Log ---
  if (method === 'POST' && cleanPath === '/api/opname/log') {
    const locationId = String(payload.locationId ?? '').trim();
    const checkDate = String(payload.checkDate ?? '').trim();
    const kodeStok = sanitizeKodeStok(String(payload.kodeStok ?? ''));
    const action: OpnameLogAction = payload.action === 'subtract' ? 'subtract' : 'add';
    const rawDelta = Math.round(Number(payload.delta ?? 0));
    const totalBefore = clampNonNegativeInt(payload.totalBefore);
    const totalAfter = clampNonNegativeInt(payload.totalAfter);
    const spot = String(payload.spot ?? '').trim().slice(0, 60);
    const notes = String(payload.notes ?? '').trim().slice(0, 200);

    if (!/^\d{4}-\d{2}-\d{2}$/.test(checkDate)) {
      return { status: 400, body: { error: 'Format tanggal tidak valid.' } };
    }
    const loc = store.locations.find((l) => l.id === locationId && l.active);
    if (!loc) return { status: 400, body: { error: 'Lokasi tidak valid.' } };
    if (!canManageLocation(user, locationId)) {
      return { status: 403, body: { error: 'Anda tidak memiliki akses untuk lokasi ini.' } };
    }
    const item = store.items.find((i) => i.kodeStok === kodeStok);
    if (!item) return { status: 404, body: { error: 'Kode Stok tidak ditemukan.' } };

    const now = new Date().toISOString();
    const requestId = extractClientRequestId(payload);
    const offlineMeta = extractOfflineSyncMeta(payload, now);
    const dedupId = requestId || offlineMeta.opId;
    if (isDuplicateOfflineOpLocal(store, dedupId)) {
      return { status: 200, body: { deduplicated: true } };
    }

    const boundedDelta = Math.max(
      -10_000_000,
      Math.min(10_000_000, Number.isFinite(rawDelta) ? rawDelta : 0)
    );
    const logEntry: OpnameLogEntry = {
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
      actorId: user.id,
      actorName: user.displayName,
      createdAt: now,
      ...toOfflineAuditProps(offlineMeta),
    };
    store.opnameLogs.unshift(logEntry);
    if (store.opnameLogs.length > 2000) store.opnameLogs = store.opnameLogs.slice(0, 2000);
    markOfflineOpProcessedLocal(store, dedupId);
    await saveLocalStore(store);
    return { status: 201, body: { log: logEntry } };
  }

  // --- Transfers ---
  if (method === 'POST' && cleanPath === '/api/transfers') {
    const kodeStok = sanitizeKodeStok(String(payload.kodeStok ?? ''));
    const fromLocationId = String(payload.fromLocationId ?? '').trim();
    const toLocationId = String(payload.toLocationId ?? '').trim();
    const parsedQty = parseStrictNonNegativeInt(payload.qty);
    const notes = String(payload.notes ?? '').trim().slice(0, 300);

    if (parsedQty === null || parsedQty <= 0) {
      return {
        status: 400,
        body: { error: 'Jumlah transfer harus berupa bilangan bulat lebih dari 0 (tanpa desimal).' },
      };
    }
    const qty = parsedQty;

    const item = store.items.find((i) => i.kodeStok === kodeStok);
    if (!item) return { status: 404, body: { error: `Kode Stok "${kodeStok}" tidak ditemukan.` } };
    if (!fromLocationId || !toLocationId || fromLocationId === toLocationId) {
      return { status: 400, body: { error: 'Lokasi asal dan lokasi tujuan harus berbeda.' } };
    }
    const fromLoc = store.locations.find((l) => l.id === fromLocationId && l.active);
    const toLoc = store.locations.find((l) => l.id === toLocationId && l.active);
    if (!fromLoc || !toLoc) {
      return { status: 400, body: { error: 'Lokasi asal atau tujuan tidak aktif.' } };
    }
    if (!canManageLocation(user, fromLocationId)) {
      return {
        status: 403,
        body: { error: 'Anda hanya dapat mengirim transfer keluar dari lokasi cabang Anda.' },
      };
    }

    const now = new Date().toISOString();
    const requestId = extractClientRequestId(payload);
    const offlineMeta = extractOfflineSyncMeta(payload, now);
    const dedupId = requestId || offlineMeta.opId;
    if (isDuplicateOfflineOpLocal(store, dedupId)) {
      return { status: 200, body: { deduplicated: true } };
    }
    const offlineProps = toOfflineAuditProps(offlineMeta);

    const fromLedger = findOrInitLedger(store, kodeStok, fromLocationId, user.id, now);
    const fromAvailable = fromLedger.fisik;
    const isShortStockOverride = qty > fromAvailable;

    if (isShortStockOverride && !store.allowInsufficientStockTransfer) {
      return {
        status: 400,
        body: {
          error: `Stok di ${fromLoc.name} tidak mencukupi (tersedia ${fromAvailable} ${item.unit}, diminta ${qty} ${item.unit}).`,
        },
      };
    }

    const toLedger = findOrInitLedger(store, kodeStok, toLocationId, user.id, now);
    if (toLedger.fisik + qty > 10_000_000 || toLedger.barangMasuk + qty > 10_000_000) {
      return {
        status: 400,
        body: { error: 'Jumlah stok tujuan melebihi batas maksimum (10.000.000).' },
      };
    }
    const toAvailableBefore = toLedger.fisik;

    fromLedger.costingTransfer += qty;
    fromLedger.fisik = Math.max(0, fromLedger.fisik - qty);
    fromLedger.updatedBy = user.id;
    fromLedger.updatedAt = now;

    toLedger.barangMasuk += qty;
    toLedger.fisik += qty;
    toLedger.updatedBy = user.id;
    toLedger.updatedAt = now;

    const transferId = makeId('trf');
    const year = new Date().getFullYear();
    let transferCode = `TRF-${year}-${randomHex(2).toUpperCase()}`;
    while (store.transfers.some((t) => t.transferCode === transferCode)) {
      transferCode = `TRF-${year}-${randomHex(3).toUpperCase()}`;
    }
    const overrideSuffix = isShortStockOverride
      ? ` [Override stok kurang: tersedia ${fromAvailable}]`
      : '';
    const finalNotes = notes ? `${notes}${overrideSuffix}` : overrideSuffix.trim();

    const transfer: StockTransfer = {
      id: transferId,
      transferCode,
      kodeStok: item.kodeStok,
      itemName: item.name,
      fromLocationId,
      toLocationId,
      qty,
      notes: finalNotes,
      createdBy: user.id,
      createdByName: user.displayName,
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
      actorId: user.id,
      actorName: user.displayName,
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
      actorId: user.id,
      actorName: user.displayName,
      createdAt: now,
      ...offlineProps,
    });

    markOfflineOpProcessedLocal(store, dedupId);
    await saveLocalStore(store);
    return { status: 201, body: { transfer } };
  }

  // --- Bulk Import Location Stock (Central Admin Only) ---
  if (method === 'POST' && cleanPath === '/api/import') {
    if (user.role !== 'central_admin') {
      return {
        status: 403,
        body: { error: 'Fitur Import & Eksport hanya tersedia untuk Admin Pusat.' },
      };
    }
    const rows = Array.isArray(payload.rows) ? (payload.rows as Record<string, unknown>[]) : [];
    const mode = payload.mode === 'add' ? 'add' : 'set';
    const targetLocationId = String(payload.locationId ?? '').trim();

    if (rows.length === 0) {
      return { status: 400, body: { error: 'Tidak ada baris data untuk diimpor.' } };
    }
    if (!store.locations.some((l) => l.id === targetLocationId && l.active)) {
      return { status: 400, body: { error: 'Pilih lokasi tujuan import yang aktif.' } };
    }
    if (!canManageLocation(user, targetLocationId)) {
      return { status: 403, body: { error: 'Anda tidak memiliki akses import untuk lokasi ini.' } };
    }

    const now = new Date().toISOString();
    const requestId = extractClientRequestId(payload);
    const offlineMeta = extractOfflineSyncMeta(payload, now);
    const dedupId = requestId || offlineMeta.opId;
    if (isDuplicateOfflineOpLocal(store, dedupId)) {
      return { status: 200, body: { deduplicated: true, importedCount: 0, skippedCount: 0 } };
    }

    const batchRef = `IMP-${now.slice(2, 10).replace(/-/g, '')}-${randomHex(2).toUpperCase()}`;
    let importedCount = 0;
    let skippedCount = 0;
    let duplicateCount = 0;
    const seenInBatch = new Set<string>();
    const batchBeforeByCode = new Map<string, number>();
    const batchAfterByCode = new Map<string, number>();
    const batchNameByCode = new Map<string, string>();

    for (const raw of rows) {
      const kodeStok = sanitizeKodeStok(String(raw?.productCode ?? raw?.kodeStok ?? ''));
      const name = String(raw?.productName ?? raw?.name ?? '').trim().slice(0, 140);
      if (kodeStok.length < 2 || name.length < 2) {
        skippedCount++;
        continue;
      }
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
      const unitPrice =
        raw?.unitPrice !== undefined ? clampNonNegativeInt(raw.unitPrice, 1_000_000_000) : null;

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
          createdBy: user.id,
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

      const ledger = findOrInitLedger(store, kodeStok, targetLocationId, user.id, now);
      const qtyBefore = computeSaldoAkhir(ledger);
      if (!batchBeforeByCode.has(kodeStok)) batchBeforeByCode.set(kodeStok, qtyBefore);

      if (mode === 'add') {
        ledger.barangMasuk = Math.min(10_000_000, ledger.barangMasuk + qty);
        ledger.fisik = Math.min(10_000_000, ledger.fisik + qty);
      } else {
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
      ledger.updatedBy = user.id;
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
        actorId: user.id,
        actorName: user.displayName,
        createdAt: now,
        ...toOfflineAuditProps(offlineMeta),
      });
    }

    markOfflineOpProcessedLocal(store, dedupId);
    await saveLocalStore(store);
    return {
      status: 200,
      body: {
        importedCount: uniqueCodes.length,
        totalRowsProcessed: importedCount,
        skippedCount,
        duplicateCount,
      },
    };
  }

  // --- Bulk Import Master Only (Central Admin Only) ---
  if (method === 'POST' && cleanPath === '/api/import/master') {
    if (user.role !== 'central_admin') {
      return {
        status: 403,
        body: { error: 'Fitur Import Master Barang hanya tersedia untuk Admin Pusat.' },
      };
    }
    const rows = Array.isArray(payload.rows) ? (payload.rows as Record<string, unknown>[]) : [];
    if (rows.length === 0) {
      return { status: 400, body: { error: 'Tidak ada baris data master untuk diimpor.' } };
    }

    const now = new Date().toISOString();
    const requestId = extractClientRequestId(payload);
    const offlineMeta = extractOfflineSyncMeta(payload, now);
    const dedupId = requestId || offlineMeta.opId;
    if (isDuplicateOfflineOpLocal(store, dedupId)) {
      return {
        status: 200,
        body: {
          deduplicated: true,
          createdCount: 0,
          updatedCount: 0,
          skippedCount: 0,
          totalMaster: store.items.length,
        },
      };
    }

    let createdCount = 0;
    let updatedCount = 0;
    let skippedCount = 0;
    const seenInBatch = new Set<string>();

    for (const raw of rows) {
      const kodeStok = sanitizeKodeStok(String(raw?.productCode ?? raw?.kodeStok ?? ''));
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
          createdBy: user.id,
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

    markOfflineOpProcessedLocal(store, dedupId);
    await saveLocalStore(store);
    return {
      status: 200,
      body: { createdCount, updatedCount, skippedCount, totalMaster: store.items.length },
    };
  }

  // --- Demo Seed ---
  if (method === 'POST' && cleanPath === '/api/seed') {
    if (user.role !== 'central_admin') {
      return {
        status: 403,
        body: { error: 'Hanya Admin Pusat yang memiliki akses ke tindakan ini.' },
      };
    }
    if (store.seeded || store.items.length > 0) {
      return { status: 200, body: { seeded: false, message: 'Data katalog sudah tersedia.' } };
    }

    const now = new Date().toISOString();
    const loc1 = store.locations[0]?.id || 'loc-1';
    const loc2 = store.locations[1]?.id || 'loc-2';

    const seedRows = [
      { kodeStok: 'STO1901', name: 'STANDING LOLLIPOP AKRILIK 18*18 CM (16 LUBANG)', category: 'GUDANG STOCK', subCategory: 'GUDANG STOCK', unit: 'PCS', unitPrice: 138000, awal1: 4, fisik1: 4, awal2: 2 },
      { kodeStok: 'STO1781', name: 'CANGKIR ESPRESSO HITAM 170 ML + PIRING ALAS', category: 'GUDANG STOCK', subCategory: 'GUDANG STOCK', unit: 'PCS', unitPrice: 1, awal1: 9, fisik1: 9, awal2: 6 },
      { kodeStok: 'STO1782', name: 'CANGKIR ESPRESSO HITAM 60 ML + PIRING ALAS', category: 'GUDANG STOCK', subCategory: 'GUDANG STOCK', unit: 'PCS', unitPrice: 1, awal1: 12, fisik1: 12, awal2: 8 },
      { kodeStok: 'STO1785', name: 'HOT PLATE BESI BULAT D-9 INCI', category: 'GUDANG STOCK', subCategory: 'GUDANG STOCK', unit: 'PCS', unitPrice: 1, awal1: 14, fisik1: 13, awal2: 5 },
      { kodeStok: 'STO0004', name: 'HOT PLATE BESI OVAL 27*18 CM', category: 'GUDANG STOCK', subCategory: 'GUDANG STOCK', unit: 'PCS', unitPrice: 1, awal1: 8, fisik1: 8, awal2: 4 },
      { kodeStok: 'STO0006', name: 'ALAS STEAMAN 18"', category: 'GUDANG STOCK', subCategory: 'GUDANG STOCK', unit: 'PCS', unitPrice: 62100, awal1: 6, fisik1: 6, awal2: 3 },
      { kodeStok: 'STO0010', name: 'ALAS STEAMAN ALUMINIUM BULAT 12 INCI', category: 'GUDANG STOCK', subCategory: 'GUDANG STOCK', unit: 'PCS', unitPrice: 41400, awal1: 2, fisik1: 1, awal2: 2 },
      { kodeStok: 'STO0011', name: 'ALAS STEAMER 17"', category: 'GUDANG STOCK', subCategory: 'GUDANG STOCK', unit: 'PCS', unitPrice: 55611, awal1: 0, fisik1: 0, awal2: 2 },
      { kodeStok: 'STO0428', name: 'ASBAK ROKOK KERAMIK PUTIH', category: 'Keramik', subCategory: 'GUDANG STOCK', unit: 'PCS', unitPrice: 17300, awal1: 13, fisik1: 13, awal2: 10 },
      { kodeStok: 'STO0014', name: 'BAKI KARET BULAT D-14 INCI', category: 'GUDANG STOCK', subCategory: 'GUDANG STOCK', unit: 'PCS', unitPrice: 63250, awal1: 46, fisik1: 46, awal2: 15 },
      { kodeStok: 'STO1749', name: 'BAKI PETAK KARET 35*55 CM', category: 'GUDANG STOCK', subCategory: 'GUDANG STOCK', unit: 'PCS', unitPrice: 81075, awal1: 29, fisik1: 29, awal2: 12 },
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
        createdBy: user.id,
        createdAt: now,
        updatedAt: now,
      });

      const l1 = findOrInitLedger(store, row.kodeStok, loc1, user.id, now);
      l1.awal = row.fisik1;
      l1.fisik = row.fisik1;

      const l2 = findOrInitLedger(store, row.kodeStok, loc2, user.id, now);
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
      updatedBy: user.id,
      updatedByName: user.displayName,
      updatedAt: now,
    });

    store.seeded = true;
    await saveLocalStore(store);
    return {
      status: 200,
      body: {
        seeded: true,
        message: `Berhasil memuat ${seedRows.length} data contoh inventory.`,
      },
    };
  }

  return {
    status: 404,
    body: { error: `Endpoint API tidak ditemukan: ${method} ${cleanPath}` },
  };
}
