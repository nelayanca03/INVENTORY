import type { AppSnapshot, UserProfile } from '../types';
import {
  enqueueOfflineOp,
  listOfflineOps,
  removeOfflineOp,
} from './offlineStore';
import {
  handleLocalApiRequest,
  subscribeLocalSync,
} from './localEngine';

// Session token is kept strictly in memory (never localStorage or sessionStorage)
let memoryToken: string | null = null;
let manualOffline = false;
let backendMode: 'unknown' | 'server' | 'standalone' = 'unknown';

export function setAuthToken(token: string | null): void {
  memoryToken = token;
}

export function getAuthToken(): string | null {
  return memoryToken;
}

function createClientRequestId(): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 12)
      : Math.random().toString(36).slice(2, 10);
  return `req_${Date.now().toString(36)}_${rand}`;
}

export function isStandaloneMode(): boolean {
  return backendMode === 'standalone';
}

export function setManualOfflineState(offline: boolean): void {
  manualOffline = offline;
}

export function isOfflineNow(): boolean {
  return manualOffline || (typeof navigator !== 'undefined' && !navigator.onLine);
}

export class ApiRequestError extends Error {
  status: number;
  setupRequired: boolean;
  isConnectionOrProxyError: boolean;

  constructor(
    message: string,
    options: {
      status?: number;
      setupRequired?: boolean;
      isConnectionOrProxyError?: boolean;
    } = {}
  ) {
    super(message);
    this.name = 'ApiRequestError';
    this.status = options.status ?? 0;
    this.setupRequired = Boolean(options.setupRequired);
    this.isConnectionOrProxyError = Boolean(options.isConnectionOrProxyError);
  }
}

function extractReadableErrorMessage(raw: unknown): string | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed && trimmed !== '[object Object]' ? trimmed : null;
  }
  if (!raw || typeof raw !== 'object') return null;

  const obj = raw as Record<string, unknown>;
  if (typeof obj.error === 'string' && obj.error.trim()) {
    return obj.error.trim();
  }
  if (obj.error && typeof obj.error === 'object') {
    const nested = extractReadableErrorMessage(obj.error);
    if (nested) return nested;
  }
  if (typeof obj.message === 'string' && obj.message.trim()) {
    return obj.message.trim();
  }
  if (typeof obj.detail === 'string' && obj.detail.trim()) {
    return obj.detail.trim();
  }
  if (typeof obj.status === 'string' && obj.status.trim()) {
    return obj.status.trim();
  }
  return null;
}

export function formatErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error) {
    const msg = err.message?.trim();
    if (msg && msg !== '[object Object]') {
      return msg;
    }
  }
  const extracted = extractReadableErrorMessage(err);
  return extracted || fallback;
}

async function runLocalFallback<T>(
  endpoint: string,
  method: string,
  body: unknown,
  skipAuth?: boolean
): Promise<T> {
  const result = await handleLocalApiRequest(
    endpoint,
    method,
    (body && typeof body === 'object' ? body : undefined) as Record<string, unknown> | undefined,
    skipAuth ? null : memoryToken
  );

  if (result.status >= 200 && result.status < 300) {
    return result.body as T;
  }

  const msg = extractReadableErrorMessage(result.body) || `Permintaan gagal (${result.status}).`;
  throw new ApiRequestError(msg, {
    status: result.status,
    setupRequired: Boolean(result.body.setupRequired),
    isConnectionOrProxyError: false,
  });
}

async function rawFetchJson<T>(
  endpoint: string,
  options: { method?: string; body?: unknown; skipAuth?: boolean } = {}
): Promise<T> {
  const method = options.method || 'GET';

  if (backendMode === 'standalone' || (backendMode === 'unknown' && isOfflineNow())) {
    if (backendMode === 'unknown') backendMode = 'standalone';
    return runLocalFallback<T>(endpoint, method, options.body, options.skipAuth);
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (!options.skipAuth && memoryToken) {
    headers.Authorization = `Bearer ${memoryToken}`;
  }

  const isWriteMethod = method !== 'GET' && method !== 'HEAD';
  const hasIdempotencyKey =
    Boolean(options.body && typeof options.body === 'object' && '_clientRequestId' in (options.body as Record<string, unknown>));
  const maxAttempts = isWriteMethod && !hasIdempotencyKey ? 1 : backendMode === 'server' ? 3 : 2;
  let lastStatus = 0;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let res: Response;
    try {
      res = await fetch(endpoint, {
        method,
        headers,
        credentials: 'same-origin',
        cache: 'no-store',
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      });
    } catch (networkErr) {
      if (method === 'GET' && attempt < maxAttempts) {
        await new Promise((resolve) => window.setTimeout(resolve, attempt * 500));
        continue;
      }
      throw networkErr;
    }

    lastStatus = res.status;
    const isFromAppApi = res.headers.get('x-stoklintas-api') === '1';
    const contentType = res.headers.get('content-type') || '';
    const isJson = contentType.includes('application/json');
    const isAuthRedirect = res.redirected && res.url.includes('__cookie_check');

    // Static hosting (Vercel / Netlify / GitHub Pages) returns 404/405 or static HTML
    // without the X-StokLintas-API header. Switch seamlessly to built-in standalone mode.
    const isStaticHostNoBackend =
      backendMode === 'unknown' &&
      !isFromAppApi &&
      !isAuthRedirect &&
      ([404, 405].includes(res.status) || (res.ok && !isJson));

    if (isStaticHostNoBackend) {
      backendMode = 'standalone';
      return runLocalFallback<T>(endpoint, method, options.body, options.skipAuth);
    }

    if (isFromAppApi) {
      backendMode = 'server';
    }

    const data = (isJson ? await res.json().catch(() => ({})) : {}) as {
      error?: unknown;
      message?: unknown;
      setupRequired?: boolean;
    } & T;

    if (res.ok) {
      if (!isJson) {
        if (attempt < maxAttempts) {
          await new Promise((resolve) => window.setTimeout(resolve, attempt * 600));
          continue;
        }
        throw new ApiRequestError(
          isAuthRedirect
            ? 'Sesi pratinjau aplikasi perlu diperbarui. Silakan muat ulang halaman lalu coba masuk kembali.'
            : 'Respons server tidak sesuai format API. Muat ulang halaman lalu coba kembali.',
          { status: res.status, isConnectionOrProxyError: true }
        );
      }
      return data;
    }

    const parsedMessage = extractReadableErrorMessage(data);

    // Retry transient upstream proxy / cold-start 502/503/504 errors
    const isTransientProxyError =
      !isFromAppApi && [502, 503, 504].includes(res.status);
    if (isTransientProxyError && attempt < maxAttempts) {
      await new Promise((resolve) => window.setTimeout(resolve, attempt * 700));
      continue;
    }

    if (!isFromAppApi && [404, 405, 502, 503, 504].includes(res.status)) {
      const detail = parsedMessage ? ` (${parsedMessage})` : '';
      throw new ApiRequestError(
        `Server API backend belum merespons (HTTP ${res.status})${detail}. Pastikan server aplikasi berjalan, lalu muat ulang halaman atau klik Hubungkan Ulang.`,
        { status: res.status, isConnectionOrProxyError: true }
      );
    }

    if (parsedMessage) {
      throw new ApiRequestError(parsedMessage, {
        status: res.status,
        setupRequired: Boolean(data.setupRequired),
        isConnectionOrProxyError: res.status >= 500,
      });
    }

    throw new ApiRequestError(`Permintaan gagal (HTTP ${res.status}).`, {
      status: res.status,
      isConnectionOrProxyError: res.status >= 500,
    });
  }

  throw new ApiRequestError(`Server belum merespons (HTTP ${lastStatus || 503}).`, {
    status: lastStatus || 503,
    isConnectionOrProxyError: true,
  });
}

export async function fetchAuthStatus(): Promise<{
  setupRequired: boolean;
  envAdminConfigured: boolean;
}> {
  return rawFetchJson('/api/auth/status', { skipAuth: true });
}

export async function setupInitialAdmin(payload: {
  id: string;
  displayName: string;
  password: string;
}): Promise<{ token: string; user: UserProfile }> {
  const res = await rawFetchJson<{ token: string; user: UserProfile }>(
    '/api/auth/setup-admin',
    { method: 'POST', body: payload, skipAuth: true }
  );
  setAuthToken(res.token);
  return res;
}

export async function loginWithIdPassword(payload: {
  id: string;
  password: string;
}): Promise<{ token: string; user: UserProfile }> {
  const res = await rawFetchJson<{ token: string; user: UserProfile }>(
    '/api/auth/login',
    { method: 'POST', body: payload, skipAuth: true }
  );
  setAuthToken(res.token);
  return res;
}

export async function fetchSnapshot(): Promise<AppSnapshot> {
  return rawFetchJson<AppSnapshot>('/api/snapshot');
}

/**
 * Direct authenticated mutation for sensitive password-verified operations.
 * Never queues request bodies (which may contain confirmation passwords) into offline storage.
 */
export async function sendAuthenticatedMutation<T>(params: {
  method: 'POST' | 'PATCH';
  endpoint: string;
  body: Record<string, unknown>;
}): Promise<T> {
  if (isOfflineNow() && !isStandaloneMode()) {
    throw new ApiRequestError(
      'Tindakan ini memerlukan koneksi online untuk verifikasi password di server.',
      { status: 0, isConnectionOrProxyError: true }
    );
  }
  return rawFetchJson<T>(params.endpoint, {
    method: params.method,
    body: params.body,
  });
}

export async function mutateOrQueue<T>(params: {
  method: 'POST' | 'PATCH';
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

  try {
    const data = await rawFetchJson<T>(params.endpoint, {
      method: params.method,
      body: payloadWithId,
    });
    return { queuedOffline: false, data };
  } catch (err) {
    if (err instanceof TypeError) {
      // Network failure — queue with the EXACT same clientRequestId so server deduplicates if it had already arrived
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
  if (isOfflineNow() || !memoryToken) {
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
      if (isOfflineNow()) break;
      try {
        const syncedBody: Record<string, unknown> = {
          ...(op.body || {}),
          _clientRequestId: op.id,
          _offlineMeta: {
            offlineRecordedAt: op.createdAt,
            opId: op.id,
          },
        };
        await rawFetchJson(op.endpoint, {
          method: op.method,
          body: syncedBody,
        });
        await removeOfflineOp(op.id);
        syncedCount++;
      } catch (err) {
        if (err instanceof TypeError) {
          // Still disconnected — keep op safely in queue and stop flushing
          break;
        }
        if (
          err instanceof ApiRequestError &&
          (err.isConnectionOrProxyError || err.status === 0 || err.status === 401 || err.status >= 500)
        ) {
          // Transient server/proxy outage or expired session — NEVER drop queued stock input
          break;
        }
        // Deterministic 4xx business validation rejection (e.g., item deleted or invalid) — remove so it does not block later ops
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

/**
 * Subscribe to real-time sync notifications:
 * - Server Mode: SSE stream via fetch with in-memory Bearer token
 * - Standalone Mode: BroadcastChannel cross-tab + local IndexedDB updates
 */
export function subscribeLiveEvents(onSync: () => void): () => void {
  if (backendMode === 'standalone') {
    return subscribeLocalSync(onSync);
  }

  const controller = new AbortController();
  let stopped = false;

  const connect = async () => {
    if (stopped || !memoryToken || isOfflineNow() || isStandaloneMode()) return;
    try {
      const response = await fetch('/api/events', {
        headers: { Authorization: `Bearer ${memoryToken}` },
        credentials: 'same-origin',
        signal: controller.signal,
      });
      if (!response.ok || !response.body) return;
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (!stopped) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          if (line.startsWith('data:')) {
            try {
              const evt = JSON.parse(line.slice(5).trim()) as { type?: string };
              if (evt.type === 'sync') {
                onSync();
              }
            } catch {
              // ignore heartbeat parse
            }
          }
        }
      }
    } catch {
      // Reconnect quietly when back online
    }
    if (!stopped && !isStandaloneMode()) {
      window.setTimeout(() => void connect(), 4000);
    }
  };

  void connect();
  return () => {
    stopped = true;
    controller.abort();
  };
}
