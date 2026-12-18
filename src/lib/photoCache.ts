import { isOfflineNow, mutateOrQueue } from './apiClient';
import { fetchFirestorePhotoDataUrl } from './firebaseBackend';

export interface CatalogPhotoPreset {
  id: string;
  label: string;
  url: string;
}

export interface CloudinaryPublicConfig {
  cloudName: string;
  uploadPreset: string;
  folder: string;
}

export const CATALOG_PHOTO_PRESETS: CatalogPhotoPreset[] = [
  {
    id: 'drill',
    label: 'Bor Cordless 20V',
    url: '/src/assets/images/item_cordless_drill_1797326436619.jpg',
  },
  {
    id: 'helmet',
    label: 'Helm Safety Visor',
    url: '/src/assets/images/item_safety_helmet_1797326436649.jpg',
  },
  {
    id: 'scanner',
    label: 'Scanner Barcode 2D',
    url: '/src/assets/images/item_barcode_scanner_1797326438814.jpg',
  },
  {
    id: 'pallet',
    label: 'Hand Pallet Hidrolik',
    url: '/src/assets/images/item_pallet_jack_1797326438904.jpg',
  },
  {
    id: 'printer',
    label: 'Printer Label Thermal',
    url: '/src/assets/images/item_thermal_printer_1797326437897.jpg',
  },
  {
    id: 'boxes',
    label: 'Kardus & Dispenser Lakban',
    url: '/src/assets/images/item_packaging_boxes_1797326438778.jpg',
  },
];

const DB_NAME = 'stoklintas-photos';
const STORE_NAME = 'photos';
const DB_VERSION = 1;

const ENV_CLOUDINARY: CloudinaryPublicConfig = {
  cloudName: String(import.meta.env.VITE_CLOUDINARY_CLOUD_NAME ?? '').trim(),
  uploadPreset: String(import.meta.env.VITE_CLOUDINARY_UPLOAD_PRESET ?? '').trim(),
  folder: String(import.meta.env.VITE_CLOUDINARY_FOLDER ?? 'stoklintas-master').trim() || 'stoklintas-master',
};

let orgCloudinaryConfig: CloudinaryPublicConfig = {
  cloudName: '',
  uploadPreset: '',
  folder: 'stoklintas-master',
};

let cachedWebpSupport: boolean | null = null;

export function setActiveCloudinaryConfig(next: Partial<CloudinaryPublicConfig>): void {
  orgCloudinaryConfig = {
    cloudName: String(next.cloudName ?? '').trim(),
    uploadPreset: String(next.uploadPreset ?? '').trim(),
    folder: String(next.folder ?? '').trim() || 'stoklintas-master',
  };
}

export function getEffectiveCloudinaryConfig(): CloudinaryPublicConfig {
  if (orgCloudinaryConfig.cloudName && orgCloudinaryConfig.uploadPreset) {
    return orgCloudinaryConfig;
  }
  if (ENV_CLOUDINARY.cloudName && ENV_CLOUDINARY.uploadPreset) {
    return ENV_CLOUDINARY;
  }
  return {
    cloudName: '',
    uploadPreset: '',
    folder: 'stoklintas-master',
  };
}

export function isCloudinaryConfigured(): boolean {
  const cfg = getEffectiveCloudinaryConfig();
  return Boolean(cfg.cloudName && cfg.uploadPreset);
}

function supportsWebpEncode(): boolean {
  if (cachedWebpSupport !== null) return cachedWebpSupport;
  try {
    const c = document.createElement('canvas');
    c.width = 2;
    c.height = 2;
    cachedWebpSupport = c.toDataURL('image/webp', 0.8).startsWith('data:image/webp');
  } catch {
    cachedWebpSupport = false;
  }
  return cachedWebpSupport;
}

function openPhotoDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function putCachedPhoto(key: string, dataUrl: string): Promise<void> {
  memoryPhotoCache.set(key, dataUrl);
  try {
    const db = await openPhotoDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(dataUrl, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // ignore storage quota errors gracefully
  }
}

async function getCachedPhoto(key: string): Promise<string | null> {
  const mem = memoryPhotoCache.get(key);
  if (mem) return mem;
  try {
    const db = await openPhotoDb();
    const dataUrl = await new Promise<string | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(key);
      req.onsuccess = () => resolve(typeof req.result === 'string' ? req.result : null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    if (dataUrl) {
      memoryPhotoCache.set(key, dataUrl);
    }
    return dataUrl;
  } catch {
    return null;
  }
}

async function renderResizedCanvas(file: File, maxDim: number): Promise<HTMLCanvasElement> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    bitmap.close();
    throw new Error('Gagal memproses gambar pada browser.');
  }
  ctx.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  return canvas;
}

function canvasToBlob(canvas: HTMLCanvasElement, mimeType: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mimeType, quality);
  });
}

/**
 * Produces a crisp 900px WebP (or JPEG fallback) blob for Cloudinary Free CDN.
 * Typical size: 50-110 KB, ideal for 1,000+ sharp catalog photos.
 */
async function compressImageForCloudinary(
  file: File,
  maxDim = 900,
  quality = 0.82
): Promise<{ blob: Blob; filename: string }> {
  const canvas = await renderResizedCanvas(file, maxDim);
  const preferWebp = supportsWebpEncode();
  const primaryMime = preferWebp ? 'image/webp' : 'image/jpeg';
  let blob = await canvasToBlob(canvas, primaryMime, quality);
  if (!blob) {
    blob = await canvasToBlob(canvas, 'image/jpeg', 0.8);
  }
  if (!blob) {
    throw new Error('Gagal mengompresi gambar pada browser.');
  }
  if (blob.size > 450_000) {
    const smaller = await canvasToBlob(canvas, blob.type || primaryMime, 0.68);
    if (smaller && smaller.size < blob.size) {
      blob = smaller;
    }
  }
  const ext = blob.type === 'image/webp' ? 'webp' : 'jpg';
  return { blob, filename: `photo.${ext}` };
}

/**
 * Produces an ultra-compact WebP (or JPEG fallback) data URL for offline caching
 * and Firestore Spark fallback (~30-60 KB, minimizing Firestore read/write units).
 */
async function compressImageToDataUrl(file: File, maxDim = 480, quality = 0.68): Promise<string> {
  const canvas = await renderResizedCanvas(file, maxDim);
  const mimeType = supportsWebpEncode() ? 'image/webp' : 'image/jpeg';
  let result = canvas.toDataURL(mimeType, quality);
  if (result.length > 180_000) {
    result = canvas.toDataURL(mimeType, 0.52);
  }
  if (result.length > 280_000) {
    const smallerCanvas = await renderResizedCanvas(file, 360);
    result = smallerCanvas.toDataURL(mimeType, 0.52);
  }
  return result;
}

function optimizeCloudinaryDeliveryUrl(secureUrl: string): string {
  const trimmed = secureUrl.trim();
  if (!trimmed.startsWith('https://res.cloudinary.com/')) return trimmed;
  if (trimmed.includes('/image/upload/f_auto')) return trimmed;
  return trimmed.replace('/image/upload/', '/image/upload/f_auto,q_auto,w_900/');
}

function translateCloudinaryError(rawMessage: string): string {
  const lower = rawMessage.toLowerCase();
  if (lower.includes('cloud_name') || lower.includes('invalid cloud')) {
    return 'Cloud Name Cloudinary tidak ditemukan. Periksa kembali Cloud Name di dashboard Cloudinary.';
  }
  if (lower.includes('upload preset') && (lower.includes('not found') || lower.includes('must be specified'))) {
    return 'Nama Upload Preset tidak ditemukan di Cloudinary. Pastikan ejaan preset persis sama.';
  }
  if (lower.includes('whitelisted for unsigned') || lower.includes('unsigned')) {
    return 'Upload Preset belum diatur ke mode Unsigned. Ubah Signing Mode menjadi "Unsigned" di Cloudinary.';
  }
  return `Upload Cloudinary ditolak: ${rawMessage}`;
}

async function uploadBlobToCloudinary(
  blob: Blob,
  filename: string,
  config: CloudinaryPublicConfig,
  kodeStok?: string
): Promise<string> {
  const cloudName = config.cloudName.trim();
  const uploadPreset = config.uploadPreset.trim();
  const folder = config.folder.trim() || 'stoklintas-master';

  const formData = new FormData();
  formData.append('file', blob, filename);
  formData.append('upload_preset', uploadPreset);
  if (folder) {
    formData.append('folder', folder);
  }
  if (kodeStok) {
    const safeTag = kodeStok.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40);
    if (safeTag) {
      formData.append('context', `kode_stok=${safeTag}`);
    }
  }

  const endpoint = `https://api.cloudinary.com/v1_1/${encodeURIComponent(cloudName)}/image/upload`;
  const resp = await fetch(endpoint, {
    method: 'POST',
    body: formData,
  });

  const payload = (await resp.json().catch(() => ({}))) as {
    secure_url?: string;
    error?: { message?: string };
  };

  if (!resp.ok || !payload.secure_url) {
    const errMsg = payload.error?.message || `HTTP ${resp.status}`;
    throw new Error(translateCloudinaryError(errMsg));
  }

  const optimizedUrl = optimizeCloudinaryDeliveryUrl(payload.secure_url);
  if (optimizedUrl.length > 500) {
    return payload.secure_url.slice(0, 500);
  }
  return optimizedUrl;
}

/**
 * Verifies a Cloudinary Cloud Name + Unsigned Upload Preset live by uploading a tiny
 * 2x2 test image directly from the browser (zero API key or secret required).
 */
export async function testCloudinaryUploadConfig(config: CloudinaryPublicConfig): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = 2;
  canvas.height = 2;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, 2, 2);
  }
  const blob = await canvasToBlob(canvas, 'image/png', 0.9);
  if (!blob) {
    throw new Error('Gagal menyiapkan gambar uji pada browser.');
  }
  await uploadBlobToCloudinary(blob, 'stoklintas-connection-test.png', config);
}

/**
 * Compresses an uploaded image file and persists it in browser IndexedDB
 * for immediate offline availability.
 */
export async function saveLocalPhoto(file: File): Promise<{ photoRef: string; previewUrl: string }> {
  const dataUrl = await compressImageToDataUrl(file);
  const photoId = `ph-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  await putCachedPhoto(photoId, dataUrl);
  return { photoRef: `local://${photoId}`, previewUrl: dataUrl };
}

export type PhotoStorageEngine = 'cloudinary' | 'firestore' | 'offline_queue';

/**
 * Uploads an optimized photo to Cloudinary Free (primary when configured: crisp 900px
 * WebP/JPEG CDN URL stored in Firestore Master, zero Firestore image quota) with
 * automatic fallback to compact Firestore Spark (/item_photos) + IndexedDB cache.
 */
export async function uploadSharedPhoto(
  file: File,
  options?: { kodeStok?: string; attachToItem?: boolean }
): Promise<{ photoUrl: string; queuedOffline: boolean; engine: PhotoStorageEngine }> {
  if (isOfflineNow()) {
    const dataUrl = await compressImageToDataUrl(file, 480, 0.68);
    const { photoRef } = await saveLocalPhoto(file);
    if (options?.attachToItem && options.kodeStok) {
      await mutateOrQueue({
        method: 'POST',
        endpoint: '/api/photos',
        body: {
          dataUrl,
          kodeStok: options.kodeStok,
          attachToItem: true,
        },
        label: `Unggah foto ${options.kodeStok}`,
      });
    }
    return { photoUrl: photoRef, queuedOffline: true, engine: 'offline_queue' };
  }

  // 1. Primary path: Cloudinary Free (unsigned upload, URL-only saved to Firestore Master)
  const cloudCfg = getEffectiveCloudinaryConfig();
  if (cloudCfg.cloudName && cloudCfg.uploadPreset) {
    try {
      const { blob, filename } = await compressImageForCloudinary(file, 900, 0.82);
      const cloudinaryUrl = await uploadBlobToCloudinary(blob, filename, cloudCfg, options?.kodeStok);
      if (options?.attachToItem && options.kodeStok) {
        await mutateOrQueue({
          method: 'PATCH',
          endpoint: `/api/items/${encodeURIComponent(options.kodeStok)}`,
          body: { photoUrl: cloudinaryUrl },
          label: `Perbarui foto ${options.kodeStok}`,
        });
      }
      return { photoUrl: cloudinaryUrl, queuedOffline: false, engine: 'cloudinary' };
    } catch {
      // If Cloudinary is temporarily unreachable or preset was altered, fall back cleanly to
      // compact Firestore so branch staff are never blocked from saving a product photo.
    }
  }

  // 2. Fallback path: Ultra-compact WebP/JPEG stored in Firestore Spark /item_photos + IndexedDB
  const dataUrl = await compressImageToDataUrl(file, 480, 0.68);
  const res = await mutateOrQueue<{ photoUrl: string }>({
    method: 'POST',
    endpoint: '/api/photos',
    body: {
      dataUrl,
      kodeStok: options?.kodeStok,
      attachToItem: Boolean(options?.attachToItem),
    },
    label: `Unggah foto ${options?.kodeStok || 'barang'}`,
  });

  if (res.queuedOffline || !res.data?.photoUrl) {
    const { photoRef } = await saveLocalPhoto(file);
    return { photoUrl: photoRef, queuedOffline: true, engine: 'offline_queue' };
  }

  // Warm local IndexedDB cache immediately so no extra Firestore read is needed on this device
  if (res.data.photoUrl.startsWith('fbphoto://')) {
    const photoId = res.data.photoUrl.slice('fbphoto://'.length);
    await putCachedPhoto(`fb_${photoId}`, dataUrl);
  }

  return { photoUrl: res.data.photoUrl, queuedOffline: false, engine: 'firestore' };
}

const memoryPhotoCache = new Map<string, string>();
const inflightPhotoFetches = new Map<string, Promise<string | null>>();

export async function resolvePhotoUrl(photoUrl: string): Promise<string | null> {
  if (!photoUrl) return null;

  if (photoUrl.startsWith('local://')) {
    const photoId = photoUrl.slice('local://'.length);
    return getCachedPhoto(photoId);
  }

  if (photoUrl.startsWith('fbphoto://')) {
    const photoId = photoUrl.slice('fbphoto://'.length);
    const cacheKey = `fb_${photoId}`;
    const cached = await getCachedPhoto(cacheKey);
    if (cached) return cached;

    const existingFetch = inflightPhotoFetches.get(cacheKey);
    if (existingFetch) return existingFetch;

    const req = fetchFirestorePhotoDataUrl(photoId)
      .then(async (dataUrl) => {
        if (dataUrl) {
          await putCachedPhoto(cacheKey, dataUrl);
        }
        return dataUrl;
      })
      .finally(() => {
        inflightPhotoFetches.delete(cacheKey);
      });

    inflightPhotoFetches.set(cacheKey, req);
    return req;
  }

  return photoUrl;
}
