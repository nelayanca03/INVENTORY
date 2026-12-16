import { isOfflineNow, mutateOrQueue } from './apiClient';

export interface CatalogPhotoPreset {
  id: string;
  label: string;
  url: string;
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

async function compressImageToDataUrl(file: File, maxDim = 640): Promise<string> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Gagal memproses gambar pada browser.');
  }
  ctx.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  return canvas.toDataURL('image/jpeg', 0.82);
}

/**
 * Compresses an uploaded image file and persists it in browser IndexedDB
 * for immediate offline availability.
 */
export async function saveLocalPhoto(file: File): Promise<{ photoRef: string; previewUrl: string }> {
  const dataUrl = await compressImageToDataUrl(file);
  const photoId = `ph-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const db = await openPhotoDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(dataUrl, photoId);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
  return { photoRef: `local://${photoId}`, previewUrl: dataUrl };
}

/**
 * Uploads a compressed photo to the server (/api/photos) so the image is shared
 * across ALL locations, branches, and devices immediately. Falls back cleanly
 * to local IndexedDB + offline queue when offline.
 */
export async function uploadSharedPhoto(
  file: File,
  options?: { kodeStok?: string; attachToItem?: boolean }
): Promise<{ photoUrl: string; queuedOffline: boolean }> {
  const dataUrl = await compressImageToDataUrl(file, 720);

  if (isOfflineNow()) {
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
    return { photoUrl: photoRef, queuedOffline: true };
  }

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
    return { photoUrl: photoRef, queuedOffline: true };
  }

  return { photoUrl: res.data.photoUrl, queuedOffline: false };
}

const memoryPhotoCache = new Map<string, string>();

export async function resolvePhotoUrl(photoUrl: string): Promise<string | null> {
  if (!photoUrl) return null;
  if (!photoUrl.startsWith('local://')) {
    return photoUrl;
  }
  const photoId = photoUrl.slice('local://'.length);
  const cached = memoryPhotoCache.get(photoId);
  if (cached) return cached;

  try {
    const db = await openPhotoDb();
    const dataUrl = await new Promise<string | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(photoId);
      req.onsuccess = () => resolve(typeof req.result === 'string' ? req.result : null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    if (dataUrl) {
      memoryPhotoCache.set(photoId, dataUrl);
    }
    return dataUrl;
  } catch {
    return null;
  }
}
