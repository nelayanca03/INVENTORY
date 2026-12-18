import type { AppSnapshot, UserProfile } from '../types';
import {
  enqueueOfflineOp,
  listOfflineOps,
  removeOfflineOp,
} from './offlineStore';
import { auth, isFirestorePermissionError, isFirestoreQuotaError } from './firebase';
import {
  fetchFirebaseSnapshot,
  handleFirebaseMutation,
} from './firebaseBackend';

let manualOffline = false;
let activeProfile: UserProfile | null = null;

export function setActiveProfile(profile: UserProfile | null): void {
  activeProfile = profile;
}

export function getActiveProfile(): UserProfile | null {
  return activeProfile;
}

function createClientRequestId(): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 12)
      : Math.random().toString(36).slice(2, 10);
  return `req_${Date.now().toString(36)}_${rand}`;
}

export function setManualOfflineState(offline: boolean): void {
  manualOffline = offline;
}

export function isOfflineNow(): boolean {
  return manualOffline || (typeof navigator !== 'undefined' && !navigator.onLine);
}

export class ApiRequestError extends Error {
  status: number;
  isConnectionOrProxyError: boolean;

  constructor(
    message: string,
    options: {
      status?: number;
      isConnectionOrProxyError?: boolean;
    } = {}
  ) {
    super(message);
    this.name = 'ApiRequestError';
    this.status = options.status ?? 0;
    this.isConnectionOrProxyError = Boolean(options.isConnectionOrProxyError);
  }
}

export function formatErrorMessage(err: unknown, fallback: string): string {
  if (isFirestoreQuotaError(err)) {
    return 'Kuota harian Firestore telah tercapai. Kuota akan direset pada hari berikutnya (00:00 Pacific Time).';
  }
  if (err instanceof Error) {
    const raw = err.message?.trim();
    if (raw) {
      // Unwrap structured FirestoreErrorInfo JSON for friendly inline display
      if (raw.startsWith('{') && raw.includes('"operationType"')) {
        try {
          const parsed = JSON.parse(raw) as { error?: string; operationType?: string; path?: string };
          if (parsed.error && parsed.error.toLowerCase().includes('quota')) {
            return 'Kuota harian Firestore telah tercapai. Kuota akan direset besok (00:00 Pacific Time).';
          }
          if (parsed.error && parsed.error.toLowerCase().includes('permission')) {
            return `Akses ditolak untuk operasi ${parsed.operationType || ''} pada ${parsed.path || 'data'}. Pastikan akun Anda memiliki izin lokasi/role yang sesuai.`;
          }
          if (parsed.error) return parsed.error;
        } catch {
          // fall through
        }
      }
      if (raw !== '[object Object]') {
        return raw;
      }
    }
  }
  return fallback;
}

export async function fetchSnapshot(): Promise<AppSnapshot> {
  if (!activeProfile) {
    throw new ApiRequestError('Sesi pengguna belum aktif.', { status: 401 });
  }
  return fetchFirebaseSnapshot(activeProfile);
}

/**
 * Direct authenticated Firebase mutation for sensitive password/confirmation-verified operations.
 * Never queues confirmation secrets into offline IndexedDB storage.
 */
export async function sendAuthenticatedMutation<T>(params: {
  method: 'POST' | 'PATCH' | 'DELETE';
  endpoint: string;
  body: Record<string, unknown>;
}): Promise<T> {
  if (isOfflineNow()) {
    throw new ApiRequestError(
      'Tindakan ini memerlukan koneksi online ke Firebase untuk keamanan data.',
      { status: 0, isConnectionOrProxyError: true }
    );
  }
  if (!activeProfile || !auth.currentUser) {
    throw new ApiRequestError('Silakan masuk kembali dengan akun Google Anda.', { status: 401 });
  }
  const res = await handleFirebaseMutation(params.endpoint, params.method, params.body, activeProfile);
  return res as T;
}

function isNetworkFailure(err: unknown): boolean {
  if (err instanceof TypeError) return true;
  if (err instanceof Error) {
    const msg = err.message.toLowerCase();
    return (
      msg.includes('failed to get document because the client is offline') ||
      msg.includes('network error') ||
      msg.includes('unavailable')
    );
  }
  return false;
}

export async function mutateOrQueue<T>(params: {
  method: 'POST' | 'PATCH' | 'DELETE';
  endpoint: string;
  body: Record<string, unknown>;
  label: string;
}): Promise<{ queuedOffline: boolean; data?: T }> {
  const existingId =
    typeof params.body._clientRequestId === 'string' && params.body._clientRequestId.trim()
      ? params.body._clientRequestId.trim()
      : createClientRequestId();

  const payloadWithId: Record<string, unknown> = {
    ...params.body,
    _clientRequestId: existingId,
  };

  if (isOfflineNow()) {
    await enqueueOfflineOp({
      id: existingId,
      method: params.method,
      endpoint: params.endpoint,
      body: payloadWithId,
      label: params.label,
    });
    return { queuedOffline: true };
  }

  if (!activeProfile || !auth.currentUser) {
    throw new ApiRequestError('Sesi akun tidak ditemukan. Silakan login kembali.', { status: 401 });
  }

  try {
    const data = await handleFirebaseMutation(
      params.endpoint,
      params.method,
      payloadWithId,
      activeProfile
    );
    return { queuedOffline: false, data: data as T };
  } catch (err) {
    if (isNetworkFailure(err)) {
      await enqueueOfflineOp({
        id: existingId,
        method: params.method,
        endpoint: params.endpoint,
        body: payloadWithId,
        label: params.label,
      });
      return { queuedOffline: true };
    }
    throw err;
  }
}

let flushInFlight: Promise<{ syncedCount: number; failedCount: number }> | null = null;

export async function flushOfflineQueue(): Promise<{
  syncedCount: number;
  failedCount: number;
}> {
  if (isOfflineNow() || !activeProfile || !auth.currentUser) {
    return { syncedCount: 0, failedCount: 0 };
  }
  if (flushInFlight) {
    return flushInFlight;
  }

  const run = async (): Promise<{ syncedCount: number; failedCount: number }> => {
    const pending = await listOfflineOps();
    let syncedCount = 0;
    let failedCount = 0;

    for (const op of pending) {
      if (isOfflineNow() || !activeProfile || !auth.currentUser) break;
      try {
        const syncedBody: Record<string, unknown> = {
          ...(op.body || {}),
          _clientRequestId: op.id,
          _offlineMeta: {
            offlineRecordedAt: op.createdAt,
            opId: op.id,
          },
        };
        await handleFirebaseMutation(op.endpoint, op.method, syncedBody, activeProfile);
        await removeOfflineOp(op.id);
        syncedCount++;
      } catch (err) {
        if (isNetworkFailure(err) || isFirestoreQuotaError(err)) {
          // Keep op safely in queue until network / quota recovers
          break;
        }
        if (isFirestorePermissionError(err)) {
          // Deterministic permission rejection — drop so it doesn't stall later valid ops
          await removeOfflineOp(op.id);
          failedCount++;
          continue;
        }
        // Deterministic business validation rejection
        await removeOfflineOp(op.id);
        failedCount++;
      }
    }
    return { syncedCount, failedCount };
  };

  flushInFlight = run().finally(() => {
    flushInFlight = null;
  });
  return flushInFlight;
}
