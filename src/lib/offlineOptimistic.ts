import {
  computeSaldoAkhir,
  sanitizeKodeStok,
  sanitizeLocationCode,
  sanitizeLocationSections,
  type AppSnapshot,
  type InventoryItem,
  type LocationDoc,
  type MutationType,
  type OpnameEntry,
  type OpnameLiveEntry,
  type OpnameLogAction,
  type OpnameLogEntry,
  type OpnameSession,
  type StockLedger,
  type StockMutation,
  type StockTransfer,
  type UserProfile,
  type UserRole,
} from '../types';
import type { OfflineQueuedOp } from './offlineStore';

function clampInt(raw: unknown, max = 10_000_000): number {
  const n = Math.round(Number(raw ?? 0));
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(max, n);
}

function findOrCreateLedger(
  ledgers: StockLedger[],
  kodeStok: string,
  locationId: string,
  actorId: string,
  timestamp: string
): StockLedger {
  const id = `${kodeStok}__${locationId}`;
  let existing = ledgers.find((l) => l.id === id);
  if (!existing) {
    existing = {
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
      updatedAt: timestamp,
    };
    ledgers.push(existing);
  }
  return existing;
}

/**
 * Pure optimistic projection: replays pending offline queue operations on top of the last
 * known online snapshot so users immediately see their stock additions/adjustments/transfers/
 * opnames reflected in the UI while offline, without mutating the online server until reconnect.
 */
export function applyPendingOpsToSnapshot(
  base: AppSnapshot,
  pendingOps: OfflineQueuedOp[],
  profile: UserProfile | null
): AppSnapshot {
  if (!pendingOps || pendingOps.length === 0) return base;

  const actorId = profile?.id || 'offline-user';
  const actorName = profile?.displayName || 'Petugas (Offline)';

  const next: AppSnapshot = {
    ...base,
    locations: base.locations.map((l) => ({ ...l })),
    items: base.items.map((i) => ({ ...i })),
    stockLevels: base.stockLevels.map((s) => ({ ...s })),
    opnameSessions: (base.opnameSessions || []).map((s) => ({
      ...s,
      entries: s.entries.map((e) => ({ ...e })),
    })),
    opnameLogs: (base.opnameLogs || []).map((l) => ({ ...l })),
    opnameLiveEntries: (base.opnameLiveEntries || []).map((e) => ({ ...e })),
    transfers: (base.transfers || []).map((t) => ({ ...t })),
    mutations: (base.mutations || []).map((m) => ({ ...m })),
    users: (base.users || []).map((u) => ({ ...u })),
  };

  const seenOpIds = new Set<string>();
  for (const op of pendingOps) {
    if (seenOpIds.has(op.id)) continue;
    seenOpIds.add(op.id);
    const body = op.body || {};
    const cleanPath = op.endpoint.split('?')[0];
    const ts = op.createdAt;

    // 1. Create Master Item (+ initial stock)
    if (op.method === 'POST' && cleanPath === '/api/items') {
      const kodeStok = sanitizeKodeStok(String(body.kodeStok ?? ''));
      const name = String(body.name ?? '').trim();
      if (!kodeStok || !name) continue;

      if (!next.items.some((i) => i.kodeStok === kodeStok)) {
        const category = String(body.category ?? '').trim() || 'GUDANG STOCK';
        const newItem: InventoryItem = {
          kodeStok,
          name,
          category,
          subCategory: String(body.subCategory ?? '').trim() || category,
          unit: String(body.unit ?? '').trim() || 'PCS',
          unitPrice: clampInt(body.unitPrice, 1_000_000_000),
          minStock: clampInt(body.minStock, 1_000_000),
          description: String(body.description ?? '').trim(),
          photoUrl: String(body.photoUrl ?? '').trim(),
          active: true,
          createdBy: actorId,
          createdAt: ts,
          updatedAt: ts,
        };
        next.items.push(newItem);
      }

      const initialStocks = Array.isArray(body.initialStocks)
        ? (body.initialStocks as { locationId?: string; qty?: number; section?: string }[])
        : [];
      for (const entry of initialStocks) {
        const locId = String(entry.locationId ?? '').trim();
        const qty = clampInt(entry.qty);
        const section = String(entry.section ?? '').trim().slice(0, 60);
        if (!locId || qty <= 0) continue;
        const ledger = findOrCreateLedger(next.stockLevels, kodeStok, locId, actorId, ts);
        ledger.awal = qty;
        ledger.fisik = qty;
        ledger.updatedBy = actorId;
        ledger.updatedAt = ts;

        const mut: StockMutation = {
          id: `pending-${op.id}-${locId}`,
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
            ? `[Bagian: ${section}] Stok awal saat input barang baru (menunggu sinkron online)`
            : 'Stok awal saat input barang baru (menunggu sinkron online)',
          actorId,
          actorName,
          createdAt: ts,
          syncedFromOffline: true,
          offlineRecordedAt: ts,
          pendingSync: true,
        };
        next.mutations.unshift(mut);
      }
      continue;
    }

    // 2. Edit Master Item
    const itemPatchMatch = /^\/api\/items\/([^/]+)$/.exec(cleanPath);
    if (op.method === 'PATCH' && itemPatchMatch) {
      const kodeStok = sanitizeKodeStok(decodeURIComponent(itemPatchMatch[1]));
      const target = next.items.find((i) => i.kodeStok === kodeStok);
      if (target) {
        if (typeof body.name === 'string' && body.name.trim()) target.name = body.name.trim();
        if (typeof body.category === 'string' && body.category.trim()) target.category = body.category.trim();
        if (typeof body.subCategory === 'string' && body.subCategory.trim()) target.subCategory = body.subCategory.trim();
        if (typeof body.unit === 'string' && body.unit.trim()) target.unit = body.unit.trim();
        if (body.unitPrice !== undefined) target.unitPrice = clampInt(body.unitPrice, 1_000_000_000);
        if (body.minStock !== undefined) target.minStock = clampInt(body.minStock, 1_000_000);
        if (typeof body.description === 'string') target.description = body.description.trim();
        if (typeof body.photoUrl === 'string') target.photoUrl = body.photoUrl.trim();
        target.updatedAt = ts;
      }
      continue;
    }

    // 3. Stock Adjustment (Barang Masuk, Retur, Costing, Opname Fisik)
    if (op.method === 'POST' && cleanPath === '/api/stock/adjust') {
      const kodeStok = sanitizeKodeStok(String(body.kodeStok ?? ''));
      const locationId = String(body.locationId ?? '').trim();
      const mode = String(body.mode ?? '') as MutationType;
      const amount = clampInt(body.amount);
      const item = next.items.find((i) => i.kodeStok === kodeStok);
      if (!kodeStok || !locationId) continue;

      const ledger = findOrCreateLedger(next.stockLevels, kodeStok, locationId, actorId, ts);
      const saldoBefore = computeSaldoAkhir(ledger);
      const fisikBefore = ledger.fisik;
      let delta = 0;
      let qtyBefore = saldoBefore;
      let qtyAfter = saldoBefore;

      if (mode === 'stock_in') {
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
        continue;
      }

      ledger.updatedBy = actorId;
      ledger.updatedAt = ts;

      next.mutations.unshift({
        id: `pending-${op.id}`,
        kodeStok,
        itemName: item?.name || kodeStok,
        locationId,
        type: mode,
        qtyBefore,
        delta,
        qtyAfter,
        referenceCode: String(body.referenceCode ?? '').trim() || 'OFFLINE-ADJ',
        transferId: '',
        notes: String(body.notes ?? '').trim(),
        actorId,
        actorName,
        createdAt: ts,
        syncedFromOffline: true,
        offlineRecordedAt: ts,
        pendingSync: true,
      });
      continue;
    }

    // 4. Inter-Location Transfer
    if (op.method === 'POST' && cleanPath === '/api/transfers') {
      const kodeStok = sanitizeKodeStok(String(body.kodeStok ?? ''));
      const fromLocationId = String(body.fromLocationId ?? '').trim();
      const toLocationId = String(body.toLocationId ?? '').trim();
      const qty = clampInt(body.qty);
      if (!kodeStok || !fromLocationId || !toLocationId || qty <= 0) continue;

      const item = next.items.find((i) => i.kodeStok === kodeStok);
      const fromLoc = next.locations.find((l) => l.id === fromLocationId);
      const toLoc = next.locations.find((l) => l.id === toLocationId);

      const fromLedger = findOrCreateLedger(next.stockLevels, kodeStok, fromLocationId, actorId, ts);
      const toLedger = findOrCreateLedger(next.stockLevels, kodeStok, toLocationId, actorId, ts);

      const fromBefore = fromLedger.fisik;
      const toBefore = toLedger.fisik;

      fromLedger.costingTransfer += qty;
      fromLedger.fisik = Math.max(0, fromLedger.fisik - qty);
      fromLedger.updatedBy = actorId;
      fromLedger.updatedAt = ts;

      toLedger.barangMasuk += qty;
      toLedger.fisik += qty;
      toLedger.updatedBy = actorId;
      toLedger.updatedAt = ts;

      const transferId = `pending-${op.id}`;
      const transferCode = 'OFFLINE-TRF';
      const notes = String(body.notes ?? '').trim();

      const transfer: StockTransfer = {
        id: transferId,
        transferCode,
        kodeStok,
        itemName: item?.name || kodeStok,
        fromLocationId,
        toLocationId,
        qty,
        notes,
        createdBy: actorId,
        createdByName: actorName,
        createdAt: ts,
        syncedFromOffline: true,
        offlineRecordedAt: ts,
        pendingSync: true,
      };
      next.transfers.unshift(transfer);

      next.mutations.unshift({
        id: `pending-in-${op.id}`,
        kodeStok,
        itemName: item?.name || kodeStok,
        locationId: toLocationId,
        type: 'transfer_in',
        qtyBefore: toBefore,
        delta: qty,
        qtyAfter: toLedger.fisik,
        referenceCode: transferCode,
        transferId,
        notes: notes || `Diterima dari ${fromLoc?.code || fromLocationId} (offline)`,
        actorId,
        actorName,
        createdAt: ts,
        syncedFromOffline: true,
        offlineRecordedAt: ts,
        pendingSync: true,
      });

      next.mutations.unshift({
        id: `pending-out-${op.id}`,
        kodeStok,
        itemName: item?.name || kodeStok,
        locationId: fromLocationId,
        type: 'transfer_out',
        qtyBefore: fromBefore,
        delta: -qty,
        qtyAfter: fromLedger.fisik,
        referenceCode: transferCode,
        transferId,
        notes: notes || `Dikirim ke ${toLoc?.code || toLocationId} (offline)`,
        actorId,
        actorName,
        createdAt: ts,
        syncedFromOffline: true,
        offlineRecordedAt: ts,
        pendingSync: true,
      });
      continue;
    }

    // 5. Opname Session Finish (/api/opname)
    if (op.method === 'POST' && cleanPath === '/api/opname') {
      const locationId = String(body.locationId ?? '').trim();
      const checkDate = String(body.checkDate ?? '').trim();
      const sessionNotes = String(body.notes ?? '').trim();
      const applyToLiveStock = body.applyToLiveStock !== false;
      const rawEntries = Array.isArray(body.entries) ? (body.entries as Record<string, unknown>[]) : [];
      if (!locationId || !checkDate || rawEntries.length === 0) continue;

      const loc = next.locations.find((l) => l.id === locationId);
      const sessionId = `${locationId}__${checkDate}`;
      const existingIdx = next.opnameSessions.findIndex((s) => s.id === sessionId);
      const mergedMap = new Map<string, OpnameEntry>();
      if (existingIdx >= 0) {
        for (const prev of next.opnameSessions[existingIdx].entries) {
          mergedMap.set(prev.kodeStok, { ...prev });
        }
      }

      for (const raw of rawEntries) {
        const kodeStok = sanitizeKodeStok(String(raw?.kodeStok ?? ''));
        if (!kodeStok) continue;
        const item = next.items.find((i) => i.kodeStok === kodeStok);
        const fisikAwal = clampInt(raw?.fisikAwal);
        const fisikSesudah = clampInt(raw?.fisikSesudah);
        const entryNotes = String(raw?.notes ?? '').trim();

        mergedMap.set(kodeStok, { kodeStok, fisikAwal, fisikSesudah, notes: entryNotes });

        if (applyToLiveStock) {
          const ledger = findOrCreateLedger(next.stockLevels, kodeStok, locationId, actorId, ts);
          ledger.awal = fisikSesudah;
          ledger.barangMasuk = 0;
          ledger.btRetur = 0;
          ledger.costingPecah = 0;
          ledger.costingRusak = 0;
          ledger.costingPemakaian = 0;
          ledger.costingTransfer = 0;
          ledger.costingLainnya = 0;
          ledger.fisik = fisikSesudah;
          ledger.updatedBy = actorId;
          ledger.updatedAt = ts;
        }

        const delta = fisikSesudah - fisikAwal;
        next.opnameLogs!.unshift({
          id: `pending-olog-${op.id}-${kodeStok}`,
          locationId,
          locationCode: loc?.code || locationId,
          locationName: loc?.name || locationId,
          checkDate,
          kodeStok,
          itemName: item?.name || kodeStok,
          action: 'save_opname',
          delta,
          totalBefore: fisikAwal,
          totalAfter: fisikSesudah,
          spot: '',
          notes: entryNotes || sessionNotes || `Opname offline ${checkDate}`,
          actorId,
          actorName,
          createdAt: ts,
          syncedFromOffline: true,
          offlineRecordedAt: ts,
          pendingSync: true,
        });

        if (delta !== 0 || existingIdx < 0) {
          next.mutations.unshift({
            id: `pending-omut-${op.id}-${kodeStok}`,
            kodeStok,
            itemName: item?.name || kodeStok,
            locationId,
            type: 'opname',
            qtyBefore: fisikAwal,
            delta,
            qtyAfter: fisikSesudah,
            referenceCode: `OPN-${checkDate.replace(/-/g, '')}`,
            transferId: '',
            notes: entryNotes || sessionNotes || `Opname offline ${checkDate}`,
            actorId,
            actorName,
            createdAt: ts,
            syncedFromOffline: true,
            offlineRecordedAt: ts,
            pendingSync: true,
          });
        }
      }

      const sessionRecord: OpnameSession = {
        id: sessionId,
        locationId,
        checkDate,
        entries: Array.from(mergedMap.values()),
        notes: sessionNotes,
        updatedBy: actorId,
        updatedByName: actorName,
        updatedAt: ts,
      };
      if (existingIdx >= 0) {
        next.opnameSessions[existingIdx] = sessionRecord;
      } else {
        next.opnameSessions.unshift(sessionRecord);
      }

      // Cascade closing count (fisikSesudah) into the immediately next saved session's fisikAwal
      const futureSessions = next.opnameSessions
        .filter((s) => s.locationId === locationId && s.checkDate > checkDate)
        .sort((a, b) => a.checkDate.localeCompare(b.checkDate));
      if (futureSessions.length > 0) {
        const pendingCascade = new Map<string, number>();
        for (const [k, v] of mergedMap.entries()) {
          pendingCascade.set(k, v.fisikSesudah);
        }
        for (const fut of futureSessions) {
          if (pendingCascade.size === 0) break;
          fut.entries = fut.entries.map((ent) => {
            const newAwal = pendingCascade.get(ent.kodeStok);
            if (newAwal === undefined) return ent;
            pendingCascade.delete(ent.kodeStok);
            return { ...ent, fisikAwal: newAwal };
          });
        }
      }

      next.opnameSessions.sort((a, b) => b.checkDate.localeCompare(a.checkDate));
      continue;
    }

    // 6. Opname Per-Item Step Audit Log (/api/opname/log)
    if (op.method === 'POST' && cleanPath === '/api/opname/log') {
      const locationId = String(body.locationId ?? '').trim();
      const checkDate = String(body.checkDate ?? '').trim();
      const kodeStok = sanitizeKodeStok(String(body.kodeStok ?? ''));
      if (!locationId || !kodeStok) continue;

      const loc = next.locations.find((l) => l.id === locationId);
      const item = next.items.find((i) => i.kodeStok === kodeStok);
      const action: OpnameLogAction = body.action === 'subtract' ? 'subtract' : 'add';
      const entry: OpnameLogEntry = {
        id: `pending-step-${op.id}`,
        locationId,
        locationCode: loc?.code || locationId,
        locationName: loc?.name || locationId,
        checkDate,
        kodeStok,
        itemName: item?.name || kodeStok,
        action,
        delta: Math.round(Number(body.delta ?? 0)) || 0,
        totalBefore: clampInt(body.totalBefore),
        totalAfter: clampInt(body.totalAfter),
        spot: String(body.spot ?? '').trim(),
        notes: String(body.notes ?? '').trim(),
        actorId,
        actorName,
        createdAt: ts,
        syncedFromOffline: true,
        offlineRecordedAt: ts,
        pendingSync: true,
      };
      next.opnameLogs!.unshift(entry);
      continue;
    }

    // 6b. Collaborative Live Opname Entries (/api/opname/live-entry)
    if (op.method === 'POST' && cleanPath === '/api/opname/live-entry') {
      const locationId = String(body.locationId ?? '').trim();
      const checkDate = String(body.checkDate ?? '').trim();
      const kodeStok = sanitizeKodeStok(String(body.kodeStok ?? ''));
      if (!locationId || !kodeStok) continue;
      const item = next.items.find((i) => i.kodeStok === kodeStok);
      const entryId =
        String(body.entryId ?? '')
          .trim()
          .replace(/[^a-zA-Z0-9_-]/g, '') || `pending-live-${op.id}`;
      if (!next.opnameLiveEntries!.some((e) => e.id === entryId)) {
        const liveEntry: OpnameLiveEntry = {
          id: entryId,
          locationId,
          checkDate,
          kodeStok,
          itemName: item?.name || String(body.itemName ?? kodeStok),
          section: String(body.section ?? '').trim().slice(0, 60),
          delta: Math.round(Number(body.delta ?? 0)) || 0,
          notes: String(body.notes ?? '').trim().slice(0, 200),
          actorId,
          actorName,
          createdAt: ts,
          pendingSync: true,
        };
        next.opnameLiveEntries!.unshift(liveEntry);
      }
      continue;
    }

    const delLiveMatch =
      op.method === 'DELETE' ? /^\/api\/opname\/live-entry\/([^/]+)$/.exec(cleanPath) : null;
    if (delLiveMatch) {
      const targetId = decodeURIComponent(delLiveMatch[1]).trim();
      next.opnameLiveEntries = (next.opnameLiveEntries || []).filter((e) => e.id !== targetId);
      continue;
    }

    // 7. Settings & Locations
    if (op.method === 'PATCH' && cleanPath === '/api/settings/transfer-policy') {
      if (typeof body.allowInsufficientStockTransfer === 'boolean') {
        next.allowInsufficientStockTransfer = body.allowInsufficientStockTransfer;
      }
      continue;
    }

    if (op.method === 'PATCH' && cleanPath === '/api/settings/period') {
      const label = String(body.periodLabel ?? '').trim();
      if (label) next.periodLabel = label;
      continue;
    }

    if (op.method === 'POST' && cleanPath === '/api/locations') {
      const code = sanitizeLocationCode(String(body.code ?? ''));
      const name = String(body.name ?? '').trim();
      if (code && name && !next.locations.some((l) => l.code === code)) {
        const loc: LocationDoc = {
          id: `pending-${op.id}`,
          code,
          name,
          city: String(body.city ?? '').trim(),
          address: String(body.address ?? '').trim(),
          sections: sanitizeLocationSections(body.sections),
          active: true,
          createdBy: actorId,
          createdAt: ts,
          updatedAt: ts,
        };
        next.locations.push(loc);
      }
      continue;
    }

    const locPatchMatch = /^\/api\/locations\/([^/]+)$/.exec(cleanPath);
    if (op.method === 'PATCH' && locPatchMatch) {
      const locId = decodeURIComponent(locPatchMatch[1]);
      const target = next.locations.find((l) => l.id === locId);
      if (target) {
        if (typeof body.active === 'boolean') target.active = body.active;
        if (typeof body.name === 'string' && body.name.trim()) target.name = body.name.trim();
        if (typeof body.city === 'string') target.city = body.city.trim();
        if (typeof body.address === 'string') target.address = body.address.trim();
        if (body.sections !== undefined) {
          target.sections = sanitizeLocationSections(body.sections);
        }
        target.updatedAt = ts;
      }
      continue;
    }

    const userPatchMatch = /^\/api\/users\/([^/]+)$/.exec(cleanPath);
    if (op.method === 'PATCH' && userPatchMatch) {
      const targetId = decodeURIComponent(userPatchMatch[1]);
      const target = next.users.find((u) => u.id === targetId);
      if (target) {
        if (typeof body.role === 'string') target.role = body.role as UserRole;
        if (typeof body.active === 'boolean') target.active = body.active;
        if (target.role === 'central_admin') {
          target.allowedLocationIds = [];
          target.branchId = '';
        } else if (Array.isArray(body.allowedLocationIds)) {
          const cleanIds = (body.allowedLocationIds as unknown[])
            .map((id) => String(id ?? '').trim())
            .filter(Boolean);
          target.allowedLocationIds = cleanIds;
          target.branchId = cleanIds[0] || '';
        }
        target.updatedAt = ts;
      }
      continue;
    }

    // 8. Bulk Import (Location Stock)
    if (op.method === 'POST' && cleanPath === '/api/import') {
      const targetLocationId = String(body.locationId ?? '').trim();
      const mode = body.mode === 'add' ? 'add' : 'set';
      const rows = Array.isArray(body.rows) ? (body.rows as Record<string, unknown>[]) : [];
      if (!targetLocationId || rows.length === 0) continue;

      const seenInBatch = new Set<string>();
      for (const raw of rows) {
        const kodeStok = sanitizeKodeStok(String(raw?.productCode ?? raw?.kodeStok ?? ''));
        const name = String(raw?.productName ?? raw?.name ?? '').trim().slice(0, 140);
        if (kodeStok.length < 2 || name.length < 2 || seenInBatch.has(kodeStok)) continue;
        seenInBatch.add(kodeStok);

        const category = (String(raw?.category ?? '').trim() || 'GUDANG STOCK').slice(0, 60);
        const subCategory = (String(raw?.subCategory ?? '').trim() || category).slice(0, 60);
        const unit = (String(raw?.unit ?? '').trim() || 'PCS').slice(0, 24);
        const qty = clampInt(raw?.opnameQty ?? raw?.qty);
        const unitPrice = raw?.unitPrice !== undefined ? clampInt(raw.unitPrice, 1_000_000_000) : null;

        let item = next.items.find((i) => i.kodeStok === kodeStok);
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
            createdBy: actorId,
            createdAt: ts,
            updatedAt: ts,
          };
          next.items.push(item);
        } else {
          item.name = name;
          item.category = category;
          item.subCategory = subCategory;
          item.unit = unit;
          if (unitPrice !== null && unitPrice > 0) item.unitPrice = unitPrice;
          item.updatedAt = ts;
        }

        const ledger = findOrCreateLedger(next.stockLevels, kodeStok, targetLocationId, actorId, ts);
        if (mode === 'add') {
          ledger.barangMasuk += qty;
          ledger.fisik += qty;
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
        ledger.updatedBy = actorId;
        ledger.updatedAt = ts;
      }
      continue;
    }

    // 9. Bulk Import Master Only
    if (op.method === 'POST' && cleanPath === '/api/import/master') {
      const rows = Array.isArray(body.rows) ? (body.rows as Record<string, unknown>[]) : [];
      const seenInBatch = new Set<string>();
      for (const raw of rows) {
        const kodeStok = sanitizeKodeStok(String(raw?.productCode ?? raw?.kodeStok ?? ''));
        const name = String(raw?.productName ?? raw?.name ?? '').trim().slice(0, 140);
        if (kodeStok.length < 2 || name.length < 2 || seenInBatch.has(kodeStok)) continue;
        seenInBatch.add(kodeStok);

        const category = (String(raw?.category ?? '').trim() || 'GUDANG STOCK').slice(0, 60);
        const subCategory = (String(raw?.subCategory ?? '').trim() || category).slice(0, 60);
        const unit = (String(raw?.unit ?? '').trim() || 'PCS').slice(0, 24);
        const unitPrice = raw?.unitPrice !== undefined ? clampInt(raw.unitPrice, 1_000_000_000) : null;

        let item = next.items.find((i) => i.kodeStok === kodeStok);
        if (!item) {
          next.items.push({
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
            createdBy: actorId,
            createdAt: ts,
            updatedAt: ts,
          });
        } else {
          item.name = name;
          item.category = category;
          item.subCategory = subCategory;
          item.unit = unit;
          if (unitPrice !== null && unitPrice > 0) item.unitPrice = unitPrice;
          item.updatedAt = ts;
        }
      }
      continue;
    }
  }

  return next;
}
