import type { OpnameLiveEntry, OpnameSession, StockLedger } from '../types';

export interface PriorCarryForwardValue {
  qty: number;
  fromDate: string;
  source: 'session' | 'live';
}

/**
 * Resolves each item's closing opname count strictly before `beforeDate` for a location,
 * so the check result on day D (e.g., tgl 18 -> 9) automatically becomes the opening stock
 * (Stok Awal = 9) on day D+1 (e.g., tgl 19) and subsequent days until a newer opname occurs.
 *
 * Precedence per item:
 * 1. Most recent finalized `OpnameSession` with `checkDate < beforeDate` -> `entry.fisikSesudah`.
 * 2. If there are `OpnameLiveEntry` rows on a date strictly newer than that finalized session's date
 *    (still `< beforeDate`), use the summed live count from that latest live date.
 */
export function buildPriorOpnameCarryForwardMap(params: {
  opnameSessions: OpnameSession[];
  opnameLiveEntries?: OpnameLiveEntry[];
  locationId: string;
  beforeDate: string;
}): Map<string, PriorCarryForwardValue> {
  const { opnameSessions, opnameLiveEntries = [], locationId, beforeDate } = params;
  const result = new Map<string, PriorCarryForwardValue>();
  if (!locationId || !beforeDate) return result;

  const priorSessions = opnameSessions
    .filter((s) => s.locationId === locationId && s.checkDate < beforeDate)
    .sort((a, b) => a.checkDate.localeCompare(b.checkDate));

  for (const sess of priorSessions) {
    for (const entry of sess.entries) {
      result.set(entry.kodeStok, {
        qty: Math.max(0, Math.round(entry.fisikSesudah)),
        fromDate: sess.checkDate,
        source: 'session',
      });
    }
  }

  if (opnameLiveEntries.length > 0) {
    // Group live entries by kodeStok -> checkDate -> summed delta
    const liveByCode = new Map<string, Map<string, number>>();
    for (const e of opnameLiveEntries) {
      if (e.locationId !== locationId || e.checkDate >= beforeDate) continue;
      let dateMap = liveByCode.get(e.kodeStok);
      if (!dateMap) {
        dateMap = new Map<string, number>();
        liveByCode.set(e.kodeStok, dateMap);
      }
      dateMap.set(e.checkDate, (dateMap.get(e.checkDate) ?? 0) + e.delta);
    }

    for (const [kodeStok, dateMap] of liveByCode.entries()) {
      let latestLiveDate = '';
      for (const dt of dateMap.keys()) {
        if (!latestLiveDate || dt > latestLiveDate) {
          latestLiveDate = dt;
        }
      }
      if (!latestLiveDate) continue;

      const existing = result.get(kodeStok);
      // Only override if the live entries are from a strictly newer date than the last finalized session
      if (!existing || latestLiveDate > existing.fromDate) {
        const sumDelta = dateMap.get(latestLiveDate) ?? 0;
        result.set(kodeStok, {
          qty: Math.max(0, Math.round(sumDelta)),
          fromDate: latestLiveDate,
          source: 'live',
        });
      }
    }
  }

  return result;
}

/**
 * Resolves Stok Awal (opening stock) for a single item on a given date:
 * 1. Explicit `savedFisikAwal` from a saved opname session on the target date.
 * 2. Carried-forward closing count (`fisikSesudah`) from the most recent prior opname (`< targetDate`).
 * 3. Current location stock ledger (`ledger.fisik`), or 0 if not yet stocked.
 */
export function resolveOpeningStock(params: {
  kodeStok: string;
  savedFisikAwal?: number;
  priorCarryForwardMap: Map<string, PriorCarryForwardValue>;
  ledger?: StockLedger;
}): number {
  if (params.savedFisikAwal !== undefined) {
    return params.savedFisikAwal;
  }
  const carried = params.priorCarryForwardMap.get(params.kodeStok);
  if (carried !== undefined) {
    return carried.qty;
  }
  return params.ledger ? params.ledger.fisik : 0;
}
