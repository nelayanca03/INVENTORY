import {
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type User as FirebaseUser,
} from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type DocumentData,
  type Unsubscribe,
} from 'firebase/firestore';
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
  type OpnameLiveEntry,
  type OpnameLogEntry,
  type OpnameSession,
  type StockLedger,
  type StockMutation,
  type StockTransfer,
  type UserProfile,
  type UserRole,
} from '../types';
import { getDefaultCatalogPhotoUrl } from './catalogPhotos';
import { buildPriorOpnameCarryForwardMap } from './opnameCarryForward';
import {
  BOOTSTRAP_ADMIN_EMAIL,
  ORG_ID,
  OperationType,
  auth,
  db,
  encodeKodeStokDocId,
  googleProvider,
  handleFirestoreError,
  isFirestorePermissionError,
  toIsoString,
} from './firebase';

const VALID_ROLES: UserRole[] = ['central_admin', 'branch_admin', 'branch_staff'];
const DEFAULT_PERIOD_LABEL = "19 NOV - 11 DES '26";

function makeId(prefix: string): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `${prefix}-${Date.now().toString(36)}-${rand}`;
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

function sanitizePhotoUrl(raw: unknown): string {
  const val = String(raw ?? '').trim().slice(0, 500);
  if (!val) return '';
  if (
    val.startsWith('fbphoto://') ||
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

function withCatalogPhoto(item: InventoryItem): InventoryItem {
  if (item.photoUrl && item.photoUrl.trim() !== '') {
    return item;
  }
  const fallback = getDefaultCatalogPhotoUrl(item.kodeStok);
  return fallback ? { ...item, photoUrl: fallback } : item;
}

/**
 * Best-effort cleanup of a replaced or deleted Master item photo stored in
 * Firestore /item_photos (fbphoto://...). Non-blocking.
 */
async function cleanupReplacedPhoto(oldPhotoUrl: string, newPhotoUrl?: string): Promise<void> {
  const prev = (oldPhotoUrl || '').trim();
  const next = (newPhotoUrl || '').trim();
  if (!prev || prev === next) return;

  if (prev.startsWith('fbphoto://')) {
    const oldPhotoId = prev.slice('fbphoto://'.length).trim();
    if (oldPhotoId && /^[a-zA-Z0-9_-]+$/.test(oldPhotoId)) {
      try {
        await deleteDoc(doc(db, 'item_photos', oldPhotoId));
      } catch {
        // Non-blocking cleanup: ignore if already removed or uploader lacked delete rights
      }
    }
  }
}

async function sha256Hex(input: string): Promise<string> {
  const enc = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', enc);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function generateSaltHex(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function hashSecretPassword(password: string, existingSalt?: string): Promise<{ salt: string; hash: string }> {
  const salt = existingSalt || generateSaltHex();
  const hash = await sha256Hex(`${salt}::stoklintas::${password}`);
  return { salt, hash };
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

interface OfflineAuditMeta {
  syncedFromOffline: boolean;
  offlineRecordedAt: string;
  syncDelaySeconds: number;
}

function extractOfflineAuditMeta(rawBody: unknown): OfflineAuditMeta {
  if (!rawBody || typeof rawBody !== 'object') {
    return { syncedFromOffline: false, offlineRecordedAt: '', syncDelaySeconds: 0 };
  }
  const meta = (rawBody as { _offlineMeta?: unknown })._offlineMeta;
  if (!meta || typeof meta !== 'object') {
    return { syncedFromOffline: false, offlineRecordedAt: '', syncDelaySeconds: 0 };
  }
  const rawRecorded = String((meta as { offlineRecordedAt?: unknown }).offlineRecordedAt ?? '').trim();
  const recordedMs = Date.parse(rawRecorded);
  if (!Number.isFinite(recordedMs)) {
    return { syncedFromOffline: false, offlineRecordedAt: '', syncDelaySeconds: 0 };
  }
  const nowMs = Date.now();
  const maxAgeMs = 90 * 24 * 60 * 60 * 1000;
  const clampedMs = Math.max(nowMs - maxAgeMs, Math.min(nowMs, recordedMs));
  const syncDelaySeconds = Math.max(0, Math.round((nowMs - clampedMs) / 1000));
  return {
    syncedFromOffline: true,
    offlineRecordedAt: new Date(clampedMs).toISOString().slice(0, 40),
    syncDelaySeconds,
  };
}

// =============================================================================
// Document Mappers
// =============================================================================

function mapUserDoc(id: string, data: DocumentData, email?: string): UserProfile {
  const allowedLocationIds = Array.isArray(data.allowedLocationIds)
    ? data.allowedLocationIds.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    : typeof data.branchId === 'string' && data.branchId.trim()
      ? [data.branchId.trim()]
      : [];
  const role: UserRole = VALID_ROLES.includes(data.role) ? data.role : 'branch_staff';
  return {
    id,
    email,
    displayName: String(data.displayName ?? 'Pengguna'),
    role,
    branchId: role === 'central_admin' ? '' : allowedLocationIds[0] || '',
    allowedLocationIds: role === 'central_admin' ? [] : allowedLocationIds,
    active: data.active !== false,
    createdAt: toIsoString(data.createdAt),
    updatedAt: toIsoString(data.updatedAt),
  };
}

function mapLocationDoc(id: string, data: DocumentData): LocationDoc {
  return {
    id,
    code: String(data.code ?? ''),
    name: String(data.name ?? ''),
    city: String(data.city ?? ''),
    address: String(data.address ?? ''),
    sections: Array.isArray(data.sections)
      ? data.sections.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
      : [],
    active: data.active !== false,
    createdBy: String(data.createdBy ?? ''),
    createdAt: toIsoString(data.createdAt),
    updatedAt: toIsoString(data.updatedAt),
  };
}

function mapItemDoc(_id: string, data: DocumentData): InventoryItem {
  const item: InventoryItem = {
    kodeStok: String(data.kodeStok ?? ''),
    name: String(data.name ?? ''),
    category: String(data.category ?? 'GUDANG STOCK'),
    subCategory: String(data.subCategory ?? data.category ?? 'GUDANG STOCK'),
    unit: String(data.unit ?? 'PCS'),
    unitPrice: clampNonNegativeInt(data.unitPrice, 1_000_000_000),
    minStock: clampNonNegativeInt(data.minStock, 1_000_000),
    description: String(data.description ?? ''),
    photoUrl: String(data.photoUrl ?? ''),
    active: data.active !== false,
    createdBy: String(data.createdBy ?? ''),
    createdAt: toIsoString(data.createdAt),
    updatedAt: toIsoString(data.updatedAt),
  };
  return withCatalogPhoto(item);
}

function mapStockLedgerDoc(id: string, data: DocumentData): StockLedger {
  const kodeStok = String(data.kodeStok ?? '');
  const locationId = String(data.locationId ?? '');
  return {
    id: kodeStok && locationId ? `${kodeStok}__${locationId}` : id,
    kodeStok,
    locationId,
    awal: clampNonNegativeInt(data.awal),
    barangMasuk: clampNonNegativeInt(data.barangMasuk),
    btRetur: clampNonNegativeInt(data.btRetur),
    costingPecah: clampNonNegativeInt(data.costingPecah),
    costingRusak: clampNonNegativeInt(data.costingRusak),
    costingPemakaian: clampNonNegativeInt(data.costingPemakaian),
    costingTransfer: clampNonNegativeInt(data.costingTransfer),
    costingLainnya: clampNonNegativeInt(data.costingLainnya),
    fisik: clampNonNegativeInt(data.fisik),
    updatedBy: String(data.updatedBy ?? ''),
    updatedAt: toIsoString(data.updatedAt),
  };
}

function mapTransferDoc(id: string, data: DocumentData): StockTransfer {
  const syncedFromOffline = Boolean(data.syncedFromOffline);
  return {
    id,
    transferCode: String(data.transferCode ?? ''),
    kodeStok: String(data.kodeStok ?? ''),
    itemName: String(data.itemName ?? ''),
    fromLocationId: String(data.fromLocationId ?? ''),
    toLocationId: String(data.toLocationId ?? ''),
    qty: clampNonNegativeInt(data.qty),
    notes: String(data.notes ?? ''),
    createdBy: String(data.createdBy ?? ''),
    createdByName: String(data.createdByName ?? ''),
    createdAt: toIsoString(data.createdAt),
    ...(syncedFromOffline
      ? {
          syncedFromOffline: true,
          offlineRecordedAt: String(data.offlineRecordedAt ?? ''),
          syncDelaySeconds: clampNonNegativeInt(data.syncDelaySeconds, 100_000_000),
        }
      : {}),
  };
}

function mapMutationDoc(id: string, data: DocumentData): StockMutation {
  const syncedFromOffline = Boolean(data.syncedFromOffline);
  return {
    id,
    kodeStok: String(data.kodeStok ?? ''),
    itemName: String(data.itemName ?? ''),
    locationId: String(data.locationId ?? ''),
    type: String(data.type ?? 'stock_in') as MutationType,
    qtyBefore: clampNonNegativeInt(data.qtyBefore),
    delta: Math.round(Number(data.delta ?? 0)),
    qtyAfter: clampNonNegativeInt(data.qtyAfter),
    referenceCode: String(data.referenceCode ?? ''),
    transferId: String(data.transferId ?? ''),
    notes: String(data.notes ?? ''),
    actorId: String(data.actorId ?? ''),
    actorName: String(data.actorName ?? ''),
    createdAt: toIsoString(data.createdAt),
    ...(syncedFromOffline
      ? {
          syncedFromOffline: true,
          offlineRecordedAt: String(data.offlineRecordedAt ?? ''),
          syncDelaySeconds: clampNonNegativeInt(data.syncDelaySeconds, 100_000_000),
        }
      : {}),
  };
}

function mapOpnameSessionDoc(id: string, data: DocumentData): OpnameSession {
  const rawEntries = Array.isArray(data.entries) ? data.entries : [];
  const entries: OpnameEntry[] = rawEntries
    .filter((e): e is Record<string, unknown> => Boolean(e && typeof e === 'object'))
    .map((e) => ({
      kodeStok: String(e.kodeStok ?? ''),
      fisikAwal: clampNonNegativeInt(e.fisikAwal),
      fisikSesudah: clampNonNegativeInt(e.fisikSesudah),
      notes: String(e.notes ?? ''),
    }))
    .filter((e) => e.kodeStok.length > 0);

  return {
    id,
    locationId: String(data.locationId ?? ''),
    checkDate: String(data.checkDate ?? ''),
    entries,
    notes: String(data.notes ?? ''),
    updatedBy: String(data.updatedBy ?? ''),
    updatedByName: String(data.updatedByName ?? ''),
    updatedAt: toIsoString(data.updatedAt),
  };
}

function mapOpnameLogDoc(id: string, data: DocumentData): OpnameLogEntry {
  const syncedFromOffline = Boolean(data.syncedFromOffline);
  return {
    id,
    locationId: String(data.locationId ?? ''),
    locationCode: String(data.locationCode ?? ''),
    locationName: String(data.locationName ?? ''),
    checkDate: String(data.checkDate ?? ''),
    kodeStok: String(data.kodeStok ?? ''),
    itemName: String(data.itemName ?? ''),
    action: (data.action === 'subtract' || data.action === 'save_opname' ? data.action : 'add'),
    delta: Math.round(Number(data.delta ?? 0)),
    totalBefore: clampNonNegativeInt(data.totalBefore),
    totalAfter: clampNonNegativeInt(data.totalAfter),
    spot: String(data.spot ?? ''),
    notes: String(data.notes ?? ''),
    actorId: String(data.actorId ?? ''),
    actorName: String(data.actorName ?? ''),
    createdAt: toIsoString(data.createdAt),
    ...(syncedFromOffline
      ? {
          syncedFromOffline: true,
          offlineRecordedAt: String(data.offlineRecordedAt ?? ''),
          syncDelaySeconds: clampNonNegativeInt(data.syncDelaySeconds, 100_000_000),
        }
      : {}),
  };
}

function mapOpnameLiveEntryDoc(id: string, data: DocumentData): OpnameLiveEntry {
  return {
    id,
    locationId: String(data.locationId ?? ''),
    checkDate: String(data.checkDate ?? ''),
    kodeStok: String(data.kodeStok ?? ''),
    itemName: String(data.itemName ?? ''),
    section: String(data.section ?? ''),
    delta: Math.round(Number(data.delta ?? 0)),
    notes: String(data.notes ?? ''),
    actorId: String(data.actorId ?? ''),
    actorName: String(data.actorName ?? ''),
    createdAt: toIsoString(data.createdAt),
  };
}

// =============================================================================
// Auth & User Profile Bootstrapping
// =============================================================================

export async function signInWithGoogle(): Promise<FirebaseUser> {
  const result = await signInWithPopup(auth, googleProvider);
  return result.user;
}

export async function signOutFirebase(): Promise<void> {
  await signOut(auth);
}

export function subscribeAuthChanges(
  callback: (fbUser: FirebaseUser | null) => void
): Unsubscribe {
  return onAuthStateChanged(auth, callback);
}

/**
 * Ensures the signed-in Google user has a Firestore /users/{uid} profile and
 * isolated PII /users/{uid}/private/info document. If the user is Central Admin
 * and the org has not been initialized yet, bootstraps /settings/main and default locations.
 */
export async function ensureUserProfile(fbUser: FirebaseUser): Promise<UserProfile> {
  const uid = fbUser.uid;
  const email = (fbUser.email || '').trim().toLowerCase();
  const displayName = (fbUser.displayName || email.split('@')[0] || 'Pengguna')
    .trim()
    .slice(0, 100);
  const isBootstrapped =
    Boolean(BOOTSTRAP_ADMIN_EMAIL) && email === BOOTSTRAP_ADMIN_EMAIL.toLowerCase();

  const userRef = doc(db, 'users', uid);
  const privateRef = doc(db, 'users', uid, 'private', 'info');

  let profile: UserProfile;

  try {
    const snap = await getDoc(userRef);
    if (!snap.exists()) {
      const role: UserRole = isBootstrapped ? 'central_admin' : 'branch_staff';
      await setDoc(userRef, {
        uid,
        displayName,
        role,
        branchId: '',
        allowedLocationIds: [],
        active: true,
        orgId: ORG_ID,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      const nowIso = new Date().toISOString();
      profile = {
        id: uid,
        email: fbUser.email || '',
        displayName,
        role,
        branchId: '',
        allowedLocationIds: [],
        active: true,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
    } else {
      const existingData = snap.data();
      // If an older profile doc lacks allowedLocationIds or active, upgrade cleanly if central admin
      profile = mapUserDoc(uid, existingData, fbUser.email || '');
      if (isBootstrapped && profile.role !== 'central_admin') {
        await updateDoc(userRef, {
          role: 'central_admin',
          branchId: '',
          allowedLocationIds: [],
          active: true,
          updatedAt: serverTimestamp(),
        });
        profile = {
          ...profile,
          role: 'central_admin',
          branchId: '',
          allowedLocationIds: [],
          active: true,
        };
      }
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `users/${uid}`);
  }

  // Ensure isolated PII email doc
  if (fbUser.email) {
    try {
      const privSnap = await getDoc(privateRef);
      if (!privSnap.exists()) {
        await setDoc(privateRef, {
          email: fbUser.email,
          updatedAt: serverTimestamp(),
        });
      } else if (privSnap.data().email !== fbUser.email) {
        await updateDoc(privateRef, {
          email: fbUser.email,
          updatedAt: serverTimestamp(),
        });
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `users/${uid}/private/info`);
    }
  }

  // Bootstrap shared org settings & default 2 locations once when Central Admin logs in
  if (profile.role === 'central_admin' && profile.active) {
    await ensureOrgBootstrap(uid);
  }

  return profile;
}

async function ensureOrgBootstrap(adminUid: string): Promise<void> {
  const settingsRef = doc(db, 'settings', 'main');
  let settingsSnap;
  try {
    settingsSnap = await getDoc(settingsRef);
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, 'settings/main');
  }

  if (!settingsSnap.exists()) {
    try {
      await setDoc(settingsRef, {
        periodLabel: DEFAULT_PERIOD_LABEL,
        allowInsufficientStockTransfer: false,
        seeded: false,
        hasCustomMasterDeletePassword: false,
        orgId: ORG_ID,
        updatedBy: adminUid,
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, 'settings/main');
    }
  }

  try {
    const locQuery = query(collection(db, 'locations'), where('orgId', '==', ORG_ID), limit(2));
    const locSnap = await getDocs(locQuery);
    if (locSnap.empty) {
      const batch = writeBatch(db);
      batch.set(doc(db, 'locations', 'loc-1'), {
        code: 'LOC-01',
        name: 'Lokasi 1 — Gudang Pusat',
        city: 'Medan',
        address: 'Gudang Utama Cemara',
        sections: [],
        active: true,
        orgId: ORG_ID,
        createdBy: adminUid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      batch.set(doc(db, 'locations', 'loc-2'), {
        code: 'LOC-02',
        name: 'Lokasi 2 — Cabang Outlet',
        city: 'Medan',
        address: 'Cabang Operasional 2',
        sections: [],
        active: true,
        orgId: ORG_ID,
        createdBy: adminUid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      await batch.commit();
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, 'locations');
  }
}

// =============================================================================
// Shared Photo Retrieval (On-demand single doc fetch)
// =============================================================================

export async function fetchFirestorePhotoDataUrl(photoId: string): Promise<string | null> {
  if (!auth.currentUser || !photoId) return null;
  const cleanId = photoId.trim().replace(/[^a-zA-Z0-9_-]/g, '');
  if (!cleanId) return null;
  try {
    const snap = await getDoc(doc(db, 'item_photos', cleanId));
    if (!snap.exists()) return null;
    const dataUrl = snap.data().dataUrl;
    return typeof dataUrl === 'string' && dataUrl.startsWith('data:image/') ? dataUrl : null;
  } catch (err) {
    if (isFirestorePermissionError(err)) {
      handleFirestoreError(err, OperationType.GET, `item_photos/${cleanId}`);
    }
    return null;
  }
}

// =============================================================================
// Real-Time Shared Snapshot Subscription & One-Time Snapshot Fetch
// =============================================================================

const userEmailCache = new Map<string, string>();

async function hydrateUserEmails(users: UserProfile[]): Promise<UserProfile[]> {
  const missing = users.filter((u) => !userEmailCache.has(u.id));
  if (missing.length > 0) {
    await Promise.all(
      missing.map(async (u) => {
        try {
          const snap = await getDoc(doc(db, 'users', u.id, 'private', 'info'));
          if (snap.exists() && typeof snap.data().email === 'string') {
            userEmailCache.set(u.id, snap.data().email);
          } else {
            userEmailCache.set(u.id, '');
          }
        } catch {
          // ignore if private info not yet created
        }
      })
    );
  }
  return users.map((u) => ({
    ...u,
    email: userEmailCache.get(u.id) || u.email || '',
  }));
}

export async function fetchFirebaseSnapshot(profile: UserProfile): Promise<AppSnapshot> {
  if (!auth.currentUser) {
    throw new Error('Belum masuk ke akun Firebase.');
  }
  const isAdmin = profile.role === 'central_admin';

  const [
    settingsSnap,
    locSnap,
    itemSnap,
    stockSnap,
    opnameSnap,
    liveEntriesSnap,
    trfSnap,
    mutSnap,
    usersSnap,
    ologSnap,
  ] = await Promise.all([
    getDoc(doc(db, 'settings', 'main')).catch((err) =>
      handleFirestoreError(err, OperationType.GET, 'settings/main')
    ),
    getDocs(query(collection(db, 'locations'), where('orgId', '==', ORG_ID), limit(100))).catch((err) =>
      handleFirestoreError(err, OperationType.LIST, 'locations')
    ),
    getDocs(query(collection(db, 'items'), where('orgId', '==', ORG_ID), limit(2000))).catch((err) =>
      handleFirestoreError(err, OperationType.LIST, 'items')
    ),
    getDocs(query(collection(db, 'stock_levels'), where('orgId', '==', ORG_ID), limit(5000))).catch((err) =>
      handleFirestoreError(err, OperationType.LIST, 'stock_levels')
    ),
    getDocs(query(collection(db, 'opname_sessions'), where('orgId', '==', ORG_ID), limit(365))).catch((err) =>
      handleFirestoreError(err, OperationType.LIST, 'opname_sessions')
    ),
    getDocs(query(collection(db, 'opname_live_entries'), where('orgId', '==', ORG_ID), limit(1500))).catch(
      (err) => handleFirestoreError(err, OperationType.LIST, 'opname_live_entries')
    ),
    getDocs(query(collection(db, 'transfers'), where('orgId', '==', ORG_ID), limit(500))).catch((err) =>
      handleFirestoreError(err, OperationType.LIST, 'transfers')
    ),
    getDocs(query(collection(db, 'mutations'), where('orgId', '==', ORG_ID), limit(600))).catch((err) =>
      handleFirestoreError(err, OperationType.LIST, 'mutations')
    ),
    isAdmin
      ? getDocs(query(collection(db, 'users'), where('orgId', '==', ORG_ID), limit(200))).catch((err) =>
          handleFirestoreError(err, OperationType.LIST, 'users')
        )
      : Promise.resolve(null),
    isAdmin
      ? getDocs(query(collection(db, 'opname_logs'), where('orgId', '==', ORG_ID), limit(600))).catch((err) =>
          handleFirestoreError(err, OperationType.LIST, 'opname_logs')
        )
      : Promise.resolve(null),
  ]);

  const settingsData = settingsSnap.exists() ? settingsSnap.data() : {};
  const locations = locSnap.docs
    .map((d) => mapLocationDoc(d.id, d.data()))
    .sort((a, b) => a.code.localeCompare(b.code));
  const items = itemSnap.docs
    .map((d) => mapItemDoc(d.id, d.data()))
    .sort((a, b) => a.kodeStok.localeCompare(b.kodeStok));
  const stockLevels = stockSnap.docs.map((d) => mapStockLedgerDoc(d.id, d.data()));
  const opnameSessions = opnameSnap.docs
    .map((d) => mapOpnameSessionDoc(d.id, d.data()))
    .sort((a, b) => b.checkDate.localeCompare(a.checkDate));
  const opnameLiveEntries = liveEntriesSnap.docs
    .map((d) => mapOpnameLiveEntryDoc(d.id, d.data()))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const transfers = trfSnap.docs
    .map((d) => mapTransferDoc(d.id, d.data()))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const mutations = mutSnap.docs
    .map((d) => mapMutationDoc(d.id, d.data()))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const opnameLogs = ologSnap
    ? ologSnap.docs
        .map((d) => mapOpnameLogDoc(d.id, d.data()))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    : [];
  const rawUsers = usersSnap
    ? usersSnap.docs
        .map((d) => mapUserDoc(d.id, d.data()))
        .sort((a, b) => a.displayName.localeCompare(b.displayName))
    : [];
  const users = isAdmin ? await hydrateUserEmails(rawUsers) : [];

  return {
    seeded: Boolean(settingsData.seeded),
    periodLabel:
      typeof settingsData.periodLabel === 'string' && settingsData.periodLabel.trim()
        ? settingsData.periodLabel
        : DEFAULT_PERIOD_LABEL,
    allowInsufficientStockTransfer: Boolean(settingsData.allowInsufficientStockTransfer),
    hasCustomMasterDeletePassword: Boolean(settingsData.hasCustomMasterDeletePassword),
    cloudinaryCloudName:
      typeof settingsData.cloudinaryCloudName === 'string'
        ? settingsData.cloudinaryCloudName.trim()
        : '',
    cloudinaryUploadPreset:
      typeof settingsData.cloudinaryUploadPreset === 'string'
        ? settingsData.cloudinaryUploadPreset.trim()
        : '',
    cloudinaryFolder:
      typeof settingsData.cloudinaryFolder === 'string' && settingsData.cloudinaryFolder.trim()
        ? settingsData.cloudinaryFolder.trim()
        : 'stoklintas-master',
    currentUser: profile,
    locations,
    items,
    stockLevels,
    opnameSessions,
    opnameLogs,
    opnameLiveEntries,
    transfers,
    mutations,
    users,
  };
}

/**
 * Subscribes to live Firestore collections for real-time cross-user synchronization.
 * Every query is strictly scoped to ORG_ID and bounded by limit(...).
 */
export function subscribeFirebaseLiveSnapshot(
  profile: UserProfile,
  onSnapshotUpdate: (snapshot: AppSnapshot) => void,
  onProfileChange: (nextProfile: UserProfile) => void,
  onError: (err: Error) => void
): Unsubscribe {
  const uid = auth.currentUser?.uid;
  if (!uid) return () => {};

  const isAdmin = profile.role === 'central_admin';
  let active = true;
  let emitTimer: number | null = null;

  const state: AppSnapshot = {
    seeded: false,
    periodLabel: DEFAULT_PERIOD_LABEL,
    allowInsufficientStockTransfer: false,
    hasCustomMasterDeletePassword: false,
    cloudinaryCloudName: '',
    cloudinaryUploadPreset: '',
    cloudinaryFolder: 'stoklintas-master',
    currentUser: profile,
    locations: [],
    items: [],
    stockLevels: [],
    opnameSessions: [],
    opnameLogs: [],
    opnameLiveEntries: [],
    transfers: [],
    mutations: [],
    users: [],
  };

  const scheduleEmit = () => {
    if (!active) return;
    if (emitTimer !== null) {
      window.clearTimeout(emitTimer);
    }
    emitTimer = window.setTimeout(() => {
      emitTimer = null;
      if (!active) return;
      onSnapshotUpdate({ ...state });
    }, 35);
  };

  const handleErr = (op: OperationType, path: string) => (err: unknown) => {
    if (!active) return;
    try {
      handleFirestoreError(err, op, path);
    } catch (wrapped) {
      onError(wrapped instanceof Error ? wrapped : new Error(String(wrapped)));
    }
  };

  const unsubs: Unsubscribe[] = [];

  // 1. Live user profile listener (instant RBAC/location revocation & grant sync)
  unsubs.push(
    onSnapshot(
      doc(db, 'users', uid),
      (snap) => {
        if (!active || !snap.exists()) return;
        const fresh = mapUserDoc(snap.id, snap.data(), auth.currentUser?.email || profile.email);
        state.currentUser = fresh;
        onProfileChange(fresh);
        scheduleEmit();
      },
      handleErr(OperationType.GET, `users/${uid}`)
    )
  );

  // 2. Shared org settings
  unsubs.push(
    onSnapshot(
      doc(db, 'settings', 'main'),
      (snap) => {
        if (!active) return;
        const data = snap.exists() ? snap.data() : {};
        state.seeded = Boolean(data.seeded);
        state.periodLabel =
          typeof data.periodLabel === 'string' && data.periodLabel.trim()
            ? data.periodLabel
            : DEFAULT_PERIOD_LABEL;
        state.allowInsufficientStockTransfer = Boolean(data.allowInsufficientStockTransfer);
        state.hasCustomMasterDeletePassword = Boolean(data.hasCustomMasterDeletePassword);
        state.cloudinaryCloudName =
          typeof data.cloudinaryCloudName === 'string' ? data.cloudinaryCloudName.trim() : '';
        state.cloudinaryUploadPreset =
          typeof data.cloudinaryUploadPreset === 'string' ? data.cloudinaryUploadPreset.trim() : '';
        state.cloudinaryFolder =
          typeof data.cloudinaryFolder === 'string' && data.cloudinaryFolder.trim()
            ? data.cloudinaryFolder.trim()
            : 'stoklintas-master';
        scheduleEmit();
      },
      handleErr(OperationType.GET, 'settings/main')
    )
  );

  // 3. Locations
  unsubs.push(
    onSnapshot(
      query(collection(db, 'locations'), where('orgId', '==', ORG_ID), limit(100)),
      (snap) => {
        if (!active) return;
        state.locations = snap.docs
          .map((d) => mapLocationDoc(d.id, d.data()))
          .sort((a, b) => a.code.localeCompare(b.code));
        scheduleEmit();
      },
      handleErr(OperationType.LIST, 'locations')
    )
  );

  // 4. Master Items
  unsubs.push(
    onSnapshot(
      query(collection(db, 'items'), where('orgId', '==', ORG_ID), limit(2000)),
      (snap) => {
        if (!active) return;
        state.items = snap.docs
          .map((d) => mapItemDoc(d.id, d.data()))
          .sort((a, b) => a.kodeStok.localeCompare(b.kodeStok));
        scheduleEmit();
      },
      handleErr(OperationType.LIST, 'items')
    )
  );

  // 5. Stock Ledgers
  unsubs.push(
    onSnapshot(
      query(collection(db, 'stock_levels'), where('orgId', '==', ORG_ID), limit(5000)),
      (snap) => {
        if (!active) return;
        state.stockLevels = snap.docs.map((d) => mapStockLedgerDoc(d.id, d.data()));
        scheduleEmit();
      },
      handleErr(OperationType.LIST, 'stock_levels')
    )
  );

  // 6. Opname Sessions
  unsubs.push(
    onSnapshot(
      query(collection(db, 'opname_sessions'), where('orgId', '==', ORG_ID), limit(365)),
      (snap) => {
        if (!active) return;
        state.opnameSessions = snap.docs
          .map((d) => mapOpnameSessionDoc(d.id, d.data()))
          .sort((a, b) => b.checkDate.localeCompare(a.checkDate));
        scheduleEmit();
      },
      handleErr(OperationType.LIST, 'opname_sessions')
    )
  );

  // 6b. Live Collaborative Opname Entries (real-time across all org members)
  unsubs.push(
    onSnapshot(
      query(collection(db, 'opname_live_entries'), where('orgId', '==', ORG_ID), limit(1500)),
      (snap) => {
        if (!active) return;
        state.opnameLiveEntries = snap.docs
          .map((d) => mapOpnameLiveEntryDoc(d.id, d.data()))
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        scheduleEmit();
      },
      handleErr(OperationType.LIST, 'opname_live_entries')
    )
  );

  // 7. Transfers
  unsubs.push(
    onSnapshot(
      query(collection(db, 'transfers'), where('orgId', '==', ORG_ID), limit(500)),
      (snap) => {
        if (!active) return;
        state.transfers = snap.docs
          .map((d) => mapTransferDoc(d.id, d.data()))
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        scheduleEmit();
      },
      handleErr(OperationType.LIST, 'transfers')
    )
  );

  // 8. Mutations
  unsubs.push(
    onSnapshot(
      query(collection(db, 'mutations'), where('orgId', '==', ORG_ID), limit(600)),
      (snap) => {
        if (!active) return;
        state.mutations = snap.docs
          .map((d) => mapMutationDoc(d.id, d.data()))
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        scheduleEmit();
      },
      handleErr(OperationType.LIST, 'mutations')
    )
  );

  // 9 & 10. Central Admin Only: Users & Opname Logs
  if (isAdmin) {
    unsubs.push(
      onSnapshot(
        query(collection(db, 'users'), where('orgId', '==', ORG_ID), limit(200)),
        (snap) => {
          if (!active) return;
          const rawUsers = snap.docs
            .map((d) => mapUserDoc(d.id, d.data()))
            .sort((a, b) => a.displayName.localeCompare(b.displayName));
          void hydrateUserEmails(rawUsers).then((hydrated) => {
            if (!active) return;
            state.users = hydrated;
            scheduleEmit();
          });
        },
        handleErr(OperationType.LIST, 'users')
      )
    );

    unsubs.push(
      onSnapshot(
        query(collection(db, 'opname_logs'), where('orgId', '==', ORG_ID), limit(600)),
        (snap) => {
          if (!active) return;
          state.opnameLogs = snap.docs
            .map((d) => mapOpnameLogDoc(d.id, d.data()))
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
          scheduleEmit();
        },
        handleErr(OperationType.LIST, 'opname_logs')
      )
    );
  }

  return () => {
    active = false;
    if (emitTimer !== null) window.clearTimeout(emitTimer);
    for (const u of unsubs) u();
  };
}

// =============================================================================
// Batch Chunking Helper (Respects Firestore 500 writes/batch limit)
// =============================================================================

type BatchOp = (batch: ReturnType<typeof writeBatch>) => void;

async function commitChunkedBatches(
  ops: BatchOp[],
  pathLabel: string,
  options?: { chunkSize?: number; concurrency?: number }
): Promise<void> {
  if (ops.length === 0) return;
  const chunkSize = Math.max(1, Math.min(400, options?.chunkSize ?? 400));
  const concurrency = Math.max(1, Math.min(8, options?.concurrency ?? 1));
  const chunks: BatchOp[][] = [];
  for (let i = 0; i < ops.length; i += chunkSize) {
    chunks.push(ops.slice(i, i + chunkSize));
  }
  for (let i = 0; i < chunks.length; i += concurrency) {
    const wave = chunks.slice(i, i + concurrency);
    await Promise.all(
      wave.map(async (slice) => {
        const batch = writeBatch(db);
        for (const op of slice) {
          op(batch);
        }
        try {
          await batch.commit();
        } catch (err) {
          handleFirestoreError(err, OperationType.WRITE, pathLabel);
        }
      })
    );
  }
}

async function checkDuplicateOp(dedupId?: string): Promise<boolean> {
  if (!dedupId) return false;
  try {
    const snap = await getDoc(doc(db, 'processed_ops', dedupId));
    return snap.exists();
  } catch (err) {
    if (isFirestorePermissionError(err)) {
      handleFirestoreError(err, OperationType.GET, `processed_ops/${dedupId}`);
    }
    return false;
  }
}

async function verifyMasterDeleteConfirmation(
  suppliedPassword: string
): Promise<{ ok: boolean; error?: string }> {
  const trimmed = suppliedPassword.trim();
  if (!trimmed) {
    return {
      ok: false,
      error: 'Masukkan password / konfirmasi hapus terlebih dahulu.',
    };
  }
  try {
    const secSnap = await getDoc(doc(db, 'settings_security', 'master_delete'));
    if (secSnap.exists()) {
      const salt = String(secSnap.data().salt ?? '');
      const hash = String(secSnap.data().hash ?? '');
      if (salt && hash) {
        const computed = await hashSecretPassword(suppliedPassword, salt);
        if (computed.hash !== hash) {
          return {
            ok: false,
            error: 'Password hapus Master Data salah. Penghapusan dibatalkan.',
          };
        }
        return { ok: true };
      }
    }
  } catch (err) {
    if (isFirestorePermissionError(err)) {
      handleFirestoreError(err, OperationType.GET, 'settings_security/master_delete');
    }
  }

  // No custom delete password set: require explicit confirmation word "HAPUS" or user email
  const currentEmail = (auth.currentUser?.email || '').trim().toLowerCase();
  if (trimmed.toUpperCase() === 'HAPUS' || (currentEmail && trimmed.toLowerCase() === currentEmail)) {
    return { ok: true };
  }
  return {
    ok: false,
    error: 'Ketik HAPUS (atau alamat email Google Anda) untuk mengonfirmasi penghapusan.',
  };
}

// =============================================================================
// Unified Firebase Mutation Handler (Drop-in replacement for Express / Local API)
// =============================================================================

export async function handleFirebaseMutation(
  endpoint: string,
  method: 'POST' | 'PATCH' | 'DELETE',
  body: Record<string, unknown>,
  profile: UserProfile
): Promise<Record<string, unknown>> {
  const uid = auth.currentUser?.uid;
  if (!uid || !profile.active) {
    throw new Error('Sesi akun tidak aktif. Silakan masuk kembali dengan akun Google.');
  }

  const cleanPath = endpoint.split('?')[0];
  const isAdmin = profile.role === 'central_admin';

  // --- 1. Update User Role / Location Access / Active Status (Central Admin) ---
  const patchUserMatch = method === 'PATCH' ? /^\/api\/users\/([^/]+)$/.exec(cleanPath) : null;
  if (patchUserMatch) {
    if (!isAdmin) {
      throw new Error('Hanya Admin Pusat yang dapat mengubah level akses akun.');
    }
    const targetUid = decodeURIComponent(patchUserMatch[1]);
    const userRef = doc(db, 'users', targetUid);
    const snap = await getDoc(userRef).catch((err) =>
      handleFirestoreError(err, OperationType.GET, `users/${targetUid}`)
    );
    if (!snap.exists()) {
      throw new Error('Akun pengguna tidak ditemukan.');
    }
    const target = mapUserDoc(snap.id, snap.data());

    const nextDisplayName =
      body.displayName !== undefined
        ? String(body.displayName).trim().slice(0, 100) || target.displayName
        : target.displayName;
    const nextRole: UserRole =
      body.role !== undefined ? (body.role as UserRole) : target.role;
    const nextActive = typeof body.active === 'boolean' ? body.active : target.active;

    if (!VALID_ROLES.includes(nextRole)) {
      throw new Error('Level akses tidak valid.');
    }
    if (targetUid === uid && (!nextActive || nextRole !== 'central_admin')) {
      throw new Error('Anda tidak dapat menurunkan atau menonaktifkan akun Admin Anda sendiri.');
    }

    let nextAllowed: string[] = [];
    if (nextRole !== 'central_admin') {
      if (Array.isArray(body.allowedLocationIds)) {
        nextAllowed = Array.from(
          new Set(
            body.allowedLocationIds
              .map((v) => String(v ?? '').trim().slice(0, 64))
              .filter(Boolean)
          )
        ).slice(0, 50);
      } else if (body.branchId !== undefined) {
        const clean = String(body.branchId ?? '').trim().slice(0, 64);
        nextAllowed = clean ? [clean] : [];
      } else {
        nextAllowed = getUserAllowedLocationIds(target);
      }
    }

    try {
      await updateDoc(userRef, {
        displayName: nextDisplayName,
        role: nextRole,
        branchId: nextAllowed[0] || '',
        allowedLocationIds: nextAllowed,
        active: nextActive,
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `users/${targetUid}`);
    }
    return {
      user: {
        ...target,
        displayName: nextDisplayName,
        role: nextRole,
        branchId: nextAllowed[0] || '',
        allowedLocationIds: nextAllowed,
        active: nextActive,
      },
    };
  }

  // --- 2. Period Label Setting (Central Admin) ---
  if (method === 'PATCH' && cleanPath === '/api/settings/period') {
    if (!isAdmin) throw new Error('Hanya Admin Pusat yang dapat mengubah periode inventory.');
    const periodLabel = String(body.periodLabel ?? '').trim().slice(0, 60);
    if (!periodLabel) throw new Error('Label periode tidak boleh kosong.');
    const settingsRef = doc(db, 'settings', 'main');
    try {
      const snap = await getDoc(settingsRef);
      if (snap.exists()) {
        await updateDoc(settingsRef, {
          periodLabel,
          updatedBy: uid,
          updatedAt: serverTimestamp(),
        });
      } else {
        await setDoc(settingsRef, {
          periodLabel,
          allowInsufficientStockTransfer: false,
          seeded: false,
          hasCustomMasterDeletePassword: false,
          orgId: ORG_ID,
          updatedBy: uid,
          updatedAt: serverTimestamp(),
        });
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, 'settings/main');
    }
    return { periodLabel };
  }

  // --- 3. Transfer Policy Setting (Central Admin) ---
  if (method === 'PATCH' && cleanPath === '/api/settings/transfer-policy') {
    if (!isAdmin) throw new Error('Hanya Admin Pusat yang dapat mengubah kebijakan transfer.');
    if (typeof body.allowInsufficientStockTransfer !== 'boolean') {
      throw new Error('Nilai pengaturan transfer harus berupa boolean.');
    }
    const settingsRef = doc(db, 'settings', 'main');
    try {
      const snap = await getDoc(settingsRef);
      if (snap.exists()) {
        await updateDoc(settingsRef, {
          allowInsufficientStockTransfer: body.allowInsufficientStockTransfer,
          updatedBy: uid,
          updatedAt: serverTimestamp(),
        });
      } else {
        await setDoc(settingsRef, {
          periodLabel: DEFAULT_PERIOD_LABEL,
          allowInsufficientStockTransfer: body.allowInsufficientStockTransfer,
          seeded: false,
          hasCustomMasterDeletePassword: false,
          orgId: ORG_ID,
          updatedBy: uid,
          updatedAt: serverTimestamp(),
        });
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, 'settings/main');
    }
    return { allowInsufficientStockTransfer: body.allowInsufficientStockTransfer };
  }

  // --- 4. Master Delete Password Setting (Central Admin) ---
  if (method === 'PATCH' && cleanPath === '/api/settings/master-delete-password') {
    if (!isAdmin) throw new Error('Hanya Admin Pusat yang dapat mengatur password hapus Master Data.');
    const clearCustom = Boolean(body.clear);
    const newPassword = String(body.newPassword ?? '');

    const secRef = doc(db, 'settings_security', 'master_delete');
    const settingsRef = doc(db, 'settings', 'main');

    if (clearCustom) {
      try {
        const batch = writeBatch(db);
        batch.set(secRef, {
          salt: '',
          hash: '',
          orgId: ORG_ID,
          updatedBy: uid,
          updatedAt: serverTimestamp(),
        });
        batch.update(settingsRef, {
          hasCustomMasterDeletePassword: false,
          updatedBy: uid,
          updatedAt: serverTimestamp(),
        });
        await batch.commit();
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, 'settings_security/master_delete');
      }
      return { hasCustomMasterDeletePassword: false };
    }

    if (newPassword.length < 6) {
      throw new Error('Password hapus Master Data minimal 6 karakter.');
    }
    const { salt, hash } = await hashSecretPassword(newPassword);
    try {
      const batch = writeBatch(db);
      batch.set(secRef, {
        salt,
        hash,
        orgId: ORG_ID,
        updatedBy: uid,
        updatedAt: serverTimestamp(),
      });
      batch.update(settingsRef, {
        hasCustomMasterDeletePassword: true,
        updatedBy: uid,
        updatedAt: serverTimestamp(),
      });
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'settings_security/master_delete');
    }
    return { hasCustomMasterDeletePassword: true };
  }

  // --- 4b. Cloudinary Free Unsigned Upload Setting (Central Admin) ---
  if (method === 'PATCH' && cleanPath === '/api/settings/cloudinary') {
    if (!isAdmin) {
      throw new Error('Hanya Admin Pusat yang dapat mengatur penyimpanan foto Cloudinary.');
    }
    const clear = Boolean(body.clear);
    const cloudName = clear ? '' : String(body.cloudName ?? '').trim().slice(0, 80);
    const uploadPreset = clear ? '' : String(body.uploadPreset ?? '').trim().slice(0, 100);
    const folder = clear
      ? 'stoklintas-master'
      : String(body.folder ?? 'stoklintas-master').trim().slice(0, 80) || 'stoklintas-master';

    if (!clear) {
      if (!cloudName || !uploadPreset) {
        throw new Error('Cloud Name dan Unsigned Upload Preset wajib diisi.');
      }
      if (!/^[a-zA-Z0-9_-]+$/.test(cloudName)) {
        throw new Error('Cloud Name hanya boleh berisi huruf, angka, tanda hubung (-), atau garis bawah (_).');
      }
      if (!/^[a-zA-Z0-9_-]+$/.test(uploadPreset)) {
        throw new Error('Upload Preset hanya boleh berisi huruf, angka, tanda hubung (-), atau garis bawah (_).');
      }
      if (!/^[a-zA-Z0-9_/-]*$/.test(folder)) {
        throw new Error('Nama folder hanya boleh berisi huruf, angka, /, -, atau _.');
      }
    }

    const settingsRef = doc(db, 'settings', 'main');
    try {
      const snap = await getDoc(settingsRef);
      if (snap.exists()) {
        await updateDoc(settingsRef, {
          cloudinaryCloudName: cloudName,
          cloudinaryUploadPreset: uploadPreset,
          cloudinaryFolder: folder,
          updatedBy: uid,
          updatedAt: serverTimestamp(),
        });
      } else {
        await setDoc(settingsRef, {
          periodLabel: DEFAULT_PERIOD_LABEL,
          allowInsufficientStockTransfer: false,
          seeded: false,
          hasCustomMasterDeletePassword: false,
          cloudinaryCloudName: cloudName,
          cloudinaryUploadPreset: uploadPreset,
          cloudinaryFolder: folder,
          orgId: ORG_ID,
          updatedBy: uid,
          updatedAt: serverTimestamp(),
        });
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, 'settings/main');
    }
    return {
      cloudinaryCloudName: cloudName,
      cloudinaryUploadPreset: uploadPreset,
      cloudinaryFolder: folder,
    };
  }

  // --- 5. Locations Management (Central Admin) ---
  if (method === 'POST' && cleanPath === '/api/locations') {
    if (!isAdmin) throw new Error('Hanya Admin Pusat yang dapat menambahkan lokasi baru.');
    const code = sanitizeLocationCode(String(body.code ?? ''));
    const name = String(body.name ?? '').trim().slice(0, 100);
    const city = String(body.city ?? '').trim().slice(0, 80);
    const address = String(body.address ?? '').trim().slice(0, 250);
    const sections = sanitizeLocationSections(body.sections);

    if (code.length < 2) throw new Error('Kode lokasi minimal 2 karakter.');
    if (name.length < 2) throw new Error('Nama lokasi minimal 2 karakter.');

    const existingLocs = await getDocs(
      query(collection(db, 'locations'), where('orgId', '==', ORG_ID), limit(100))
    ).catch((err) => handleFirestoreError(err, OperationType.LIST, 'locations'));

    if (existingLocs.docs.some((d) => String(d.data().code ?? '').toUpperCase() === code)) {
      throw new Error(`Kode lokasi "${code}" sudah terdaftar.`);
    }

    const locId = makeId('loc');
    try {
      await setDoc(doc(db, 'locations', locId), {
        code,
        name,
        city,
        address,
        sections,
        active: true,
        orgId: ORG_ID,
        createdBy: uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `locations/${locId}`);
    }
    const nowIso = new Date().toISOString();
    return {
      location: {
        id: locId,
        code,
        name,
        city,
        address,
        sections,
        active: true,
        createdBy: uid,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    };
  }

  const patchLocMatch = method === 'PATCH' ? /^\/api\/locations\/([^/]+)$/.exec(cleanPath) : null;
  if (patchLocMatch) {
    const locId = decodeURIComponent(patchLocMatch[1]);
    const isSectionsOnlyPatch =
      body.sections !== undefined &&
      body.active === undefined &&
      body.name === undefined &&
      body.city === undefined &&
      body.address === undefined;
    const canBranchEditSections =
      profile.role === 'branch_admin' &&
      isSectionsOnlyPatch &&
      canUserAccessLocation(profile, locId);

    if (!isAdmin && !canBranchEditSections) {
      throw new Error('Hanya Admin Pusat atau Admin Cabang terkait yang dapat mengubah bagian lokasi.');
    }

    const locRef = doc(db, 'locations', locId);
    const snap = await getDoc(locRef).catch((err) =>
      handleFirestoreError(err, OperationType.GET, `locations/${locId}`)
    );
    if (!snap.exists()) throw new Error('Lokasi tidak ditemukan.');

    const patch: Record<string, unknown> = { updatedAt: serverTimestamp() };
    if (isAdmin) {
      if (typeof body.active === 'boolean') patch.active = body.active;
      if (typeof body.name === 'string' && body.name.trim().length >= 2) {
        patch.name = body.name.trim().slice(0, 100);
      }
      if (typeof body.city === 'string') patch.city = body.city.trim().slice(0, 80);
      if (typeof body.address === 'string') patch.address = body.address.trim().slice(0, 250);
    }
    if (body.sections !== undefined) patch.sections = sanitizeLocationSections(body.sections);

    try {
      await updateDoc(locRef, patch);
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `locations/${locId}`);
    }
    return { location: { ...mapLocationDoc(locId, snap.data()), ...patch } };
  }

  const deleteLocMatch = method === 'POST' ? /^\/api\/locations\/([^/]+)\/delete$/.exec(cleanPath) : null;
  if (deleteLocMatch) {
    if (!isAdmin) throw new Error('Hanya Admin Pusat yang dapat menghapus lokasi.');
    const locId = decodeURIComponent(deleteLocMatch[1]);
    const allLocsSnap = await getDocs(
      query(collection(db, 'locations'), where('orgId', '==', ORG_ID), limit(100))
    ).catch((err) => handleFirestoreError(err, OperationType.LIST, 'locations'));

    const targetDoc = allLocsSnap.docs.find((d) => d.id === locId);
    if (!targetDoc) throw new Error('Lokasi tidak ditemukan.');
    if (allLocsSnap.docs.length <= 1) {
      throw new Error('Tidak dapat menghapus lokasi terakhir. Minimal harus tersisa 1 lokasi.');
    }

    const [stockSnap, opnameSnap, usersSnap] = await Promise.all([
      getDocs(query(collection(db, 'stock_levels'), where('orgId', '==', ORG_ID), limit(5000))).catch((err) =>
        handleFirestoreError(err, OperationType.LIST, 'stock_levels')
      ),
      getDocs(query(collection(db, 'opname_sessions'), where('orgId', '==', ORG_ID), limit(365))).catch((err) =>
        handleFirestoreError(err, OperationType.LIST, 'opname_sessions')
      ),
      getDocs(query(collection(db, 'users'), where('orgId', '==', ORG_ID), limit(200))).catch((err) =>
        handleFirestoreError(err, OperationType.LIST, 'users')
      ),
    ]);

    const ops: BatchOp[] = [];
    let deletedStockCount = 0;
    for (const d of stockSnap.docs) {
      if (d.data().locationId === locId) {
        ops.push((b) => b.delete(d.ref));
        deletedStockCount++;
      }
    }
    for (const d of opnameSnap.docs) {
      if (d.data().locationId === locId) {
        ops.push((b) => b.delete(d.ref));
      }
    }
    let affectedUsersCount = 0;
    for (const d of usersSnap.docs) {
      const u = mapUserDoc(d.id, d.data());
      if (u.role !== 'central_admin') {
        const currentAllowed = getUserAllowedLocationIds(u);
        if (currentAllowed.includes(locId)) {
          const nextAllowed = currentAllowed.filter((id) => id !== locId);
          ops.push((b) =>
            b.update(d.ref, {
              allowedLocationIds: nextAllowed,
              branchId: nextAllowed[0] || '',
              updatedAt: serverTimestamp(),
            })
          );
          affectedUsersCount++;
        }
      }
    }
    ops.push((b) => b.delete(targetDoc.ref));

    await commitChunkedBatches(ops, `locations/${locId}`);
    return {
      deletedLocationId: locId,
      deletedLocationName: String(targetDoc.data().name ?? ''),
      deletedStockCount,
      reassignedUsersCount: affectedUsersCount,
      fallbackLocationName: '',
    };
  }

  // --- 6. Create Master Item (+ Optional Initial Stocks) ---
  if (method === 'POST' && cleanPath === '/api/items') {
    const kodeStok = sanitizeKodeStok(String(body.kodeStok ?? ''));
    const name = String(body.name ?? '').trim().slice(0, 140);
    const category = (String(body.category ?? '').trim() || 'GUDANG STOCK').slice(0, 60);
    const subCategory = (String(body.subCategory ?? '').trim() || category).slice(0, 60);
    const unit = (String(body.unit ?? '').trim() || 'PCS').slice(0, 24);
    const unitPrice = clampNonNegativeInt(body.unitPrice, 1_000_000_000);
    const minStock = clampNonNegativeInt(body.minStock, 1_000_000);
    const description = String(body.description ?? '').trim().slice(0, 400);
    const photoUrl = sanitizePhotoUrl(body.photoUrl);
    const initialStocks = Array.isArray(body.initialStocks)
      ? (body.initialStocks as { locationId?: string; qty?: number; section?: string }[])
      : [];

    if (kodeStok.length < 2) throw new Error('Kode Stok minimal 2 karakter.');
    if (name.length < 2) throw new Error('Nama item minimal 2 karakter.');

    const dedupId = extractClientRequestId(body);
    if (await checkDuplicateOp(dedupId)) {
      return { deduplicated: true };
    }

    const itemDocId = encodeKodeStokDocId(kodeStok);
    const itemRef = doc(db, 'items', itemDocId);
    const existingSnap = await getDoc(itemRef).catch((err) =>
      handleFirestoreError(err, OperationType.GET, `items/${itemDocId}`)
    );
    if (existingSnap.exists()) {
      throw new Error(`Kode Stok "${kodeStok}" sudah terdaftar.`);
    }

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
        throw new Error('Stok awal harus berupa bilangan bulat >= 0 (tanpa desimal).');
      }
      if (parsedQty > 0 && !initialByLoc.has(locId) && canUserAccessLocation(profile, locId)) {
        initialByLoc.set(locId, {
          qty: parsedQty,
          section: String(entry.section ?? '').trim().slice(0, 60),
        });
      }
    }

    const offlineAudit = extractOfflineAuditMeta(body);
    const batch = writeBatch(db);
    batch.set(itemRef, {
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
      orgId: ORG_ID,
      createdBy: uid,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    for (const [locId, { qty, section }] of initialByLoc.entries()) {
      const stockId = `${itemDocId}__${locId}`;
      batch.set(doc(db, 'stock_levels', stockId), {
        itemDocId,
        kodeStok,
        locationId: locId,
        awal: qty,
        barangMasuk: 0,
        btRetur: 0,
        costingPecah: 0,
        costingRusak: 0,
        costingPemakaian: 0,
        costingTransfer: 0,
        costingLainnya: 0,
        fisik: qty,
        lastTransferId: '',
        orgId: ORG_ID,
        updatedBy: uid,
        updatedAt: serverTimestamp(),
      });
      const mutId = makeId('mut');
      batch.set(doc(db, 'mutations', mutId), {
        itemDocId,
        kodeStok,
        itemName: name,
        locationId: locId,
        type: 'stock_in',
        qtyBefore: 0,
        delta: qty,
        qtyAfter: qty,
        referenceCode: `INIT-${kodeStok}`.slice(0, 64),
        transferId: '',
        notes: (section
          ? `[Bagian: ${section}] Stok awal saat input barang baru`
          : 'Stok awal saat input barang baru'
        ).slice(0, 300),
        orgId: ORG_ID,
        actorId: uid,
        actorName: profile.displayName,
        createdAt: serverTimestamp(),
        ...offlineAudit,
      });
    }

    if (dedupId) {
      batch.set(doc(db, 'processed_ops', dedupId), {
        opId: dedupId,
        orgId: ORG_ID,
        actorId: uid,
        createdAt: serverTimestamp(),
      });
    }

    try {
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `items/${itemDocId}`);
    }

    const nowIso = new Date().toISOString();
    return {
      item: withCatalogPhoto({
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
        createdBy: uid,
        createdAt: nowIso,
        updatedAt: nowIso,
      }),
    };
  }

  // --- 7. Update Master Item ---
  const patchItemMatch = method === 'PATCH' ? /^\/api\/items\/([^/]+)$/.exec(cleanPath) : null;
  if (patchItemMatch) {
    const kodeStok = sanitizeKodeStok(decodeURIComponent(patchItemMatch[1]));
    const itemDocId = encodeKodeStokDocId(kodeStok);
    const itemRef = doc(db, 'items', itemDocId);
    const snap = await getDoc(itemRef).catch((err) =>
      handleFirestoreError(err, OperationType.GET, `items/${itemDocId}`)
    );
    if (!snap.exists()) {
      throw new Error(`Kode Stok "${kodeStok}" tidak ditemukan.`);
    }

    const patch: Record<string, unknown> = { updatedAt: serverTimestamp() };
    if (profile.role === 'branch_staff') {
      if (typeof body.description === 'string') {
        patch.description = body.description.trim().slice(0, 400);
      }
      if (typeof body.photoUrl === 'string') {
        patch.photoUrl = sanitizePhotoUrl(body.photoUrl);
      }
    } else {
      if (typeof body.name === 'string' && body.name.trim().length >= 2) {
        patch.name = body.name.trim().slice(0, 140);
      }
      if (typeof body.category === 'string' && body.category.trim()) {
        patch.category = body.category.trim().slice(0, 60);
      }
      if (typeof body.subCategory === 'string' && body.subCategory.trim()) {
        patch.subCategory = body.subCategory.trim().slice(0, 60);
      }
      if (typeof body.unit === 'string' && body.unit.trim()) {
        patch.unit = body.unit.trim().slice(0, 24);
      }
      if (body.unitPrice !== undefined) {
        patch.unitPrice = clampNonNegativeInt(body.unitPrice, 1_000_000_000);
      }
      if (body.minStock !== undefined) {
        patch.minStock = clampNonNegativeInt(body.minStock, 1_000_000);
      }
      if (typeof body.description === 'string') {
        patch.description = body.description.trim().slice(0, 400);
      }
      if (typeof body.photoUrl === 'string') {
        patch.photoUrl = sanitizePhotoUrl(body.photoUrl);
      }
    }

    const oldPhotoUrl = String(snap.data().photoUrl ?? '');
    try {
      await updateDoc(itemRef, patch);
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `items/${itemDocId}`);
    }
    if (typeof patch.photoUrl === 'string' && patch.photoUrl !== oldPhotoUrl) {
      void cleanupReplacedPhoto(oldPhotoUrl, patch.photoUrl);
    }
    return { item: { ...mapItemDoc(itemDocId, snap.data()), ...patch } };
  }

  // --- 8. Shared Photo Upload to Firestore /item_photos/{photoId} ---
  if (method === 'POST' && cleanPath === '/api/photos') {
    const dataUrl = String(body.dataUrl ?? '').trim();
    const kodeStok = body.kodeStok ? sanitizeKodeStok(String(body.kodeStok)) : '';
    const attachToItem = Boolean(body.attachToItem);

    if (!/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(dataUrl)) {
      throw new Error('Format gambar harus JPG, PNG, atau WebP.');
    }
    if (dataUrl.length > 350_000) {
      throw new Error('Ukuran gambar terlalu besar untuk disimpan. Coba unggah foto berukuran lebih kecil.');
    }

    const photoId = makeId('ph');
    const photoUrl = `fbphoto://${photoId}`;

    const batch = writeBatch(db);
    batch.set(doc(db, 'item_photos', photoId), {
      kodeStok,
      dataUrl,
      orgId: ORG_ID,
      uploadedBy: uid,
      createdAt: serverTimestamp(),
    });

    let oldPhotoUrl = '';
    if (attachToItem && kodeStok) {
      const itemDocId = encodeKodeStokDocId(kodeStok);
      const itemRef = doc(db, 'items', itemDocId);
      const itemSnap = await getDoc(itemRef).catch((err) =>
        handleFirestoreError(err, OperationType.GET, `items/${itemDocId}`)
      );
      if (itemSnap.exists()) {
        oldPhotoUrl = String(itemSnap.data().photoUrl ?? '');
        batch.update(itemRef, {
          photoUrl,
          updatedAt: serverTimestamp(),
        });
      }
    }

    try {
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `item_photos/${photoId}`);
    }
    if (oldPhotoUrl && oldPhotoUrl !== photoUrl) {
      void cleanupReplacedPhoto(oldPhotoUrl, photoUrl);
    }
    return { photoUrl };
  }

  // --- 9. Delete Data by Selected Location(s) or All ---
  if (method === 'POST' && cleanPath === '/api/data/delete') {
    if (profile.role === 'branch_staff') {
      throw new Error('Staf Cabang tidak memiliki izin untuk menghapus data inventory.');
    }
    const pwCheck = await verifyMasterDeleteConfirmation(String(body.password ?? ''));
    if (!pwCheck.ok) {
      throw new Error(pwCheck.error || 'Konfirmasi penghapusan gagal.');
    }

    const scope = body.scope === 'all' ? 'all' : 'locations';
    const cleanOrphanItems = body.cleanOrphanItems !== false;
    const includeHistory = Boolean(body.includeHistory);

    if (scope === 'all') {
      if (!isAdmin) {
        throw new Error('Hanya Admin Pusat yang dapat menghapus seluruh data semua lokasi dan Master.');
      }
      const [itemsSnap, stockSnap, opnameSnap, mutSnap, trfSnap] = await Promise.all([
        getDocs(query(collection(db, 'items'), where('orgId', '==', ORG_ID), limit(2000))),
        getDocs(query(collection(db, 'stock_levels'), where('orgId', '==', ORG_ID), limit(5000))),
        getDocs(query(collection(db, 'opname_sessions'), where('orgId', '==', ORG_ID), limit(365))),
        includeHistory
          ? getDocs(query(collection(db, 'mutations'), where('orgId', '==', ORG_ID), limit(600)))
          : Promise.resolve(null),
        includeHistory
          ? getDocs(query(collection(db, 'transfers'), where('orgId', '==', ORG_ID), limit(500)))
          : Promise.resolve(null),
      ]);

      const ops: BatchOp[] = [];
      const deletedPhotoUrls: string[] = [];
      for (const d of stockSnap.docs) ops.push((b) => b.delete(d.ref));
      for (const d of opnameSnap.docs) ops.push((b) => b.delete(d.ref));
      for (const d of itemsSnap.docs) {
        const pUrl = String(d.data().photoUrl ?? '');
        if (pUrl) deletedPhotoUrls.push(pUrl);
        ops.push((b) => b.delete(d.ref));
      }
      let deletedHistoryCount = 0;
      if (mutSnap) {
        for (const d of mutSnap.docs) ops.push((b) => b.delete(d.ref));
        deletedHistoryCount += mutSnap.docs.length;
      }
      if (trfSnap) {
        for (const d of trfSnap.docs) ops.push((b) => b.delete(d.ref));
        deletedHistoryCount += trfSnap.docs.length;
      }
      ops.push((b) =>
        b.update(doc(db, 'settings', 'main'), {
          seeded: false,
          updatedBy: uid,
          updatedAt: serverTimestamp(),
        })
      );
      await commitChunkedBatches(ops, 'data/delete');
      for (const pUrl of deletedPhotoUrls) {
        void cleanupReplacedPhoto(pUrl);
      }
      return {
        deletedItemCount: itemsSnap.docs.length,
        deletedStockCount: stockSnap.docs.length,
        deletedOpnameCount: opnameSnap.docs.length,
        deletedHistoryCount,
      };
    }

    const rawLocIds: unknown[] = Array.isArray(body.locationIds) ? body.locationIds : [];
    const locationIds = Array.from(
      new Set<string>(rawLocIds.map((v) => String(v ?? '').trim()).filter(Boolean))
    );
    if (locationIds.length === 0) {
      throw new Error('Pilih minimal satu lokasi yang akan dihapus datanya.');
    }
    for (const locId of locationIds) {
      if (!canUserAccessLocation(profile, locId)) {
        throw new Error('Anda hanya dapat menghapus data pada lokasi cabang yang menjadi tanggung jawab Anda.');
      }
    }

    const targetSet = new Set(locationIds);
    const [itemsSnap, stockSnap, opnameSnap, mutSnap, trfSnap] = await Promise.all([
      getDocs(query(collection(db, 'items'), where('orgId', '==', ORG_ID), limit(2000))),
      getDocs(query(collection(db, 'stock_levels'), where('orgId', '==', ORG_ID), limit(5000))),
      getDocs(query(collection(db, 'opname_sessions'), where('orgId', '==', ORG_ID), limit(365))),
      includeHistory
        ? getDocs(query(collection(db, 'mutations'), where('orgId', '==', ORG_ID), limit(600)))
        : Promise.resolve(null),
      includeHistory
        ? getDocs(query(collection(db, 'transfers'), where('orgId', '==', ORG_ID), limit(500)))
        : Promise.resolve(null),
    ]);

    const ops: BatchOp[] = [];
    let deletedStockCount = 0;
    let deletedOpnameCount = 0;
    const remainingCodes = new Set<string>();

    for (const d of stockSnap.docs) {
      const locId = String(d.data().locationId ?? '');
      if (targetSet.has(locId)) {
        ops.push((b) => b.delete(d.ref));
        deletedStockCount++;
      } else {
        remainingCodes.add(String(d.data().kodeStok ?? ''));
      }
    }
    for (const d of opnameSnap.docs) {
      const locId = String(d.data().locationId ?? '');
      if (targetSet.has(locId)) {
        ops.push((b) => b.delete(d.ref));
        deletedOpnameCount++;
      } else {
        const entries = Array.isArray(d.data().entries) ? d.data().entries : [];
        for (const e of entries) {
          if (e && typeof e === 'object' && typeof (e as { kodeStok?: unknown }).kodeStok === 'string') {
            remainingCodes.add((e as { kodeStok: string }).kodeStok);
          }
        }
      }
    }

    let deletedHistoryCount = 0;
    if (mutSnap) {
      for (const d of mutSnap.docs) {
        if (targetSet.has(String(d.data().locationId ?? ''))) {
          ops.push((b) => b.delete(d.ref));
          deletedHistoryCount++;
        }
      }
    }
    if (trfSnap) {
      for (const d of trfSnap.docs) {
        const fromId = String(d.data().fromLocationId ?? '');
        const toId = String(d.data().toLocationId ?? '');
        if (targetSet.has(fromId) || targetSet.has(toId)) {
          ops.push((b) => b.delete(d.ref));
          deletedHistoryCount++;
        }
      }
    }

    let deletedItemCount = 0;
    const orphanPhotoUrls: string[] = [];
    if (cleanOrphanItems) {
      for (const d of itemsSnap.docs) {
        const code = String(d.data().kodeStok ?? '');
        if (!remainingCodes.has(code)) {
          const pUrl = String(d.data().photoUrl ?? '');
          if (pUrl) orphanPhotoUrls.push(pUrl);
          ops.push((b) => b.delete(d.ref));
          deletedItemCount++;
        }
      }
      if (deletedItemCount === itemsSnap.docs.length && isAdmin) {
        ops.push((b) =>
          b.update(doc(db, 'settings', 'main'), {
            seeded: false,
            updatedBy: uid,
            updatedAt: serverTimestamp(),
          })
        );
      }
    }

    await commitChunkedBatches(ops, 'data/delete');
    for (const pUrl of orphanPhotoUrls) {
      void cleanupReplacedPhoto(pUrl);
    }
    return { deletedItemCount, deletedStockCount, deletedOpnameCount, deletedHistoryCount };
  }

  // --- 10. Delete Single Item from Locations or Master ---
  const deleteItemMatch = method === 'POST' ? /^\/api\/items\/([^/]+)\/delete$/.exec(cleanPath) : null;
  if (deleteItemMatch) {
    if (profile.role === 'branch_staff') {
      throw new Error('Staf Cabang tidak memiliki izin untuk menghapus item.');
    }
    const pwCheck = await verifyMasterDeleteConfirmation(String(body.password ?? ''));
    if (!pwCheck.ok) {
      throw new Error(pwCheck.error || 'Konfirmasi penghapusan gagal.');
    }

    const kodeStok = sanitizeKodeStok(decodeURIComponent(deleteItemMatch[1]));
    const itemDocId = encodeKodeStokDocId(kodeStok);
    const itemRef = doc(db, 'items', itemDocId);
    const itemSnap = await getDoc(itemRef).catch((err) =>
      handleFirestoreError(err, OperationType.GET, `items/${itemDocId}`)
    );
    if (!itemSnap.exists()) {
      throw new Error(`Kode Stok "${kodeStok}" tidak ditemukan.`);
    }

    const scope = body.scope === 'all' ? 'all' : 'locations';
    const [stockSnap, opnameSnap] = await Promise.all([
      getDocs(query(collection(db, 'stock_levels'), where('orgId', '==', ORG_ID), limit(5000))),
      getDocs(query(collection(db, 'opname_sessions'), where('orgId', '==', ORG_ID), limit(365))),
    ]);

    const oldItemPhotoUrl = String(itemSnap.data().photoUrl ?? '');
    const ops: BatchOp[] = [];
    if (scope === 'all') {
      if (!isAdmin) {
        throw new Error('Hanya Admin Pusat yang dapat menghapus barang secara permanen dari Master.');
      }
      ops.push((b) => b.delete(itemRef));
      for (const d of stockSnap.docs) {
        if (String(d.data().kodeStok ?? '') === kodeStok) ops.push((b) => b.delete(d.ref));
      }
      for (const d of opnameSnap.docs) {
        const entries = Array.isArray(d.data().entries) ? d.data().entries : [];
        const filtered = entries.filter((e: { kodeStok?: string }) => e?.kodeStok !== kodeStok);
        if (filtered.length !== entries.length) {
          if (filtered.length === 0) {
            ops.push((b) => b.delete(d.ref));
          } else {
            ops.push((b) =>
              b.update(d.ref, {
                entries: filtered,
                updatedBy: uid,
                updatedByName: profile.displayName,
                updatedAt: serverTimestamp(),
              })
            );
          }
        }
      }
      await commitChunkedBatches(ops, `items/${itemDocId}`);
      if (oldItemPhotoUrl) {
        void cleanupReplacedPhoto(oldItemPhotoUrl);
      }
      return { removedFromMaster: true, kodeStok };
    }

    const rawLocIds: unknown[] = Array.isArray(body.locationIds) ? body.locationIds : [];
    const locationIds = Array.from(
      new Set<string>(rawLocIds.map((v) => String(v ?? '').trim()).filter(Boolean))
    );
    if (locationIds.length === 0) throw new Error('Pilih minimal satu lokasi.');
    for (const locId of locationIds) {
      if (!canUserAccessLocation(profile, locId)) {
        throw new Error('Anda tidak memiliki akses menghapus data di lokasi tersebut.');
      }
    }

    const targetSet = new Set(locationIds);
    let stillExistsElsewhere = false;
    for (const d of stockSnap.docs) {
      if (String(d.data().kodeStok ?? '') !== kodeStok) continue;
      if (targetSet.has(String(d.data().locationId ?? ''))) {
        ops.push((b) => b.delete(d.ref));
      } else {
        stillExistsElsewhere = true;
      }
    }
    for (const d of opnameSnap.docs) {
      const locId = String(d.data().locationId ?? '');
      const entries = Array.isArray(d.data().entries) ? d.data().entries : [];
      const hasCode = entries.some((e: { kodeStok?: string }) => e?.kodeStok === kodeStok);
      if (!hasCode) continue;
      if (targetSet.has(locId)) {
        const filtered = entries.filter((e: { kodeStok?: string }) => e?.kodeStok !== kodeStok);
        if (filtered.length === 0) {
          ops.push((b) => b.delete(d.ref));
        } else {
          ops.push((b) =>
            b.update(d.ref, {
              entries: filtered,
              updatedBy: uid,
              updatedByName: profile.displayName,
              updatedAt: serverTimestamp(),
            })
          );
        }
      } else {
        stillExistsElsewhere = true;
      }
    }

    let removedFromMaster = false;
    if (!stillExistsElsewhere && body.cleanIfOrphan !== false) {
      ops.push((b) => b.delete(itemRef));
      removedFromMaster = true;
    }

    await commitChunkedBatches(ops, `items/${itemDocId}`);
    if (removedFromMaster && oldItemPhotoUrl) {
      void cleanupReplacedPhoto(oldItemPhotoUrl);
    }
    return { removedFromMaster, kodeStok };
  }

  // --- 11. Clear Mutation History (Central Admin Only) ---
  if (method === 'POST' && cleanPath === '/api/mutations/clear') {
    if (!isAdmin) throw new Error('Hanya Admin Pusat yang dapat menghapus riwayat mutasi.');
    const requestedLoc = String(body.locationId ?? 'all').trim();
    const mutSnap = await getDocs(
      query(collection(db, 'mutations'), where('orgId', '==', ORG_ID), limit(600))
    ).catch((err) => handleFirestoreError(err, OperationType.LIST, 'mutations'));

    const ops: BatchOp[] = [];
    for (const d of mutSnap.docs) {
      if (!requestedLoc || requestedLoc === 'all' || d.data().locationId === requestedLoc) {
        ops.push((b) => b.delete(d.ref));
      }
    }
    await commitChunkedBatches(ops, 'mutations');
    return { deletedCount: ops.length, remainingCount: mutSnap.docs.length - ops.length };
  }

  // --- 12. Stock Adjustment / Costing / Opname ---
  if (method === 'POST' && cleanPath === '/api/stock/adjust') {
    const kodeStok = sanitizeKodeStok(String(body.kodeStok ?? ''));
    const locationId = String(body.locationId ?? '').trim();
    const mode = String(body.mode ?? '') as MutationType;
    const parsedAmount = parseStrictNonNegativeInt(body.amount);
    const referenceCode = String(body.referenceCode ?? '').trim().slice(0, 64);
    const notes = String(body.notes ?? '').trim().slice(0, 300);

    if (parsedAmount === null) {
      throw new Error('Jumlah stok harus berupa bilangan bulat >= 0 (tanpa koma atau desimal).');
    }
    if (!canUserAccessLocation(profile, locationId)) {
      throw new Error('Anda tidak memiliki akses untuk mengubah stok lokasi ini.');
    }

    const dedupId = extractClientRequestId(body);
    if (await checkDuplicateOp(dedupId)) {
      return { deduplicated: true };
    }

    const itemDocId = encodeKodeStokDocId(kodeStok);
    const stockId = `${itemDocId}__${locationId}`;
    const [itemSnap, locSnap, stockSnap] = await Promise.all([
      getDoc(doc(db, 'items', itemDocId)),
      getDoc(doc(db, 'locations', locationId)),
      getDoc(doc(db, 'stock_levels', stockId)),
    ]);

    if (!itemSnap.exists()) throw new Error(`Kode Stok "${kodeStok}" tidak ditemukan.`);
    if (!locSnap.exists() || locSnap.data().active === false) {
      throw new Error('Lokasi tidak valid atau nonaktif.');
    }

    const item = mapItemDoc(itemDocId, itemSnap.data());
    const existingLedger: StockLedger = stockSnap.exists()
      ? mapStockLedgerDoc(stockId, stockSnap.data())
      : {
          id: `${kodeStok}__${locationId}`,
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
          updatedBy: uid,
          updatedAt: new Date().toISOString(),
        };

    const saldoBefore = computeSaldoAkhir(existingLedger);
    const fisikBefore = existingLedger.fisik;
    const next = { ...existingLedger };
    let delta = 0;
    let qtyBefore = saldoBefore;
    let qtyAfter = saldoBefore;

    if (mode === 'stock_in') {
      if (parsedAmount <= 0) throw new Error('Jumlah barang masuk harus lebih dari 0.');
      if (next.fisik + parsedAmount > 10_000_000 || next.barangMasuk + parsedAmount > 10_000_000) {
        throw new Error('Jumlah melebihi batas maksimum pencatatan stok (10.000.000).');
      }
      next.barangMasuk += parsedAmount;
      next.fisik += parsedAmount;
      delta = parsedAmount;
      qtyAfter = computeSaldoAkhir(next);
    } else if (
      mode === 'bt_retur' ||
      mode === 'costing_pecah' ||
      mode === 'costing_rusak' ||
      mode === 'costing_pemakaian' ||
      mode === 'costing_lainnya'
    ) {
      if (parsedAmount <= 0) throw new Error('Jumlah pengurangan harus lebih dari 0.');
      if (parsedAmount > saldoBefore) {
        throw new Error(`Saldo tersedia hanya ${saldoBefore} ${item.unit}.`);
      }
      if (mode === 'bt_retur') next.btRetur += parsedAmount;
      if (mode === 'costing_pecah') next.costingPecah += parsedAmount;
      if (mode === 'costing_rusak') next.costingRusak += parsedAmount;
      if (mode === 'costing_pemakaian') next.costingPemakaian += parsedAmount;
      if (mode === 'costing_lainnya') next.costingLainnya += parsedAmount;
      next.fisik = Math.max(0, next.fisik - parsedAmount);
      delta = -parsedAmount;
      qtyAfter = computeSaldoAkhir(next);
    } else if (mode === 'opname') {
      qtyBefore = fisikBefore;
      next.fisik = parsedAmount;
      qtyAfter = parsedAmount;
      delta = qtyAfter - qtyBefore;
    } else {
      throw new Error('Jenis pencatatan stok tidak valid.');
    }

    const offlineAudit = extractOfflineAuditMeta(body);
    const batch = writeBatch(db);
    const stockRef = doc(db, 'stock_levels', stockId);
    if (stockSnap.exists()) {
      batch.update(stockRef, {
        awal: next.awal,
        barangMasuk: next.barangMasuk,
        btRetur: next.btRetur,
        costingPecah: next.costingPecah,
        costingRusak: next.costingRusak,
        costingPemakaian: next.costingPemakaian,
        costingTransfer: next.costingTransfer,
        costingLainnya: next.costingLainnya,
        fisik: next.fisik,
        lastTransferId: '',
        updatedBy: uid,
        updatedAt: serverTimestamp(),
      });
    } else {
      batch.set(stockRef, {
        itemDocId,
        kodeStok,
        locationId,
        awal: next.awal,
        barangMasuk: next.barangMasuk,
        btRetur: next.btRetur,
        costingPecah: next.costingPecah,
        costingRusak: next.costingRusak,
        costingPemakaian: next.costingPemakaian,
        costingTransfer: next.costingTransfer,
        costingLainnya: next.costingLainnya,
        fisik: next.fisik,
        lastTransferId: '',
        orgId: ORG_ID,
        updatedBy: uid,
        updatedAt: serverTimestamp(),
      });
    }

    const mutId = makeId('mut');
    batch.set(doc(db, 'mutations', mutId), {
      itemDocId,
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
      orgId: ORG_ID,
      actorId: uid,
      actorName: profile.displayName,
      createdAt: serverTimestamp(),
      ...offlineAudit,
    });

    if (dedupId) {
      batch.set(doc(db, 'processed_ops', dedupId), {
        opId: dedupId,
        orgId: ORG_ID,
        actorId: uid,
        createdAt: serverTimestamp(),
      });
    }

    try {
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `stock_levels/${stockId}`);
    }
    return { ledger: next, saldoAkhir: computeSaldoAkhir(next) };
  }

  // --- 13. Date-Based Stock Opname Session ---
  if (method === 'POST' && cleanPath === '/api/opname') {
    const locationId = String(body.locationId ?? '').trim();
    const checkDate = String(body.checkDate ?? '').trim();
    const sessionNotes = String(body.notes ?? '').trim().slice(0, 300);
    const applyToLiveStock = body.applyToLiveStock !== false;
    const rawEntries = Array.isArray(body.entries) ? body.entries : [];

    if (!/^\d{4}-\d{2}-\d{2}$/.test(checkDate)) {
      throw new Error('Format tanggal pengecekan harus YYYY-MM-DD.');
    }
    if (!canUserAccessLocation(profile, locationId)) {
      throw new Error('Anda tidak memiliki akses untuk melakukan opname di lokasi ini.');
    }
    if (rawEntries.length === 0) {
      throw new Error('Minimal satu item harus diisi saat menyimpan pengecekan.');
    }

    const dedupId = extractClientRequestId(body);
    if (await checkDuplicateOp(dedupId)) {
      return { deduplicated: true };
    }

    const sessionId = `${locationId}__${checkDate}`;
    const [locSnap, existingSessionSnap, itemsSnap, stockSnap, allSessionsSnap] = await Promise.all([
      getDoc(doc(db, 'locations', locationId)),
      getDoc(doc(db, 'opname_sessions', sessionId)),
      getDocs(query(collection(db, 'items'), where('orgId', '==', ORG_ID), limit(2000))),
      getDocs(query(collection(db, 'stock_levels'), where('orgId', '==', ORG_ID), limit(5000))),
      getDocs(query(collection(db, 'opname_sessions'), where('orgId', '==', ORG_ID), limit(300))),
    ]);

    if (!locSnap.exists() || locSnap.data().active === false) {
      throw new Error('Lokasi pengecekan tidak valid atau nonaktif.');
    }
    const loc = mapLocationDoc(locationId, locSnap.data());

    const locationSessions = allSessionsSnap.docs
      .map((d) => mapOpnameSessionDoc(d.id, d.data()))
      .filter((s) => s.locationId === locationId);

    const priorCarryForward = buildPriorOpnameCarryForwardMap({
      opnameSessions: locationSessions,
      locationId,
      beforeDate: checkDate,
    });

    const itemsByCode = new Map<string, InventoryItem>();
    for (const d of itemsSnap.docs) {
      const it = mapItemDoc(d.id, d.data());
      itemsByCode.set(it.kodeStok, it);
    }
    const stockByCode = new Map<string, { exists: boolean; ledger: StockLedger }>();
    for (const d of stockSnap.docs) {
      if (d.data().locationId === locationId) {
        const l = mapStockLedgerDoc(d.id, d.data());
        stockByCode.set(l.kodeStok, { exists: true, ledger: l });
      }
    }

    const mergedMap = new Map<string, OpnameEntry>();
    if (existingSessionSnap.exists()) {
      const prevSession = mapOpnameSessionDoc(sessionId, existingSessionSnap.data());
      for (const prev of prevSession.entries) {
        mergedMap.set(prev.kodeStok, { ...prev });
      }
    }

    const dedupEntries = new Map<
      string,
      { item: InventoryItem; fisikAwal: number; fisikSesudah: number; entryNotes: string }
    >();
    for (const raw of rawEntries) {
      const r = raw as Record<string, unknown>;
      const kodeStok = sanitizeKodeStok(String(r?.kodeStok ?? ''));
      const item = itemsByCode.get(kodeStok);
      if (!item) continue;

      const parsedSesudah = parseStrictNonNegativeInt(r?.fisikSesudah);
      if (parsedSesudah === null) {
        throw new Error(`Nilai fisik sesudah untuk ${kodeStok} tidak valid (harus bilangan bulat >= 0).`);
      }
      const existingLedger = stockByCode.get(kodeStok)?.ledger;
      const carriedAwal = priorCarryForward.get(kodeStok)?.qty;
      const parsedAwal =
        r?.fisikAwal !== undefined && r?.fisikAwal !== null && r?.fisikAwal !== ''
          ? parseStrictNonNegativeInt(r.fisikAwal)
          : carriedAwal !== undefined
            ? carriedAwal
            : existingLedger?.fisik ?? 0;
      if (parsedAwal === null) {
        throw new Error(`Nilai fisik awal untuk ${kodeStok} tidak valid.`);
      }
      dedupEntries.set(kodeStok, {
        item,
        fisikAwal: parsedAwal,
        fisikSesudah: parsedSesudah,
        entryNotes: String(r?.notes ?? '').trim().slice(0, 200),
      });
    }

    if (dedupEntries.size === 0) {
      throw new Error('Tidak ada Kode Stok valid yang ditemukan.');
    }

    const offlineAudit = extractOfflineAuditMeta(body);
    const refCode = `OPN-${checkDate.replace(/-/g, '')}`;
    const ops: BatchOp[] = [];
    let checkedCount = 0;
    let changedCount = 0;

    for (const [kodeStok, entry] of dedupEntries.entries()) {
      const { item, fisikAwal, fisikSesudah, entryNotes } = entry;
      mergedMap.set(kodeStok, { kodeStok, fisikAwal, fisikSesudah, notes: entryNotes });
      checkedCount++;
      const delta = fisikSesudah - fisikAwal;
      if (delta !== 0) changedCount++;

      const itemDocId = encodeKodeStokDocId(kodeStok);
      if (applyToLiveStock) {
        const stockId = `${itemDocId}__${locationId}`;
        const stockRef = doc(db, 'stock_levels', stockId);
        if (stockByCode.get(kodeStok)?.exists) {
          ops.push((b) =>
            b.update(stockRef, {
              awal: fisikSesudah,
              barangMasuk: 0,
              btRetur: 0,
              costingPecah: 0,
              costingRusak: 0,
              costingPemakaian: 0,
              costingTransfer: 0,
              costingLainnya: 0,
              fisik: fisikSesudah,
              lastTransferId: '',
              updatedBy: uid,
              updatedAt: serverTimestamp(),
            })
          );
        } else {
          ops.push((b) =>
            b.set(stockRef, {
              itemDocId,
              kodeStok,
              locationId,
              awal: fisikSesudah,
              barangMasuk: 0,
              btRetur: 0,
              costingPecah: 0,
              costingRusak: 0,
              costingPemakaian: 0,
              costingTransfer: 0,
              costingLainnya: 0,
              fisik: fisikSesudah,
              lastTransferId: '',
              orgId: ORG_ID,
              updatedBy: uid,
              updatedAt: serverTimestamp(),
            })
          );
        }
      }

      const logId = makeId('olog');
      ops.push((b) =>
        b.set(doc(db, 'opname_logs', logId), {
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
          notes: (entryNotes || sessionNotes || `Simpan opname ${checkDate}`).slice(0, 200),
          orgId: ORG_ID,
          actorId: uid,
          actorName: profile.displayName,
          createdAt: serverTimestamp(),
          ...offlineAudit,
        })
      );

      if (delta !== 0 || !existingSessionSnap.exists()) {
        const mutId = makeId('mut');
        ops.push((b) =>
          b.set(doc(db, 'mutations', mutId), {
            itemDocId,
            kodeStok: item.kodeStok,
            itemName: item.name,
            locationId,
            type: 'opname',
            qtyBefore: fisikAwal,
            delta,
            qtyAfter: fisikSesudah,
            referenceCode: refCode,
            transferId: '',
            notes: (
              entryNotes ||
              sessionNotes ||
              `Pengecekan stok tanggal ${checkDate} (${fisikAwal} -> ${fisikSesudah})`
            ).slice(0, 300),
            orgId: ORG_ID,
            actorId: uid,
            actorName: profile.displayName,
            createdAt: serverTimestamp(),
            ...offlineAudit,
          })
        );
      }
    }

    // Commit per-item stock/log/mutation ops in small batches (<= 15 ops) so each batch stays
    // strictly below Firestore's 20 existsAfter()/get() security-rule lookup limit per writeBatch.
    await commitChunkedBatches(ops, `opname_sessions/${sessionId}`, {
      chunkSize: 15,
      concurrency: 4,
    });

    const boundedEntries = Array.from(mergedMap.values()).slice(0, 500);
    const sessionRef = doc(db, 'opname_sessions', sessionId);
    const sessionFinalOps: BatchOp[] = [];
    if (existingSessionSnap.exists()) {
      sessionFinalOps.push((b) =>
        b.update(sessionRef, {
          entries: boundedEntries,
          notes: sessionNotes,
          updatedBy: uid,
          updatedByName: profile.displayName,
          updatedAt: serverTimestamp(),
        })
      );
    } else {
      sessionFinalOps.push((b) =>
        b.set(sessionRef, {
          locationId,
          checkDate,
          entries: boundedEntries,
          notes: sessionNotes,
          orgId: ORG_ID,
          updatedBy: uid,
          updatedByName: profile.displayName,
          updatedAt: serverTimestamp(),
        })
      );
    }

    // Cascade updated closing counts (fisikSesudah) into the immediately following saved opname
    // session's opening stock (fisikAwal) per item if a future-date session already exists
    const futureSessions = locationSessions
      .filter((s) => s.checkDate > checkDate)
      .sort((a, b) => a.checkDate.localeCompare(b.checkDate));

    if (futureSessions.length > 0) {
      const pendingCascade = new Map<string, number>();
      for (const [kodeStok, entry] of dedupEntries.entries()) {
        pendingCascade.set(kodeStok, entry.fisikSesudah);
      }

      for (const fut of futureSessions) {
        if (pendingCascade.size === 0) break;
        let changed = false;
        const updatedEntries = fut.entries.map((ent) => {
          const newAwal = pendingCascade.get(ent.kodeStok);
          if (newAwal === undefined) return ent;
          // Stop cascading this item beyond the first subsequent session that recorded a count
          pendingCascade.delete(ent.kodeStok);
          if (ent.fisikAwal === newAwal) return ent;
          changed = true;
          return { ...ent, fisikAwal: newAwal };
        });

        if (changed) {
          sessionFinalOps.push((b) =>
            b.update(doc(db, 'opname_sessions', fut.id), {
              entries: updatedEntries.slice(0, 500),
              updatedBy: uid,
              updatedByName: profile.displayName,
              updatedAt: serverTimestamp(),
            })
          );
        }
      }
    }

    if (dedupId) {
      sessionFinalOps.push((b) =>
        b.set(doc(db, 'processed_ops', dedupId), {
          opId: dedupId,
          orgId: ORG_ID,
          actorId: uid,
          createdAt: serverTimestamp(),
        })
      );
    }

    await commitChunkedBatches(sessionFinalOps, `opname_sessions/${sessionId}`);
    return { checkedCount, changedCount };
  }

  // --- 14. Opname Real-Time Step Audit Log (+ / -) ---
  if (method === 'POST' && cleanPath === '/api/opname/log') {
    const locationId = String(body.locationId ?? '').trim();
    const checkDate = String(body.checkDate ?? '').trim();
    const kodeStok = sanitizeKodeStok(String(body.kodeStok ?? ''));
    const action = body.action === 'subtract' ? 'subtract' : 'add';
    const rawDelta = Math.round(Number(body.delta ?? 0));
    const totalBefore = clampNonNegativeInt(body.totalBefore);
    const totalAfter = clampNonNegativeInt(body.totalAfter);
    const spot = String(body.spot ?? '').trim().slice(0, 60);
    const notes = String(body.notes ?? '').trim().slice(0, 200);

    if (!/^\d{4}-\d{2}-\d{2}$/.test(checkDate)) throw new Error('Format tanggal tidak valid.');
    if (!canUserAccessLocation(profile, locationId)) {
      throw new Error('Anda tidak memiliki akses untuk lokasi ini.');
    }

    const dedupId = extractClientRequestId(body);
    if (await checkDuplicateOp(dedupId)) {
      return { deduplicated: true };
    }

    const itemDocId = encodeKodeStokDocId(kodeStok);
    const [locSnap, itemSnap] = await Promise.all([
      getDoc(doc(db, 'locations', locationId)),
      getDoc(doc(db, 'items', itemDocId)),
    ]);
    if (!locSnap.exists() || locSnap.data().active === false) {
      throw new Error('Lokasi tidak valid.');
    }
    if (!itemSnap.exists()) {
      throw new Error('Kode Stok tidak ditemukan.');
    }
    const loc = mapLocationDoc(locationId, locSnap.data());
    const item = mapItemDoc(itemDocId, itemSnap.data());
    const boundedDelta = Math.max(-10_000_000, Math.min(10_000_000, Number.isFinite(rawDelta) ? rawDelta : 0));
    const offlineAudit = extractOfflineAuditMeta(body);
    const logId = makeId('olog');

    const batch = writeBatch(db);
    batch.set(doc(db, 'opname_logs', logId), {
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
      orgId: ORG_ID,
      actorId: uid,
      actorName: profile.displayName,
      createdAt: serverTimestamp(),
      ...offlineAudit,
    });
    if (dedupId) {
      batch.set(doc(db, 'processed_ops', dedupId), {
        opId: dedupId,
        orgId: ORG_ID,
        actorId: uid,
        createdAt: serverTimestamp(),
      });
    }
    try {
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `opname_logs/${logId}`);
    }
    return { logId };
  }

  // --- 14b. Real-Time Collaborative Opname Live Entry (Create & Undo Delete) ---
  if (method === 'POST' && cleanPath === '/api/opname/live-entry') {
    const locationId = String(body.locationId ?? '').trim();
    const checkDate = String(body.checkDate ?? '').trim();
    const kodeStok = sanitizeKodeStok(String(body.kodeStok ?? ''));
    const rawDelta = Math.round(Number(body.delta ?? 0));
    const section = String(body.section ?? '').trim().slice(0, 60);
    const notes = String(body.notes ?? '').trim().slice(0, 200);
    const requestedEntryId = String(body.entryId ?? '')
      .trim()
      .replace(/[^a-zA-Z0-9_-]/g, '')
      .slice(0, 120);

    if (!/^\d{4}-\d{2}-\d{2}$/.test(checkDate)) throw new Error('Format tanggal tidak valid.');
    if (!canUserAccessLocation(profile, locationId)) {
      throw new Error('Lokasi ini hanya dapat dilihat (View Only). Anda tidak memiliki izin input.');
    }

    const itemDocId = encodeKodeStokDocId(kodeStok);
    const [locSnap, itemSnap] = await Promise.all([
      getDoc(doc(db, 'locations', locationId)),
      getDoc(doc(db, 'items', itemDocId)),
    ]);
    if (!locSnap.exists() || locSnap.data().active === false) {
      throw new Error('Lokasi tidak valid.');
    }
    const itemName = itemSnap.exists()
      ? String(itemSnap.data().name ?? kodeStok).slice(0, 140)
      : String(body.itemName ?? kodeStok).trim().slice(0, 140) || kodeStok;

    const entryId = requestedEntryId || makeId('olive');
    const boundedDelta = Math.max(
      -10_000_000,
      Math.min(10_000_000, Number.isFinite(rawDelta) ? rawDelta : 0)
    );

    try {
      await setDoc(doc(db, 'opname_live_entries', entryId), {
        locationId,
        checkDate,
        kodeStok,
        itemName: itemName.length >= 2 ? itemName : `${kodeStok} Item`,
        section,
        delta: boundedDelta,
        notes,
        orgId: ORG_ID,
        actorId: uid,
        actorName: profile.displayName || 'Petugas',
        createdAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `opname_live_entries/${entryId}`);
    }
    return { entryId };
  }

  const deleteLiveEntryMatch =
    method === 'DELETE' ? /^\/api\/opname\/live-entry\/([^/]+)$/.exec(cleanPath) : null;
  if (deleteLiveEntryMatch) {
    const entryId = decodeURIComponent(deleteLiveEntryMatch[1])
      .trim()
      .replace(/[^a-zA-Z0-9_-]/g, '')
      .slice(0, 120);
    if (!entryId) return { deleted: false };
    try {
      await deleteDoc(doc(db, 'opname_live_entries', entryId));
    } catch (err) {
      // Deleting an already-deleted entry is an idempotent no-op
      if (isFirestorePermissionError(err)) {
        handleFirestoreError(err, OperationType.DELETE, `opname_live_entries/${entryId}`);
      }
    }
    return { deleted: true, entryId };
  }

  // --- 15. Direct Atomic Inter-Location Transfer ---
  if (method === 'POST' && cleanPath === '/api/transfers') {
    const kodeStok = sanitizeKodeStok(String(body.kodeStok ?? ''));
    const fromLocationId = String(body.fromLocationId ?? '').trim();
    const toLocationId = String(body.toLocationId ?? '').trim();
    const parsedQty = parseStrictNonNegativeInt(body.qty);
    const notes = String(body.notes ?? '').trim().slice(0, 300);

    if (parsedQty === null || parsedQty <= 0) {
      throw new Error('Jumlah transfer harus berupa bilangan bulat lebih dari 0 (tanpa desimal).');
    }
    if (!fromLocationId || !toLocationId || fromLocationId === toLocationId) {
      throw new Error('Lokasi asal dan lokasi tujuan harus berbeda.');
    }
    if (!canUserAccessLocation(profile, fromLocationId)) {
      throw new Error('Anda hanya dapat mengirim transfer keluar dari lokasi cabang Anda.');
    }

    const dedupId = extractClientRequestId(body);
    if (await checkDuplicateOp(dedupId)) {
      return { deduplicated: true };
    }

    const itemDocId = encodeKodeStokDocId(kodeStok);
    const fromStockId = `${itemDocId}__${fromLocationId}`;
    const toStockId = `${itemDocId}__${toLocationId}`;

    const [settingsSnap, itemSnap, fromLocSnap, toLocSnap, fromStockSnap, toStockSnap] =
      await Promise.all([
        getDoc(doc(db, 'settings', 'main')),
        getDoc(doc(db, 'items', itemDocId)),
        getDoc(doc(db, 'locations', fromLocationId)),
        getDoc(doc(db, 'locations', toLocationId)),
        getDoc(doc(db, 'stock_levels', fromStockId)),
        getDoc(doc(db, 'stock_levels', toStockId)),
      ]);

    if (!itemSnap.exists()) throw new Error(`Kode Stok "${kodeStok}" tidak ditemukan.`);
    if (!fromLocSnap.exists() || fromLocSnap.data().active === false || !toLocSnap.exists() || toLocSnap.data().active === false) {
      throw new Error('Lokasi asal atau tujuan tidak aktif.');
    }

    const allowInsufficient = Boolean(settingsSnap.exists() && settingsSnap.data().allowInsufficientStockTransfer);
    const item = mapItemDoc(itemDocId, itemSnap.data());
    const fromLoc = mapLocationDoc(fromLocationId, fromLocSnap.data());
    const toLoc = mapLocationDoc(toLocationId, toLocSnap.data());

    const fromLedger: StockLedger = fromStockSnap.exists()
      ? mapStockLedgerDoc(fromStockId, fromStockSnap.data())
      : {
          id: `${kodeStok}__${fromLocationId}`,
          kodeStok,
          locationId: fromLocationId,
          awal: 0,
          barangMasuk: 0,
          btRetur: 0,
          costingPecah: 0,
          costingRusak: 0,
          costingPemakaian: 0,
          costingTransfer: 0,
          costingLainnya: 0,
          fisik: 0,
          updatedBy: uid,
          updatedAt: new Date().toISOString(),
        };
    const toLedger: StockLedger = toStockSnap.exists()
      ? mapStockLedgerDoc(toStockId, toStockSnap.data())
      : {
          id: `${kodeStok}__${toLocationId}`,
          kodeStok,
          locationId: toLocationId,
          awal: 0,
          barangMasuk: 0,
          btRetur: 0,
          costingPecah: 0,
          costingRusak: 0,
          costingPemakaian: 0,
          costingTransfer: 0,
          costingLainnya: 0,
          fisik: 0,
          updatedBy: uid,
          updatedAt: new Date().toISOString(),
        };

    const fromAvailable = fromLedger.fisik;
    const isShortStockOverride = parsedQty > fromAvailable;
    if (isShortStockOverride && !allowInsufficient) {
      throw new Error(
        `Stok di ${fromLoc.name} tidak mencukupi (tersedia ${fromAvailable} ${item.unit}, diminta ${parsedQty} ${item.unit}).`
      );
    }
    if (toLedger.fisik + parsedQty > 10_000_000 || toLedger.barangMasuk + parsedQty > 10_000_000) {
      throw new Error('Jumlah stok tujuan melebihi batas maksimum (10.000.000).');
    }

    const transferId = makeId('trf');
    const year = new Date().getFullYear();
    const transferCode = `TRF-${year}-${Math.random().toString(16).slice(2, 6).toUpperCase()}`;
    const overrideSuffix = isShortStockOverride
      ? ` [Override stok kurang: tersedia ${fromAvailable}]`
      : '';
    const finalNotes = (notes ? `${notes}${overrideSuffix}` : overrideSuffix.trim()).slice(0, 300);
    const offlineAudit = extractOfflineAuditMeta(body);

    const nextFromFisik = Math.max(0, fromLedger.fisik - parsedQty);
    const nextFromTransfer = fromLedger.costingTransfer + parsedQty;
    const nextToFisik = toLedger.fisik + parsedQty;
    const nextToMasuk = toLedger.barangMasuk + parsedQty;

    // Single atomic writeBatch so existsAfter/getAfter transfer credit rules verify cleanly
    const batch = writeBatch(db);
    batch.set(doc(db, 'transfers', transferId), {
      transferCode,
      itemDocId,
      kodeStok: item.kodeStok,
      itemName: item.name,
      fromLocationId,
      toLocationId,
      qty: parsedQty,
      notes: finalNotes,
      orgId: ORG_ID,
      createdBy: uid,
      createdByName: profile.displayName,
      createdAt: serverTimestamp(),
      ...offlineAudit,
    });

    const fromRef = doc(db, 'stock_levels', fromStockId);
    if (fromStockSnap.exists()) {
      batch.update(fromRef, {
        costingTransfer: nextFromTransfer,
        fisik: nextFromFisik,
        lastTransferId: transferId,
        updatedBy: uid,
        updatedAt: serverTimestamp(),
      });
    } else {
      batch.set(fromRef, {
        itemDocId,
        kodeStok,
        locationId: fromLocationId,
        awal: 0,
        barangMasuk: 0,
        btRetur: 0,
        costingPecah: 0,
        costingRusak: 0,
        costingPemakaian: 0,
        costingTransfer: nextFromTransfer,
        costingLainnya: 0,
        fisik: nextFromFisik,
        lastTransferId: transferId,
        orgId: ORG_ID,
        updatedBy: uid,
        updatedAt: serverTimestamp(),
      });
    }

    const toRef = doc(db, 'stock_levels', toStockId);
    if (toStockSnap.exists()) {
      // Uses exact 5 allowlisted keys for atomic transfer destination credit rule
      batch.update(toRef, {
        barangMasuk: nextToMasuk,
        fisik: nextToFisik,
        lastTransferId: transferId,
        updatedBy: uid,
        updatedAt: serverTimestamp(),
      });
    } else {
      batch.set(toRef, {
        itemDocId,
        kodeStok,
        locationId: toLocationId,
        awal: 0,
        barangMasuk: parsedQty,
        btRetur: 0,
        costingPecah: 0,
        costingRusak: 0,
        costingPemakaian: 0,
        costingTransfer: 0,
        costingLainnya: 0,
        fisik: parsedQty,
        lastTransferId: transferId,
        orgId: ORG_ID,
        updatedBy: uid,
        updatedAt: serverTimestamp(),
      });
    }

    batch.set(doc(db, 'mutations', makeId('mut')), {
      itemDocId,
      kodeStok: item.kodeStok,
      itemName: item.name,
      locationId: toLocationId,
      type: 'transfer_in',
      qtyBefore: toLedger.fisik,
      delta: parsedQty,
      qtyAfter: nextToFisik,
      referenceCode: transferCode,
      transferId,
      notes: (finalNotes || `Diterima langsung dari ${fromLoc.code}`).slice(0, 300),
      orgId: ORG_ID,
      actorId: uid,
      actorName: profile.displayName,
      createdAt: serverTimestamp(),
      ...offlineAudit,
    });

    batch.set(doc(db, 'mutations', makeId('mut')), {
      itemDocId,
      kodeStok: item.kodeStok,
      itemName: item.name,
      locationId: fromLocationId,
      type: 'transfer_out',
      qtyBefore: fromAvailable,
      delta: -parsedQty,
      qtyAfter: nextFromFisik,
      referenceCode: transferCode,
      transferId,
      notes: (finalNotes || `Terkirim langsung ke ${toLoc.code}`).slice(0, 300),
      orgId: ORG_ID,
      actorId: uid,
      actorName: profile.displayName,
      createdAt: serverTimestamp(),
      ...offlineAudit,
    });

    if (dedupId) {
      batch.set(doc(db, 'processed_ops', dedupId), {
        opId: dedupId,
        orgId: ORG_ID,
        actorId: uid,
        createdAt: serverTimestamp(),
      });
    }

    try {
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `transfers/${transferId}`);
    }

    return {
      transfer: {
        id: transferId,
        transferCode,
        kodeStok: item.kodeStok,
        itemName: item.name,
        fromLocationId,
        toLocationId,
        qty: parsedQty,
        notes: finalNotes,
        createdBy: uid,
        createdByName: profile.displayName,
        createdAt: new Date().toISOString(),
      },
    };
  }

  // --- 16. Bulk Import to Location (Central Admin Only) ---
  if (method === 'POST' && cleanPath === '/api/import') {
    if (!isAdmin) throw new Error('Hanya Admin Pusat yang dapat melakukan import data massal.');
    const rows = Array.isArray(body.rows) ? body.rows : [];
    const mode = body.mode === 'add' ? 'add' : 'set';
    const targetLocationId = String(body.locationId ?? '').trim();

    if (rows.length === 0) throw new Error('Tidak ada baris data untuk diimpor.');
    const locSnap = await getDoc(doc(db, 'locations', targetLocationId));
    if (!locSnap.exists() || locSnap.data().active === false) {
      throw new Error('Pilih lokasi tujuan import yang aktif.');
    }

    const dedupId = extractClientRequestId(body);
    if (await checkDuplicateOp(dedupId)) {
      return { deduplicated: true, importedCount: 0, skippedCount: 0 };
    }

    const [itemsSnap, stockSnap] = await Promise.all([
      getDocs(query(collection(db, 'items'), where('orgId', '==', ORG_ID), limit(2000))),
      getDocs(query(collection(db, 'stock_levels'), where('orgId', '==', ORG_ID), limit(5000))),
    ]);

    const existingItems = new Map<string, InventoryItem>();
    for (const d of itemsSnap.docs) {
      const it = mapItemDoc(d.id, d.data());
      existingItems.set(it.kodeStok, it);
    }
    const existingStocks = new Map<string, StockLedger>();
    for (const d of stockSnap.docs) {
      if (d.data().locationId === targetLocationId) {
        const s = mapStockLedgerDoc(d.id, d.data());
        existingStocks.set(s.kodeStok, s);
      }
    }

    const itemOps: BatchOp[] = [];
    const stockOps: BatchOp[] = [];
    let importedCount = 0;
    let skippedCount = 0;
    let duplicateCount = 0;
    const seenInBatch = new Set<string>();
    const batchBeforeByCode = new Map<string, number>();
    const batchAfterByCode = new Map<string, number>();
    const batchNameByCode = new Map<string, string>();

    for (const rawEntry of rows) {
      const raw = rawEntry as Record<string, unknown>;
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
      const parsedQty = parseStrictNonNegativeInt(raw?.opnameQty ?? raw?.qty ?? 0);
      if (parsedQty === null) {
        skippedCount++;
        continue;
      }
      seenInBatch.add(kodeStok);

      const category = (String(raw?.category ?? '').trim() || 'GUDANG STOCK').slice(0, 60);
      const subCategory = (String(raw?.subCategory ?? '').trim() || category).slice(0, 60);
      const unit = (String(raw?.unit ?? '').trim() || 'PCS').slice(0, 24);
      const unitPrice =
        raw?.unitPrice !== undefined ? clampNonNegativeInt(raw.unitPrice, 1_000_000_000) : null;

      const itemDocId = encodeKodeStokDocId(kodeStok);
      const itemRef = doc(db, 'items', itemDocId);
      const prevItem = existingItems.get(kodeStok);

      if (!prevItem) {
        itemOps.push((b) =>
          b.set(itemRef, {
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
            orgId: ORG_ID,
            createdBy: uid,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          })
        );
      } else {
        const patch: Record<string, unknown> = {
          name,
          category,
          subCategory,
          unit,
          updatedAt: serverTimestamp(),
        };
        if (unitPrice !== null && unitPrice > 0) patch.unitPrice = unitPrice;
        itemOps.push((b) => b.update(itemRef, patch));
      }

      const prevStock = existingStocks.get(kodeStok);
      const qtyBefore = computeSaldoAkhir(prevStock);
      batchBeforeByCode.set(kodeStok, qtyBefore);

      const nextLedger: StockLedger = prevStock
        ? { ...prevStock }
        : {
            id: `${kodeStok}__${targetLocationId}`,
            kodeStok,
            locationId: targetLocationId,
            awal: 0,
            barangMasuk: 0,
            btRetur: 0,
            costingPecah: 0,
            costingRusak: 0,
            costingPemakaian: 0,
            costingTransfer: 0,
            costingLainnya: 0,
            fisik: 0,
            updatedBy: uid,
            updatedAt: new Date().toISOString(),
          };

      if (mode === 'add') {
        nextLedger.barangMasuk = Math.min(10_000_000, nextLedger.barangMasuk + parsedQty);
        nextLedger.fisik = Math.min(10_000_000, nextLedger.fisik + parsedQty);
      } else {
        nextLedger.awal = parsedQty;
        nextLedger.barangMasuk = 0;
        nextLedger.btRetur = 0;
        nextLedger.costingPecah = 0;
        nextLedger.costingRusak = 0;
        nextLedger.costingPemakaian = 0;
        nextLedger.costingTransfer = 0;
        nextLedger.costingLainnya = 0;
        nextLedger.fisik = parsedQty;
      }

      const stockRef = doc(db, 'stock_levels', `${itemDocId}__${targetLocationId}`);
      if (prevStock) {
        stockOps.push((b) =>
          b.update(stockRef, {
            awal: nextLedger.awal,
            barangMasuk: nextLedger.barangMasuk,
            btRetur: nextLedger.btRetur,
            costingPecah: nextLedger.costingPecah,
            costingRusak: nextLedger.costingRusak,
            costingPemakaian: nextLedger.costingPemakaian,
            costingTransfer: nextLedger.costingTransfer,
            costingLainnya: nextLedger.costingLainnya,
            fisik: nextLedger.fisik,
            lastTransferId: '',
            updatedBy: uid,
            updatedAt: serverTimestamp(),
          })
        );
      } else {
        stockOps.push((b) =>
          b.set(stockRef, {
            itemDocId,
            kodeStok,
            locationId: targetLocationId,
            awal: nextLedger.awal,
            barangMasuk: nextLedger.barangMasuk,
            btRetur: nextLedger.btRetur,
            costingPecah: nextLedger.costingPecah,
            costingRusak: nextLedger.costingRusak,
            costingPemakaian: nextLedger.costingPemakaian,
            costingTransfer: nextLedger.costingTransfer,
            costingLainnya: nextLedger.costingLainnya,
            fisik: nextLedger.fisik,
            lastTransferId: '',
            orgId: ORG_ID,
            updatedBy: uid,
            updatedAt: serverTimestamp(),
          })
        );
      }

      batchAfterByCode.set(kodeStok, computeSaldoAkhir(nextLedger));
      batchNameByCode.set(kodeStok, name);
      importedCount++;
    }

    // Commit items FIRST so stock_levels existsAfter(/items/{itemDocId}) always succeeds.
    // stock_levels creates perform 1 existsAfter(/items/{itemDocId}) per distinct item, so keep
    // each stock_levels writeBatch <= 15 ops (staying strictly below Firestore's 20 rule lookups/batch limit).
    await commitChunkedBatches(itemOps, 'items', { chunkSize: 350, concurrency: 2 });
    await commitChunkedBatches(stockOps, 'stock_levels', { chunkSize: 15, concurrency: 5 });

    const uniqueCodes = Array.from(batchAfterByCode.keys());
    const offlineAudit = extractOfflineAuditMeta(body);
    const finalOps: BatchOp[] = [];
    if (uniqueCodes.length > 0) {
      let totalQtyBefore = 0;
      let totalQtyAfter = 0;
      for (const code of uniqueCodes) {
        totalQtyBefore += batchBeforeByCode.get(code) ?? 0;
        totalQtyAfter += batchAfterByCode.get(code) ?? 0;
      }
      const safeQtyBefore = Math.min(10_000_000, Math.max(0, totalQtyBefore));
      const safeQtyAfter = Math.min(10_000_000, Math.max(0, totalQtyAfter));
      const safeDelta = safeQtyAfter - safeQtyBefore;
      const isSingle = uniqueCodes.length === 1;
      const sampleCodes =
        uniqueCodes.slice(0, 4).join(', ') +
        (uniqueCodes.length > 4 ? `, +${uniqueCodes.length - 4} lainnya` : '');
      const nowIso = new Date().toISOString();
      const batchRef = `IMP-${nowIso.slice(2, 10).replace(/-/g, '')}-${Math.random().toString(16).slice(2, 6).toUpperCase()}`;

      finalOps.push((b) =>
        b.set(doc(db, 'mutations', makeId('mut')), {
          itemDocId: isSingle ? encodeKodeStokDocId(uniqueCodes[0]) : '',
          kodeStok: (isSingle ? uniqueCodes[0] : `BATCH (${uniqueCodes.length} item)`).slice(0, 60),
          itemName: (isSingle
            ? batchNameByCode.get(uniqueCodes[0]) || uniqueCodes[0]
            : `Import Massal (${uniqueCodes.length} Kode Stok)`
          ).slice(0, 140),
          locationId: targetLocationId,
          type: 'import',
          qtyBefore: safeQtyBefore,
          delta: safeDelta,
          qtyAfter: safeQtyAfter,
          referenceCode: batchRef,
          transferId: '',
          notes: (isSingle
            ? mode === 'add'
              ? `Import tambah (+${safeDelta})`
              : `Import Opname Qty = ${safeQtyAfter}`
            : `Rekap ${uniqueCodes.length} barang (${mode === 'add' ? 'Tambah Stok' : 'Set Opname Qty'}): ${sampleCodes}`
          ).slice(0, 300),
          orgId: ORG_ID,
          actorId: uid,
          actorName: profile.displayName,
          createdAt: serverTimestamp(),
          ...offlineAudit,
        })
      );
    }

    if (dedupId) {
      finalOps.push((b) =>
        b.set(doc(db, 'processed_ops', dedupId), {
          opId: dedupId,
          orgId: ORG_ID,
          actorId: uid,
          createdAt: serverTimestamp(),
        })
      );
    }
    if (finalOps.length > 0) {
      await commitChunkedBatches(finalOps, 'mutations');
    }

    return {
      importedCount: uniqueCodes.length,
      totalRowsProcessed: importedCount,
      skippedCount,
      duplicateCount,
    };
  }

  // --- 17. Bulk Import Master Barang Only (Central Admin Only) ---
  if (method === 'POST' && cleanPath === '/api/import/master') {
    if (!isAdmin) throw new Error('Hanya Admin Pusat yang dapat melakukan import Master Barang.');
    const rows = Array.isArray(body.rows) ? body.rows : [];
    if (rows.length === 0) throw new Error('Tidak ada baris data master untuk diimpor.');

    const dedupId = extractClientRequestId(body);
    if (await checkDuplicateOp(dedupId)) {
      return { deduplicated: true, createdCount: 0, updatedCount: 0, skippedCount: 0, totalMaster: 0 };
    }

    const itemsSnap = await getDocs(
      query(collection(db, 'items'), where('orgId', '==', ORG_ID), limit(2000))
    );
    const existingCodes = new Set<string>(
      itemsSnap.docs.map((d) => String(d.data().kodeStok ?? ''))
    );

    const ops: BatchOp[] = [];
    let createdCount = 0;
    let updatedCount = 0;
    let skippedCount = 0;
    const seenInBatch = new Set<string>();

    for (const rawEntry of rows) {
      const raw = rawEntry as Record<string, unknown>;
      const kodeStok = sanitizeKodeStok(String(raw?.productCode ?? raw?.kodeStok ?? ''));
      const name = String(raw?.productName ?? raw?.name ?? '').trim().slice(0, 140);
      if (kodeStok.length < 2 || name.length < 2 || seenInBatch.has(kodeStok)) {
        skippedCount++;
        continue;
      }
      seenInBatch.add(kodeStok);

      const category = (String(raw?.category ?? '').trim() || 'GUDANG STOCK').slice(0, 60);
      const subCategory = (String(raw?.subCategory ?? '').trim() || category).slice(0, 60);
      const unit = (String(raw?.unit ?? '').trim() || 'PCS').slice(0, 24);
      const unitPrice =
        raw?.unitPrice !== undefined ? clampNonNegativeInt(raw.unitPrice, 1_000_000_000) : null;
      const incomingPhoto = raw?.photoUrl ? sanitizePhotoUrl(raw.photoUrl) : '';

      const itemDocId = encodeKodeStokDocId(kodeStok);
      const itemRef = doc(db, 'items', itemDocId);

      if (!existingCodes.has(kodeStok)) {
        ops.push((b) =>
          b.set(itemRef, {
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
            orgId: ORG_ID,
            createdBy: uid,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          })
        );
        createdCount++;
      } else {
        const patch: Record<string, unknown> = {
          name,
          category,
          subCategory,
          unit,
          updatedAt: serverTimestamp(),
        };
        if (unitPrice !== null && unitPrice > 0) patch.unitPrice = unitPrice;
        if (incomingPhoto) patch.photoUrl = incomingPhoto;
        ops.push((b) => b.update(itemRef, patch));
        updatedCount++;
      }
    }

    if (dedupId) {
      ops.push((b) =>
        b.set(doc(db, 'processed_ops', dedupId), {
          opId: dedupId,
          orgId: ORG_ID,
          actorId: uid,
          createdAt: serverTimestamp(),
        })
      );
    }

    await commitChunkedBatches(ops, 'items');
    return {
      createdCount,
      updatedCount,
      skippedCount,
      totalMaster: existingCodes.size + createdCount,
    };
  }

  // --- 18. One-Time Demo Seed (Central Admin Only) ---
  if (method === 'POST' && cleanPath === '/api/seed') {
    if (!isAdmin) throw new Error('Hanya Admin Pusat yang dapat memuat data contoh.');
    const [settingsSnap, itemsSnap, locsSnap] = await Promise.all([
      getDoc(doc(db, 'settings', 'main')),
      getDocs(query(collection(db, 'items'), where('orgId', '==', ORG_ID), limit(1))),
      getDocs(query(collection(db, 'locations'), where('orgId', '==', ORG_ID), limit(10))),
    ]);

    if ((settingsSnap.exists() && settingsSnap.data().seeded) || !itemsSnap.empty) {
      return { seeded: false, message: 'Data katalog sudah tersedia di Firebase.' };
    }

    const sortedLocs = locsSnap.docs
      .map((d) => mapLocationDoc(d.id, d.data()))
      .sort((a, b) => a.code.localeCompare(b.code));
    const loc1 = sortedLocs[0]?.id || 'loc-1';
    const loc2 = sortedLocs[1]?.id || loc1;

    const seedRows = [
      { kodeStok: 'STO1901', name: 'STANDING LOLLIPOP AKRILIK 18*18 CM (16 LUBANG)', category: 'GUDANG STOCK', unitPrice: 138000, awal1: 4, fisik1: 4, awal2: 2 },
      { kodeStok: 'STO1781', name: 'CANGKIR ESPRESSO HITAM 170 ML + PIRING ALAS', category: 'GUDANG STOCK', unitPrice: 25000, awal1: 9, fisik1: 9, awal2: 6 },
      { kodeStok: 'STO1782', name: 'CANGKIR ESPRESSO HITAM 60 ML + PIRING ALAS', category: 'GUDANG STOCK', unitPrice: 20000, awal1: 12, fisik1: 12, awal2: 8 },
      { kodeStok: 'STO1785', name: 'HOT PLATE BESI BULAT D-9 INCI', category: 'GUDANG STOCK', unitPrice: 85000, awal1: 14, fisik1: 13, awal2: 5 },
      { kodeStok: 'STO0004', name: 'HOT PLATE BESI OVAL 27*18 CM', category: 'GUDANG STOCK', unitPrice: 95000, awal1: 8, fisik1: 8, awal2: 4 },
      { kodeStok: 'STO0006', name: 'ALAS STEAMAN 18"', category: 'GUDANG STOCK', unitPrice: 62100, awal1: 6, fisik1: 6, awal2: 3 },
      { kodeStok: 'STO0010', name: 'ALAS STEAMAN ALUMINIUM BULAT 12 INCI', category: 'GUDANG STOCK', unitPrice: 41400, awal1: 2, fisik1: 1, awal2: 2 },
      { kodeStok: 'STO0011', name: 'ALAS STEAMER 17"', category: 'GUDANG STOCK', unitPrice: 55611, awal1: 0, fisik1: 0, awal2: 2 },
      { kodeStok: 'STO0428', name: 'ASBAK ROKOK KERAMIK PUTIH', category: 'Keramik', unitPrice: 17300, awal1: 13, fisik1: 13, awal2: 10 },
      { kodeStok: 'STO0014', name: 'BAKI KARET BULAT D-14 INCI', category: 'GUDANG STOCK', unitPrice: 48000, awal1: 7, fisik1: 7, awal2: 4 },
    ];

    const batch = writeBatch(db);
    for (const row of seedRows) {
      const itemDocId = encodeKodeStokDocId(row.kodeStok);
      batch.set(doc(db, 'items', itemDocId), {
        kodeStok: row.kodeStok,
        name: row.name,
        category: row.category,
        subCategory: 'GUDANG STOCK',
        unit: 'PCS',
        unitPrice: row.unitPrice,
        minStock: 5,
        description: '',
        photoUrl: '',
        active: true,
        orgId: ORG_ID,
        createdBy: uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      batch.set(doc(db, 'stock_levels', `${itemDocId}__${loc1}`), {
        itemDocId,
        kodeStok: row.kodeStok,
        locationId: loc1,
        awal: row.awal1,
        barangMasuk: 0,
        btRetur: 0,
        costingPecah: 0,
        costingRusak: 0,
        costingPemakaian: 0,
        costingTransfer: 0,
        costingLainnya: 0,
        fisik: row.fisik1,
        lastTransferId: '',
        orgId: ORG_ID,
        updatedBy: uid,
        updatedAt: serverTimestamp(),
      });

      if (loc2 !== loc1) {
        batch.set(doc(db, 'stock_levels', `${itemDocId}__${loc2}`), {
          itemDocId,
          kodeStok: row.kodeStok,
          locationId: loc2,
          awal: row.awal2,
          barangMasuk: 0,
          btRetur: 0,
          costingPecah: 0,
          costingRusak: 0,
          costingPemakaian: 0,
          costingTransfer: 0,
          costingLainnya: 0,
          fisik: row.awal2,
          lastTransferId: '',
          orgId: ORG_ID,
          updatedBy: uid,
          updatedAt: serverTimestamp(),
        });
      }
    }

    const existingSettings = settingsSnap.exists() ? settingsSnap.data() : {};
    batch.set(
      doc(db, 'settings', 'main'),
      {
        periodLabel: DEFAULT_PERIOD_LABEL,
        allowInsufficientStockTransfer: false,
        seeded: true,
        hasCustomMasterDeletePassword: Boolean(existingSettings.hasCustomMasterDeletePassword),
        cloudinaryCloudName:
          typeof existingSettings.cloudinaryCloudName === 'string'
            ? existingSettings.cloudinaryCloudName
            : '',
        cloudinaryUploadPreset:
          typeof existingSettings.cloudinaryUploadPreset === 'string'
            ? existingSettings.cloudinaryUploadPreset
            : '',
        cloudinaryFolder:
          typeof existingSettings.cloudinaryFolder === 'string' && existingSettings.cloudinaryFolder.trim()
            ? existingSettings.cloudinaryFolder.trim()
            : 'stoklintas-master',
        orgId: ORG_ID,
        updatedBy: uid,
        updatedAt: serverTimestamp(),
      }
    );

    try {
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'items');
    }

    return { seeded: true, message: `${seedRows.length} data contoh berhasil dimuat ke Firebase.` };
  }

  throw new Error(`Endpoint Firebase tidak dikenali: ${method} ${cleanPath}`);
}
