import type { AppSnapshot, UserProfile } from '../types';
import {
  enqueueOfflineOp,
  listOfflineOps,
  removeOfflineOp,
} from './offlineStore';

// Session token is kept strictly in memory (never localStorage or sessionStorage)
let memoryToken: string | null = null;
let manualOffline = false;

export function setAuthToken(token: string | null): void {
  memoryToken = token;
}

export function getAuthToken(): string | null {
  return memoryToken;
}

export function setManualOfflineState(offline: boolean): void {
  manualOffline = offline;
}

export function isOfflineNow(): boolean {
  return manualOffline || (typeof navigator !== 'undefined' && !navigator.onLine);
}

async function rawFetchJson<T>(
  endpoint: string,
  options: { method?: string; body?: unknown; skipAuth?: boolean } = {}
): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (!options.skipAuth && memoryToken) {
    headers.Authorization = `Bearer ${memoryToken}`;
  }

  const maxAttempts = 3;
  let lastStatus = 0;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await fetch(endpoint, {
      method: options.method || 'GET',
      headers,
      cache: 'no-store',
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });

    lastStatus = res.status;
    const contentType = res.headers.get('content-type') || '';
    const isJson = contentType.includes('application/json');
    const data = (isJson ? await res.json().catch(() => ({})) : {}) as {
      error?: string;
    } & T;

    if (res.ok) {
      if (!isJson) {
        if (attempt < maxAttempts) {
          await new Promise((resolve) => window.setTimeout(resolve, attempt * 700));
          continue;
        }
        throw new Error(
          'Respons server tidak sesuai format API. Muat ulang halaman lalu coba kembali.'
        );
      }
      return data;
    }

    // If the proxy/container is mid-restart, it may briefly return non-JSON 404/502/503/504.
    const isTransientProxyMiss =
      !isJson && !data.error && [404, 502, 503, 504].includes(res.status);
    if (isTransientProxyMiss && attempt < maxAttempts) {
      await new Promise((resolve) => window.setTimeout(resolve, attempt * 700));
      continue;
    }

    if (data.error) {
      throw new Error(data.error);
    }
    if (res.status === 404 && !isJson) {
      throw new Error(
        'Server API belum merespons (404). Tunggu beberapa detik atau muat ulang halaman lalu coba lagi.'
      );
    }
    throw new Error(`Permintaan gagal (${res.status}).`);
  }

  throw new Error(`Permintaan gagal (${lastStatus || 503}).`);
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

export async function mutateOrQueue<T>(params: {
  method: 'POST' | 'PATCH';
  endpoint: string;
  body: Record<string, unknown>;
  label: string;
}): Promise<{ queuedOffline: boolean; data?: T }> {
  if (isOfflineNow()) {
    await enqueueOfflineOp({
      method: params.method,
      endpoint: params.endpoint,
      body: params.body,
      label: params.label,
    });
    return { queuedOffline: true };
  }

  try {
    const data = await rawFetchJson<T>(params.endpoint, {
      method: params.method,
      body: params.body,
    });
    return { queuedOffline: false, data };
  } catch (err) {
    if (err instanceof TypeError) {
      // Network failure — queue automatically for offline sync
      await enqueueOfflineOp({
        method: params.method,
        endpoint: params.endpoint,
        body: params.body,
        label: params.label,
      });
      return { queuedOffline: true };
    }
    throw err;
  }
}

export async function flushOfflineQueue(): Promise<{
  syncedCount: number;
  failedCount: number;
}> {
  if (isOfflineNow() || !memoryToken) {
    return { syncedCount: 0, failedCount: 0 };
  }
  const pending = await listOfflineOps();
  let syncedCount = 0;
  let failedCount = 0;

  for (const op of pending) {
    try {
      await rawFetchJson(op.endpoint, {
        method: op.method,
        body: op.body,
      });
      await removeOfflineOp(op.id);
      syncedCount++;
    } catch (err) {
      if (err instanceof TypeError) {
        // Still disconnected — stop flushing
        break;
      }
      // Server rejected a stale/invalid offline op — remove so it doesn't block queue
      await removeOfflineOp(op.id);
      failedCount++;
    }
  }
  return { syncedCount, failedCount };
}

/**
 * Subscribe to real-time server sync notifications using fetch streaming
 * with the in-memory Bearer token (no cookies or query-string tokens).
 */
export function subscribeLiveEvents(onSync: () => void): () => void {
  const controller = new AbortController();
  let stopped = false;

  const connect = async () => {
    if (stopped || !memoryToken || isOfflineNow()) return;
    try {
      const response = await fetch('/api/events', {
        headers: { Authorization: `Bearer ${memoryToken}` },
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
    if (!stopped) {
      window.setTimeout(() => void connect(), 4000);
    }
  };

  void connect();
  return () => {
    stopped = true;
    controller.abort();
  };
}
