import React, { useEffect, useMemo, useState } from 'react';
import {
  Calendar,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ClipboardCheck,
  History,
  LayoutGrid,
  MapPin,
  Minus,
  Plus,
  RotateCcw,
  Save,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import {
  SCHEMA_LIMITS,
  type InventoryItem,
  type LocationDoc,
  type OpnameLogAction,
  type OpnameLogEntry,
  type OpnameSession,
  type StockLedger,
  type UserProfile,
} from '../types';
import { isOfflineNow, mutateOrQueue } from '../lib/apiClient';
import { ItemPhoto } from './ItemPhoto';
import { DateRangePicker, getTodayIso, type DateRangeValue } from './DateRangePicker';

interface OpnameCheckViewProps {
  items: InventoryItem[];
  locations: LocationDoc[];
  ledgerByKey: Map<string, StockLedger>;
  opnameSessions: OpnameSession[];
  opnameLogs: OpnameLogEntry[];
  profile: UserProfile;
  initialLocationId?: string;
  initialDate?: string;
  onOpnameSaved: (message: string) => void;
  onBackToInventory?: () => void;
}

interface TallyStep {
  id: string;
  delta: number; // positive (+) or negative (-)
  spot: string;
  ts: number;
}

interface ItemTallyState {
  fisikAwal: number;
  steps: TallyStep[];
}

interface StoredOpnameDraft {
  tallies: Record<string, ItemTallyState>;
  sessionNotes: string;
  updatedAt: number;
}

const PAGE_SIZE = 15; // 3 columns x 5 rows = 15 item photo cards per page

function makeStepId(): string {
  return `st_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

function draftStorageKey(locationId: string, checkDate: string): string {
  return `stoklintas_opname_tally_v2_${locationId}_${checkDate}`;
}

function loadDraft(locationId: string, checkDate: string): StoredOpnameDraft | null {
  if (!locationId || !checkDate) return null;
  try {
    const raw = localStorage.getItem(draftStorageKey(locationId, checkDate));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredOpnameDraft;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.tallies !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

function saveDraft(locationId: string, checkDate: string, draft: StoredOpnameDraft): void {
  if (!locationId || !checkDate) return;
  try {
    if (Object.keys(draft.tallies).length === 0 && !draft.sessionNotes.trim()) {
      localStorage.removeItem(draftStorageKey(locationId, checkDate));
      return;
    }
    localStorage.setItem(draftStorageKey(locationId, checkDate), JSON.stringify(draft));
  } catch {
    // Ignore storage quota errors
  }
}

function clearDraft(locationId: string, checkDate: string): void {
  if (!locationId || !checkDate) return;
  try {
    localStorage.removeItem(draftStorageKey(locationId, checkDate));
  } catch {
    // Ignore
  }
}

function sumSteps(steps: TallyStep[]): number {
  const total = steps.reduce((acc, s) => acc + s.delta, 0);
  return Math.max(0, total);
}

function formatBreakdownNotes(steps: TallyStep[]): string {
  if (steps.length === 0) return '';
  const parts = steps.map((s, idx) => {
    const numStr =
      idx === 0
        ? String(s.delta)
        : s.delta >= 0
          ? `+ ${s.delta}`
          : `- ${Math.abs(s.delta)}`;
    return s.spot ? `${numStr} (${s.spot})` : numStr;
  });
  const total = sumSteps(steps);
  if (steps.length === 1) {
    return steps[0].spot
      ? `Cek fisik: ${total} (${steps[0].spot})`
      : `Cek fisik: ${total}`;
  }
  return `Hitungan bertahap: ${parts.join(' ')} = ${total}`.slice(0, 200);
}

const LOG_ACTION_LABELS: Record<OpnameLogAction, string> = {
  add: 'Tambah (+)',
  subtract: 'Kurangi (-)',
  save_opname: 'Simpan Opname',
};

export const OpnameCheckView: React.FC<OpnameCheckViewProps> = ({
  items,
  locations,
  ledgerByKey,
  opnameSessions,
  opnameLogs,
  profile,
  initialLocationId,
  initialDate,
  onOpnameSaved,
  onBackToInventory,
}) => {
  const isAdmin = profile.role === 'central_admin';
  const activeLocations = useMemo(() => locations.filter((l) => l.active), [locations]);

  const allowedLocations = useMemo(
    () =>
      activeLocations.filter(
        (loc) => profile.role === 'central_admin' || loc.id === profile.branchId
      ),
    [activeLocations, profile.role, profile.branchId]
  );

  // Admin can toggle between 3x5 Counting Grid and Admin Opname Log
  const [subView, setSubView] = useState<'grid' | 'logs'>('grid');

  const [selectedLocationId, setSelectedLocationId] = useState<string>(() => {
    if (initialLocationId && allowedLocations.some((l) => l.id === initialLocationId)) {
      return initialLocationId;
    }
    return allowedLocations[0]?.id || '';
  });

  const [checkDate, setCheckDate] = useState<string>(() =>
    initialDate && /^\d{4}-\d{2}-\d{2}$/.test(initialDate) ? initialDate : getTodayIso()
  );

  useEffect(() => {
    if (initialLocationId && allowedLocations.some((l) => l.id === initialLocationId)) {
      setSelectedLocationId(initialLocationId);
      setSubView('grid');
    }
  }, [initialLocationId, allowedLocations]);

  useEffect(() => {
    if (initialDate && /^\d{4}-\d{2}-\d{2}$/.test(initialDate)) {
      setCheckDate(initialDate);
    }
  }, [initialDate]);

  const effectiveLocationId =
    selectedLocationId && allowedLocations.some((l) => l.id === selectedLocationId)
      ? selectedLocationId
      : allowedLocations[0]?.id || '';

  const selectedLocation = useMemo(
    () => allowedLocations.find((l) => l.id === effectiveLocationId) || null,
    [allowedLocations, effectiveLocationId]
  );

  const locationSessionDates = useMemo(
    () =>
      new Set(
        opnameSessions
          .filter((s) => s.locationId === effectiveLocationId)
          .map((s) => s.checkDate)
      ),
    [opnameSessions, effectiveLocationId]
  );

  const existingSavedSession = useMemo(
    () =>
      opnameSessions.find(
        (s) => s.locationId === effectiveLocationId && s.checkDate === checkDate
      ) || null,
    [opnameSessions, effectiveLocationId, checkDate]
  );

  // Deduplicate items defensively by Kode Stok
  const uniqueItems = useMemo(() => {
    const byCode = new Map<string, InventoryItem>();
    for (const it of items) {
      const code = it.kodeStok.trim().toUpperCase();
      if (!code || byCode.has(code)) continue;
      byCode.set(code, it);
    }
    return Array.from(byCode.values());
  }, [items]);

  const itemByCode = useMemo(
    () => new Map(uniqueItems.map((i) => [i.kodeStok, i])),
    [uniqueItems]
  );

  // Running incremental tallies keyed by kodeStok
  const [tallies, setTallies] = useState<Record<string, ItemTallyState>>({});
  const [sessionNotes, setSessionNotes] = useState('');
  const [applyToLiveStock, setApplyToLiveStock] = useState(true);
  const [draftRestored, setDraftRestored] = useState(false);

  // Grid filter & pagination state (15 per page = 3 x 5)
  const [scopeFilter, setScopeFilter] = useState<'location' | 'all_master' | 'checked'>('location');
  const [searchQuery, setSearchQuery] = useState('');
  const [currentPage, setCurrentPage] = useState(1);

  // Per-card custom input & optional spot note state
  const [cardQtyInput, setCardQtyInput] = useState<Record<string, string>>({});
  const [cardSpotInput, setCardSpotInput] = useState<Record<string, string>>({});
  const [expandedSpotCard, setExpandedSpotCard] = useState<string | null>(null);

  // Save & reset state
  const [saving, setSaving] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastActionBanner, setLastActionBanner] = useState<string | null>(null);

  // Admin Log Filters
  const [logSearch, setLogSearch] = useState('');
  const [logLocFilter, setLogLocFilter] = useState('all');
  const [logActionFilter, setLogActionFilter] = useState<'all' | OpnameLogAction>('all');
  const [logDateRange, setLogDateRange] = useState<DateRangeValue>({ start: '', end: '' });

  // Hydrate draft or saved session when location/date changes
  useEffect(() => {
    setError(null);
    setConfirmReset(false);
    setApplyToLiveStock(checkDate >= getTodayIso());

    const stored = loadDraft(effectiveLocationId, checkDate);
    if (stored && Object.keys(stored.tallies).length > 0) {
      setTallies(stored.tallies);
      setSessionNotes(stored.sessionNotes || '');
      setDraftRestored(true);
      return;
    }

    setDraftRestored(false);
    if (existingSavedSession) {
      const hydrated: Record<string, ItemTallyState> = {};
      for (const entry of existingSavedSession.entries) {
        hydrated[entry.kodeStok] = {
          fisikAwal: entry.fisikAwal,
          steps: [
            {
              id: makeStepId(),
              delta: entry.fisikSesudah,
              spot: 'Tersimpan',
              ts: Date.now(),
            },
          ],
        };
      }
      setTallies(hydrated);
      setSessionNotes(existingSavedSession.notes || '');
    } else {
      setTallies({});
      setSessionNotes('');
    }
  }, [effectiveLocationId, checkDate, existingSavedSession]);

  // Auto-save draft locally
  useEffect(() => {
    if (!effectiveLocationId || !checkDate) return;
    saveDraft(effectiveLocationId, checkDate, {
      tallies,
      sessionNotes,
      updatedAt: Date.now(),
    });
  }, [tallies, sessionNotes, effectiveLocationId, checkDate]);

  // Reset pagination to page 1 on filter/search/location change
  useEffect(() => {
    setCurrentPage(1);
  }, [scopeFilter, searchQuery, effectiveLocationId]);

  const getFisikAwal = (kodeStok: string): number => {
    const existing = tallies[kodeStok];
    if (existing) return existing.fisikAwal;
    const saved = existingSavedSession?.entries.find((e) => e.kodeStok === kodeStok);
    if (saved) return saved.fisikAwal;
    const ledger = effectiveLocationId
      ? ledgerByKey.get(`${kodeStok}__${effectiveLocationId}`)
      : undefined;
    return ledger ? ledger.fisik : 0;
  };

  // Fire-and-forget live audit log so Admin Pusat sees every + / - step in real time
  const recordStepAuditLog = (params: {
    kodeStok: string;
    action: 'add' | 'subtract';
    delta: number;
    totalBefore: number;
    totalAfter: number;
    spot: string;
  }) => {
    if (!effectiveLocationId || isOfflineNow()) return;
    void mutateOrQueue({
      method: 'POST',
      endpoint: '/api/opname/log',
      body: {
        locationId: effectiveLocationId,
        checkDate,
        kodeStok: params.kodeStok,
        action: params.action,
        delta: params.delta,
        totalBefore: params.totalBefore,
        totalAfter: params.totalAfter,
        spot: params.spot,
        notes: params.spot
          ? `${params.action === 'add' ? 'Tambah' : 'Kurangi'} di ${params.spot}`
          : '',
      },
      label: `Log Opname ${params.kodeStok}`,
    }).catch(() => {
      // Non-blocking audit log
    });
  };

  // Apply + or - adjustment on an item during stock check
  const applyStep = (kodeStok: string, mode: 'add' | 'subtract', amount: number) => {
    const cleanAmount = Math.round(amount);
    if (!Number.isFinite(cleanAmount) || cleanAmount <= 0) return;

    const spot = (cardSpotInput[kodeStok] || '').trim().slice(0, 60);
    const awal = getFisikAwal(kodeStok);
    const existing = tallies[kodeStok];
    const currentTotal = existing ? sumSteps(existing.steps) : null;
    const item = itemByCode.get(kodeStok);

    if (mode === 'add') {
      const before = currentTotal ?? 0;
      const clampedAdd = Math.min(SCHEMA_LIMITS.maxQty - before, cleanAmount);
      if (clampedAdd <= 0) return;
      const after = before + clampedAdd;

      setTallies((prev) => {
        const cur = prev[kodeStok] || { fisikAwal: awal, steps: [] };
        return {
          ...prev,
          [kodeStok]: {
            fisikAwal: cur.fisikAwal,
            steps: [
              ...cur.steps,
              { id: makeStepId(), delta: clampedAdd, spot, ts: Date.now() },
            ],
          },
        };
      });

      setLastActionBanner(
        `+${clampedAdd.toLocaleString('id-ID')} ${item?.unit || 'PCS'} pada [${kodeStok}] ${item?.name || ''}${spot ? ` (${spot})` : ''} → Total: ${after.toLocaleString('id-ID')}`
      );
      setError(null);
      recordStepAuditLog({
        kodeStok,
        action: 'add',
        delta: clampedAdd,
        totalBefore: before,
        totalAfter: after,
        spot,
      });
      return;
    }

    // Subtract mode (-)
    if (existing && currentTotal !== null) {
      if (currentTotal <= 0) {
        setError(`Total hitungan [${kodeStok}] sudah 0, tidak dapat dikurangi lagi.`);
        return;
      }
      const effectiveSub = Math.min(currentTotal, cleanAmount);
      const after = currentTotal - effectiveSub;

      setTallies((prev) => {
        const cur = prev[kodeStok];
        if (!cur) return prev;
        return {
          ...prev,
          [kodeStok]: {
            fisikAwal: cur.fisikAwal,
            steps: [
              ...cur.steps,
              { id: makeStepId(), delta: -effectiveSub, spot, ts: Date.now() },
            ],
          },
        };
      });

      setLastActionBanner(
        `-${effectiveSub.toLocaleString('id-ID')} ${item?.unit || 'PCS'} pada [${kodeStok}] ${item?.name || ''}${spot ? ` (${spot})` : ''} → Total: ${after.toLocaleString('id-ID')}`
      );
      setError(null);
      recordStepAuditLog({
        kodeStok,
        action: 'subtract',
        delta: -effectiveSub,
        totalBefore: currentTotal,
        totalAfter: after,
        spot,
      });
    } else {
      // First action is subtract: start from Fisik Awal so user can quickly deduct missing/broken items
      if (awal <= 0) {
        setError(`Stok awal [${kodeStok}] adalah 0, tidak dapat dikurangi lagi.`);
        return;
      }
      const effectiveSub = Math.min(awal, cleanAmount);
      const after = awal - effectiveSub;

      setTallies((prev) => ({
        ...prev,
        [kodeStok]: {
          fisikAwal: awal,
          steps: [
            { id: makeStepId(), delta: awal, spot: 'Fisik awal', ts: Date.now() },
            { id: makeStepId(), delta: -effectiveSub, spot, ts: Date.now() + 1 },
          ],
        },
      }));

      setLastActionBanner(
        `-${effectiveSub.toLocaleString('id-ID')} ${item?.unit || 'PCS'} dari stok awal [${kodeStok}] ${item?.name || ''}${spot ? ` (${spot})` : ''} → Total: ${after.toLocaleString('id-ID')}`
      );
      setError(null);
      recordStepAuditLog({
        kodeStok,
        action: 'subtract',
        delta: -effectiveSub,
        totalBefore: awal,
        totalAfter: after,
        spot,
      });
    }
  };

  const handleCardCustomApply = (kodeStok: string, mode: 'add' | 'subtract') => {
    const raw = cardQtyInput[kodeStok] ?? '';
    const parsed = Math.round(Number(raw));
    if (!Number.isFinite(parsed) || parsed <= 0) {
      setError('Masukkan angka minimal 1 terlebih dahulu.');
      return;
    }
    applyStep(kodeStok, mode, parsed);
    setCardQtyInput((prev) => ({ ...prev, [kodeStok]: '' }));
  };

  const removeTallyStep = (kodeStok: string, stepId: string) => {
    setTallies((prev) => {
      const cur = prev[kodeStok];
      if (!cur) return prev;
      const nextSteps = cur.steps.filter((s) => s.id !== stepId);
      if (nextSteps.length === 0) {
        const copy = { ...prev };
        delete copy[kodeStok];
        return copy;
      }
      return {
        ...prev,
        [kodeStok]: { ...cur, steps: nextSteps },
      };
    });
  };

  const clearItemTally = (kodeStok: string) => {
    setTallies((prev) => {
      const copy = { ...prev };
      delete copy[kodeStok];
      return copy;
    });
  };

  // Build visible item list for the 3x5 photo grid
  const checkedCodes = useMemo(() => Object.keys(tallies), [tallies]);

  const locationItems = useMemo(() => {
    const inLoc = uniqueItems.filter((it) => {
      const hasLedger = effectiveLocationId
        ? ledgerByKey.has(`${it.kodeStok}__${effectiveLocationId}`)
        : false;
      return hasLedger || Boolean(tallies[it.kodeStok]);
    });
    // Fallback to all master items if location has no ledgers yet so grid always displays items
    return inLoc.length > 0 ? inLoc : uniqueItems;
  }, [uniqueItems, effectiveLocationId, ledgerByKey, tallies]);

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const base =
      scopeFilter === 'checked'
        ? checkedCodes
            .map((c) => itemByCode.get(c))
            .filter((it): it is InventoryItem => Boolean(it))
        : scopeFilter === 'all_master'
          ? uniqueItems
          : locationItems;

    if (!q) return base;
    return base.filter(
      (it) =>
        it.kodeStok.toLowerCase().includes(q) ||
        it.name.toLowerCase().includes(q) ||
        it.category.toLowerCase().includes(q)
    );
  }, [scopeFilter, checkedCodes, itemByCode, uniqueItems, locationItems, searchQuery]);

  // 15 items per page (3 x 5 photo grid)
  const totalPages = Math.max(1, Math.ceil(filteredItems.length / PAGE_SIZE));
  const safePage = Math.min(currentPage, totalPages);
  const startIndex = (safePage - 1) * PAGE_SIZE;

  const paginatedItems = useMemo(
    () => filteredItems.slice(startIndex, startIndex + PAGE_SIZE),
    [filteredItems, startIndex]
  );

  const pageNumbers = useMemo(() => {
    if (totalPages <= 7) {
      return Array.from({ length: totalPages }, (_, i) => i + 1);
    }
    const pages: Array<number | 'ellipsis'> = [1];
    if (safePage > 3) pages.push('ellipsis');
    const from = Math.max(2, safePage - 1);
    const to = Math.min(totalPages - 1, safePage + 1);
    for (let p = from; p <= to; p++) pages.push(p);
    if (safePage < totalPages - 2) pages.push('ellipsis');
    pages.push(totalPages);
    return pages;
  }, [safePage, totalPages]);

  const kpi = useMemo(() => {
    let totalSteps = 0;
    let totalCountedQty = 0;
    let totalAwalChecked = 0;
    let diffItems = 0;
    for (const code of checkedCodes) {
      const entry = tallies[code];
      if (!entry) continue;
      const total = sumSteps(entry.steps);
      totalSteps += entry.steps.length;
      totalCountedQty += total;
      totalAwalChecked += entry.fisikAwal;
      if (total !== entry.fisikAwal) diffItems++;
    }
    return {
      checkedItems: checkedCodes.length,
      totalSteps,
      totalCountedQty,
      netSelisih: totalCountedQty - totalAwalChecked,
      diffItems,
    };
  }, [checkedCodes, tallies]);

  // Filtered Admin Opname Logs
  const filteredLogs = useMemo(() => {
    const q = logSearch.trim().toLowerCase();
    const fromTs = logDateRange.start ? new Date(`${logDateRange.start}T00:00:00`).getTime() : null;
    const toTs = logDateRange.end ? new Date(`${logDateRange.end}T23:59:59.999`).getTime() : null;

    return opnameLogs.filter((lg) => {
      if (logLocFilter !== 'all' && lg.locationId !== logLocFilter) return false;
      if (logActionFilter !== 'all' && lg.action !== logActionFilter) return false;
      if (fromTs || toTs) {
        const ts = new Date(lg.createdAt).getTime();
        if (fromTs && ts < fromTs) return false;
        if (toTs && ts > toTs) return false;
      }
      if (q) {
        return (
          lg.kodeStok.toLowerCase().includes(q) ||
          lg.itemName.toLowerCase().includes(q) ||
          lg.actorName.toLowerCase().includes(q) ||
          lg.actorId.toLowerCase().includes(q) ||
          lg.spot.toLowerCase().includes(q) ||
          lg.notes.toLowerCase().includes(q) ||
          lg.locationName.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [opnameLogs, logLocFilter, logActionFilter, logDateRange, logSearch]);

  const handleResetDraft = () => {
    setTallies({});
    setSessionNotes('');
    setLastActionBanner(null);
    setConfirmReset(false);
    setDraftRestored(false);
    clearDraft(effectiveLocationId, checkDate);
  };

  const handleSaveOpname = async () => {
    if (!effectiveLocationId) {
      setError('Pilih lokasi pengecekan terlebih dahulu.');
      return;
    }
    if (checkedCodes.length === 0) {
      setError('Belum ada barang yang dihitung. Tambahkan atau kurangi stok barang terlebih dahulu.');
      return;
    }

    setSaving(true);
    setError(null);
    try {
      const entries = checkedCodes.map((kodeStok) => {
        const t = tallies[kodeStok];
        return {
          kodeStok,
          fisikAwal: t.fisikAwal,
          fisikSesudah: sumSteps(t.steps),
          notes: formatBreakdownNotes(t.steps),
        };
      });

      const res = await mutateOrQueue<{ checkedCount: number; changedCount: number }>({
        method: 'POST',
        endpoint: '/api/opname',
        body: {
          locationId: effectiveLocationId,
          checkDate,
          entries,
          notes: sessionNotes.trim(),
          applyToLiveStock,
        },
        label: `Simpan Opname ${selectedLocation?.code || ''} (${checkDate})`,
      });

      clearDraft(effectiveLocationId, checkDate);
      setDraftRestored(false);
      setLastActionBanner(null);

      onOpnameSaved(
        res.queuedOffline
          ? `Hasil opname (${entries.length} barang) disimpan ke antrean offline.`
          : `Opname (${entries.length} barang) untuk ${selectedLocation?.name || 'lokasi'} tanggal ${checkDate} berhasil disimpan${applyToLiveStock ? ' & stok live diperbarui' : ''}.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menyimpan hasil opname.');
    } finally {
      setSaving(false);
    }
  };

  if (allowedLocations.length === 0) {
    return (
      <div className="bg-white border border-slate-200 rounded-xl p-8 text-center text-sm text-slate-600">
        Belum ada lokasi aktif yang dapat diakses oleh akun Anda untuk melakukan opname.
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {/* Top Mode Switcher (Admin Pusat sees Log Opname tab) + Header Bar */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            {isAdmin ? (
              <div className="inline-flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
                <button
                  type="button"
                  onClick={() => setSubView('grid')}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-md transition-colors whitespace-nowrap ${
                    subView === 'grid'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <LayoutGrid className="w-3.5 h-3.5 text-blue-600" />
                  Pengecekan Stok (Grid 3×5)
                </button>
                <button
                  type="button"
                  onClick={() => setSubView('logs')}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-md transition-colors whitespace-nowrap ${
                    subView === 'logs'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <History className="w-3.5 h-3.5 text-blue-600" />
                  Log Opname Admin ({opnameLogs.length})
                </button>
              </div>
            ) : (
              <div className="flex items-center gap-2">
                <ClipboardCheck className="w-4 h-4 text-blue-600" />
                <h2 className="text-sm font-semibold text-slate-900">
                  Opname / Pengecekan Stok Bertahap
                </h2>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {onBackToInventory && (
              <button
                type="button"
                onClick={onBackToInventory}
                className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg transition-colors whitespace-nowrap"
              >
                Daftar Inventory
              </button>
            )}
            {subView === 'grid' && (
              <button
                type="button"
                disabled={saving || checkedCodes.length === 0}
                onClick={() => void handleSaveOpname()}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg disabled:opacity-50 transition-colors whitespace-nowrap"
              >
                <Save className="w-4 h-4" />
                {saving
                  ? 'Menyimpan...'
                  : `Simpan Hasil Opname (${checkedCodes.length} Barang)`}
              </button>
            )}
          </div>
        </div>

        {subView === 'grid' && (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-[260px_240px_1fr] gap-3 pt-3 border-t border-slate-100 items-end">
            <div>
              <label className="flex items-center gap-1.5 text-xs font-semibold text-slate-700 mb-1.5">
                <MapPin className="w-3.5 h-3.5 text-blue-600" />
                Lokasi Pengecekan
              </label>
              <select
                value={effectiveLocationId}
                onChange={(e) => setSelectedLocationId(e.target.value)}
                disabled={allowedLocations.length <= 1}
                className="w-full px-3 py-2 text-sm font-medium bg-white border border-slate-200 rounded-lg text-slate-900 disabled:bg-slate-50"
              >
                {allowedLocations.map((loc) => (
                  <option key={loc.id} value={loc.id}>
                    {loc.code} — {loc.name}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="flex items-center gap-1.5 text-xs font-semibold text-slate-700 mb-1.5">
                <Calendar className="w-3.5 h-3.5 text-blue-600" />
                Tanggal Opname
              </label>
              <DateRangePicker
                value={{ start: checkDate, end: checkDate }}
                onChange={(next) => {
                  const chosen = next.end || next.start;
                  if (chosen) setCheckDate(chosen);
                }}
                highlightedDates={locationSessionDates}
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                Cari Barang di Grid
              </label>
              <div className="relative">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Ketik Kode Stok atau Nama Barang..."
                  className="w-full pl-9 pr-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-lg focus:bg-white focus:outline-none focus:border-blue-600"
                />
              </div>
            </div>
          </div>
        )}
      </div>

      {/* =================================================================== */}
      {/* ADMIN OPNAME AUDIT LOG VIEW                                         */}
      {/* =================================================================== */}
      {subView === 'logs' && isAdmin ? (
        <div className="space-y-4">
          <div className="bg-white border border-slate-200 rounded-xl p-4">
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-[1fr_auto_auto_auto] gap-3">
              <div className="relative">
                <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="search"
                  value={logSearch}
                  onChange={(e) => setLogSearch(e.target.value)}
                  placeholder="Cari petugas, Kode Stok, barang, titik/rak, atau catatan..."
                  className="w-full pl-10 pr-4 py-2 text-sm bg-slate-50 border border-slate-200 rounded-lg focus:bg-white focus:outline-none focus:border-blue-600"
                />
              </div>

              <select
                value={logLocFilter}
                onChange={(e) => setLogLocFilter(e.target.value)}
                aria-label="Filter lokasi log"
                className="px-3 py-2 text-xs font-medium bg-white border border-slate-200 rounded-lg text-slate-700"
              >
                <option value="all">Semua Lokasi</option>
                {locations.map((loc) => (
                  <option key={loc.id} value={loc.id}>
                    {loc.code} — {loc.name}
                  </option>
                ))}
              </select>

              <select
                value={logActionFilter}
                onChange={(e) => setLogActionFilter(e.target.value as 'all' | OpnameLogAction)}
                aria-label="Filter jenis aktivitas log"
                className="px-3 py-2 text-xs font-medium bg-white border border-slate-200 rounded-lg text-slate-700"
              >
                <option value="all">Semua Aksi</option>
                <option value="add">Tambah (+)</option>
                <option value="subtract">Kurangi (-)</option>
                <option value="save_opname">Simpan Opname</option>
              </select>

              <DateRangePicker
                value={logDateRange}
                onChange={setLogDateRange}
                allowClear
                placeholder="Semua Tanggal"
                align="right"
                className="min-w-[190px]"
              />
            </div>
          </div>

          <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
            {filteredLogs.length === 0 ? (
              <div className="p-10 text-center space-y-1">
                <p className="text-sm font-medium text-slate-900">
                  Belum ada catatan log opname yang sesuai filter.
                </p>
                <p className="text-xs text-slate-500">
                  Setiap aksi tambah (+), kurangi (-), dan simpan opname oleh petugas otomatis
                  tercatat di sini.
                </p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-sm">
                  <thead>
                    <tr className="bg-slate-50 border-b border-slate-200 text-xs font-semibold text-slate-600">
                      <th className="py-3 px-4 whitespace-nowrap">Waktu</th>
                      <th className="py-3 px-4 whitespace-nowrap">Petugas</th>
                      <th className="py-3 px-4 whitespace-nowrap">Lokasi</th>
                      <th className="py-3 px-4">Kode Stok &amp; Nama Item</th>
                      <th className="py-3 px-4 whitespace-nowrap">Aksi</th>
                      <th className="py-3 px-4 text-right whitespace-nowrap">Perubahan</th>
                      <th className="py-3 px-4 text-right whitespace-nowrap">Sebelum → Sesudah</th>
                      <th className="py-3 px-4">Titik / Catatan</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {filteredLogs.map((lg) => (
                      <tr key={lg.id} className="hover:bg-slate-50/70 transition-colors">
                        <td className="py-2.5 px-4 text-xs font-mono tabular-nums text-slate-600 whitespace-nowrap">
                          {new Date(lg.createdAt).toLocaleString('id-ID', {
                            dateStyle: 'short',
                            timeStyle: 'short',
                          })}
                        </td>
                        <td className="py-2.5 px-4 whitespace-nowrap">
                          <div className="text-xs font-semibold text-slate-900">{lg.actorName}</div>
                          <div className="text-[11px] font-mono text-slate-400">@{lg.actorId}</div>
                        </td>
                        <td className="py-2.5 px-4 text-xs whitespace-nowrap">
                          <span className="font-mono font-semibold text-slate-800">
                            {lg.locationCode}
                          </span>
                          <div className="text-[11px] text-slate-500">{lg.checkDate}</div>
                        </td>
                        <td className="py-2.5 px-4">
                          <div className="font-mono text-xs font-semibold text-blue-700">
                            {lg.kodeStok}
                          </div>
                          <div className="text-xs font-medium text-slate-900">{lg.itemName}</div>
                        </td>
                        <td className="py-2.5 px-4 text-xs font-semibold whitespace-nowrap">
                          <span
                            className={
                              lg.action === 'add'
                                ? 'text-emerald-700'
                                : lg.action === 'subtract'
                                  ? 'text-red-700'
                                  : 'text-blue-700'
                            }
                          >
                            {LOG_ACTION_LABELS[lg.action]}
                          </span>
                        </td>
                        <td
                          className={`py-2.5 px-4 text-right font-mono tabular-nums font-semibold whitespace-nowrap ${
                            lg.delta > 0
                              ? 'text-emerald-700'
                              : lg.delta < 0
                                ? 'text-red-700'
                                : 'text-slate-500'
                          }`}
                        >
                          {lg.delta > 0
                            ? `+${lg.delta.toLocaleString('id-ID')}`
                            : lg.delta.toLocaleString('id-ID')}
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono tabular-nums text-xs text-slate-700 whitespace-nowrap">
                          {lg.totalBefore.toLocaleString('id-ID')} →{' '}
                          <span className="font-bold text-slate-900">
                            {lg.totalAfter.toLocaleString('id-ID')}
                          </span>
                        </td>
                        <td className="py-2.5 px-4 text-xs text-slate-600 max-w-[240px]">
                          <div className="truncate" title={lg.notes || lg.spot}>
                            {lg.spot ? `[${lg.spot}] ` : ''}
                            {lg.notes || '—'}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      ) : (
        /* =================================================================== */
        /* 3 x 5 VISUAL PHOTO GRID COUNTING VIEW (15 ITEMS PER PAGE)           */
        /* =================================================================== */
        <>
          {/* 4-Column Flat KPI Strip */}
          <div className="grid grid-cols-2 lg:grid-cols-4 bg-white border border-slate-200 rounded-xl divide-y lg:divide-y-0 lg:divide-x divide-slate-200">
            <div className="p-4">
              <div className="text-xs font-medium text-slate-500">Barang Sedang Dicek</div>
              <div className="mt-1 text-2xl font-mono tabular-nums font-bold text-slate-900">
                {kpi.checkedItems}
              </div>
              <div className="mt-0.5 text-[11px] text-slate-500">
                {draftRestored ? 'Draf otomatis dipulihkan' : `Dari ${locationItems.length} item`}
              </div>
            </div>
            <div className="p-4">
              <div className="text-xs font-medium text-slate-500">Total Langkah (+/-)</div>
              <div className="mt-1 text-2xl font-mono tabular-nums font-bold text-slate-900">
                {kpi.totalSteps}
              </div>
              <div className="mt-0.5 text-[11px] text-slate-500">Input tambah &amp; kurangi</div>
            </div>
            <div className="p-4">
              <div className="text-xs font-medium text-slate-500">Total Fisik Terhitung</div>
              <div className="mt-1 text-2xl font-mono tabular-nums font-bold text-blue-700">
                {kpi.totalCountedQty.toLocaleString('id-ID')}
              </div>
              <div className="mt-0.5 text-[11px] text-slate-500">Akumulasi seluruh titik cek</div>
            </div>
            <div className="p-4">
              <div className="text-xs font-medium text-slate-500">Selisih vs Fisik Awal</div>
              <div
                className={`mt-1 text-2xl font-mono tabular-nums font-bold ${
                  kpi.checkedItems === 0
                    ? 'text-slate-400'
                    : kpi.netSelisih < 0
                      ? 'text-red-700'
                      : kpi.netSelisih > 0
                        ? 'text-emerald-700'
                        : 'text-slate-900'
                }`}
              >
                {kpi.checkedItems === 0
                  ? '—'
                  : kpi.netSelisih > 0
                    ? `+${kpi.netSelisih.toLocaleString('id-ID')}`
                    : kpi.netSelisih.toLocaleString('id-ID')}
              </div>
              <div className="mt-0.5 text-[11px] text-slate-500">
                {kpi.diffItems} item berbeda dari awal
              </div>
            </div>
          </div>

          {error && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-xs font-medium text-red-800 flex items-center justify-between gap-2">
              <span>{error}</span>
              <button
                type="button"
                onClick={() => setError(null)}
                className="text-red-700 hover:text-red-900"
                aria-label="Tutup error"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {lastActionBanner && (
            <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2.5 flex items-center justify-between gap-3 text-xs font-medium text-emerald-900">
              <div className="flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                <span>{lastActionBanner}</span>
              </div>
              <button
                type="button"
                onClick={() => setLastActionBanner(null)}
                className="text-emerald-700 hover:text-emerald-900"
                aria-label="Tutup info"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* Scope Tabs + Page Info */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="inline-flex flex-wrap items-center gap-1 p-1 bg-white border border-slate-200 rounded-lg self-start">
              <button
                type="button"
                onClick={() => setScopeFilter('location')}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                  scopeFilter === 'location'
                    ? 'bg-slate-900 text-white'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Barang Lokasi Ini ({locationItems.length})
              </button>
              <button
                type="button"
                onClick={() => setScopeFilter('all_master')}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                  scopeFilter === 'all_master'
                    ? 'bg-slate-900 text-white'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Semua Master ({uniqueItems.length})
              </button>
              <button
                type="button"
                onClick={() => setScopeFilter('checked')}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                  scopeFilter === 'checked'
                    ? 'bg-blue-600 text-white'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Sudah Dicek ({checkedCodes.length})
              </button>
            </div>

            {filteredItems.length > 0 && (
              <div className="text-xs text-slate-600">
                Halaman{' '}
                <span className="font-mono font-semibold text-slate-900">{safePage}</span> /{' '}
                <span className="font-mono font-semibold text-slate-900">{totalPages}</span> ·{' '}
                Grid 3×5 ({paginatedItems.length} barang tampil)
              </div>
            )}
          </div>

          {/* 3 x 5 Visual Photo Grid (15 Items Per Page) */}
          {paginatedItems.length === 0 ? (
            <div className="bg-white border border-slate-200 rounded-xl p-10 text-center space-y-1.5">
              <p className="text-sm font-medium text-slate-900">
                Tidak ada barang yang ditampilkan untuk filter ini.
              </p>
              <p className="text-xs text-slate-500">
                Ubah kata kunci pencarian atau pilih tab &ldquo;Semua Master&rdquo; untuk menampilkan
                semua barang.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {paginatedItems.map((item) => {
                const tally = tallies[item.kodeStok] || null;
                const fisikAwal = getFisikAwal(item.kodeStok);
                const totalCek = tally ? sumSteps(tally.steps) : null;
                const selisih = totalCek !== null ? totalCek - fisikAwal : null;
                const qtyVal = cardQtyInput[item.kodeStok] ?? '';
                const spotVal = cardSpotInput[item.kodeStok] ?? '';
                const isSpotExpanded = expandedSpotCard === item.kodeStok;

                return (
                  <article
                    key={item.kodeStok}
                    className={`bg-white border rounded-xl overflow-hidden flex flex-col transition-colors ${
                      tally ? 'border-blue-300 ring-1 ring-blue-100' : 'border-slate-200'
                    }`}
                  >
                    {/* Top Photo */}
                    <div className="relative aspect-[4/3] bg-slate-100 border-b border-slate-100 overflow-hidden">
                      <ItemPhoto
                        photoUrl={item.photoUrl}
                        alt={item.name}
                        sku={item.kodeStok}
                        className="w-full h-full"
                      />
                      <div className="absolute top-2.5 left-2.5 bg-slate-900/80 text-white font-mono text-[11px] font-semibold px-2 py-0.5 rounded-md backdrop-blur-xs">
                        {item.kodeStok}
                      </div>
                      {tally && (
                        <div className="absolute top-2.5 right-2.5 bg-blue-600 text-white text-[11px] font-semibold px-2 py-0.5 rounded-md">
                          Dicek ({tally.steps.length}×)
                        </div>
                      )}
                    </div>

                    {/* Card Body */}
                    <div className="p-3.5 flex-1 flex flex-col gap-3">
                      <div>
                        <h3
                          className="text-sm font-semibold text-slate-900 line-clamp-2 leading-snug"
                          title={item.name}
                        >
                          {item.name}
                        </h3>
                        <div className="text-[11px] text-slate-500 mt-0.5">
                          {item.category} · {item.unit}
                        </div>
                      </div>

                      {/* Before / After / Diff Strip */}
                      <div className="grid grid-cols-3 bg-slate-50 border border-slate-200/80 rounded-lg divide-x divide-slate-200/80 text-center py-2">
                        <div className="px-1.5">
                          <div className="text-[10px] text-slate-500">Fisik Awal</div>
                          <div className="font-mono tabular-nums text-sm font-semibold text-slate-800">
                            {fisikAwal.toLocaleString('id-ID')}
                          </div>
                        </div>
                        <div className="px-1.5">
                          <div className="text-[10px] text-blue-700 font-medium">Hasil Cek</div>
                          <div className="font-mono tabular-nums text-sm font-bold text-blue-700">
                            {totalCek !== null ? totalCek.toLocaleString('id-ID') : '—'}
                          </div>
                        </div>
                        <div className="px-1.5">
                          <div className="text-[10px] text-slate-500">Selisih</div>
                          <div
                            className={`font-mono tabular-nums text-sm font-semibold ${
                              selisih === null
                                ? 'text-slate-400'
                                : selisih < 0
                                  ? 'text-red-600'
                                  : selisih > 0
                                    ? 'text-emerald-700'
                                    : 'text-slate-600'
                            }`}
                          >
                            {selisih === null
                              ? '—'
                              : selisih > 0
                                ? `+${selisih.toLocaleString('id-ID')}`
                                : selisih.toLocaleString('id-ID')}
                          </div>
                        </div>
                      </div>

                      {/* Quick - / + Stepper Buttons */}
                      <div className="grid grid-cols-4 gap-1.5">
                        <button
                          type="button"
                          onClick={() => applyStep(item.kodeStok, 'subtract', 5)}
                          className="py-1.5 text-xs font-mono font-semibold text-red-700 bg-red-50/70 border border-red-200 hover:bg-red-100 rounded-md transition-colors"
                        >
                          -5
                        </button>
                        <button
                          type="button"
                          onClick={() => applyStep(item.kodeStok, 'subtract', 1)}
                          className="py-1.5 text-xs font-mono font-semibold text-red-700 bg-red-50/70 border border-red-200 hover:bg-red-100 rounded-md transition-colors"
                        >
                          -1
                        </button>
                        <button
                          type="button"
                          onClick={() => applyStep(item.kodeStok, 'add', 1)}
                          className="py-1.5 text-xs font-mono font-semibold text-blue-700 bg-blue-50/70 border border-blue-200 hover:bg-blue-100 rounded-md transition-colors"
                        >
                          +1
                        </button>
                        <button
                          type="button"
                          onClick={() => applyStep(item.kodeStok, 'add', 5)}
                          className="py-1.5 text-xs font-mono font-semibold text-blue-700 bg-blue-50/70 border border-blue-200 hover:bg-blue-100 rounded-md transition-colors"
                        >
                          +5
                        </button>
                      </div>

                      {/* Custom Add / Subtract Input Row */}
                      <div className="flex items-center gap-1.5">
                        <input
                          type="number"
                          min={1}
                          max={SCHEMA_LIMITS.maxQty}
                          value={qtyVal}
                          onChange={(e) =>
                            setCardQtyInput((prev) => ({
                              ...prev,
                              [item.kodeStok]: e.target.value,
                            }))
                          }
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              handleCardCustomApply(item.kodeStok, 'add');
                            }
                          }}
                          placeholder="Jumlah..."
                          className="flex-1 min-w-0 px-2.5 py-1.5 text-xs font-mono tabular-nums border border-slate-200 rounded-md focus:outline-none focus:border-blue-600"
                        />
                        <button
                          type="button"
                          onClick={() => handleCardCustomApply(item.kodeStok, 'subtract')}
                          title="Kurangi stok pengecekan"
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold text-red-700 bg-white border border-red-200 hover:bg-red-50 rounded-md transition-colors shrink-0"
                        >
                          <Minus className="w-3.5 h-3.5" />
                          Kurang
                        </button>
                        <button
                          type="button"
                          onClick={() => handleCardCustomApply(item.kodeStok, 'add')}
                          title="Tambah stok pengecekan"
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-md transition-colors shrink-0"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          Tambah
                        </button>
                      </div>

                      {/* Optional Spot Note Toggle + Clear Item Tally */}
                      <div className="flex items-center justify-between text-[11px] pt-1 border-t border-slate-100">
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedSpotCard(isSpotExpanded ? null : item.kodeStok)
                          }
                          className="text-slate-500 hover:text-blue-700 font-medium"
                        >
                          {isSpotExpanded
                            ? 'Tutup catatan titik'
                            : spotVal
                              ? `Titik: ${spotVal}`
                              : '+ Catatan titik/rak'}
                        </button>
                        {tally && (
                          <button
                            type="button"
                            onClick={() => clearItemTally(item.kodeStok)}
                            className="inline-flex items-center gap-1 text-slate-400 hover:text-red-600"
                            title="Reset hitungan barang ini"
                          >
                            <Trash2 className="w-3 h-3" />
                            Reset
                          </button>
                        )}
                      </div>

                      {isSpotExpanded && (
                        <input
                          type="text"
                          maxLength={60}
                          value={spotVal}
                          onChange={(e) =>
                            setCardSpotInput((prev) => ({
                              ...prev,
                              [item.kodeStok]: e.target.value,
                            }))
                          }
                          placeholder="Titik rak/area (mis. Rak A, Bar Depan)..."
                          className="w-full px-2.5 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-md focus:bg-white focus:outline-none focus:border-blue-600"
                        />
                      )}

                      {/* Compact Breakdown Trail Chips */}
                      {tally && tally.steps.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1 pt-1">
                          {tally.steps.map((step, sIdx) => (
                            <span
                              key={step.id}
                              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 text-[10px] bg-slate-100 border border-slate-200 rounded text-slate-700"
                            >
                              <span
                                className={`font-mono font-semibold ${
                                  step.delta < 0 ? 'text-red-700' : 'text-blue-700'
                                }`}
                              >
                                {sIdx === 0
                                  ? step.delta
                                  : step.delta >= 0
                                    ? `+${step.delta}`
                                    : step.delta}
                              </span>
                              {step.spot && (
                                <span
                                  className="text-slate-500 max-w-[65px] truncate"
                                  title={step.spot}
                                >
                                  ({step.spot})
                                </span>
                              )}
                              <button
                                type="button"
                                onClick={() => removeTallyStep(item.kodeStok, step.id)}
                                className="text-slate-400 hover:text-red-600 ml-0.5"
                                title="Hapus langkah ini"
                                aria-label="Hapus langkah"
                              >
                                <X className="w-2.5 h-2.5" />
                              </button>
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}

          {/* Pagination Bar (15 per page — 3 x 5) */}
          {filteredItems.length > 0 && (
            <div className="bg-white border border-slate-200 rounded-xl px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="text-xs text-slate-600">
                Menampilkan{' '}
                <span className="font-mono font-semibold text-slate-900">
                  {startIndex + 1}–{Math.min(startIndex + PAGE_SIZE, filteredItems.length)}
                </span>{' '}
                dari{' '}
                <span className="font-mono font-semibold text-slate-900">
                  {filteredItems.length}
                </span>{' '}
                barang (15 foto per halaman · 3×5)
              </div>

              {totalPages > 1 && (
                <div className="flex items-center gap-1 self-start sm:self-auto">
                  <button
                    type="button"
                    disabled={safePage <= 1}
                    onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                  >
                    <ChevronLeft className="w-3.5 h-3.5" />
                    Sebelumnya
                  </button>

                  {pageNumbers.map((entry, idx) =>
                    entry === 'ellipsis' ? (
                      <span
                        key={`ellipsis-${idx}`}
                        className="px-1.5 text-xs text-slate-400 select-none"
                      >
                        ...
                      </span>
                    ) : (
                      <button
                        key={entry}
                        type="button"
                        onClick={() => setCurrentPage(entry)}
                        className={`min-w-[32px] h-8 px-2 text-xs font-mono font-medium rounded-lg border transition-colors ${
                          entry === safePage
                            ? 'bg-blue-600 border-blue-600 text-white'
                            : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                        }`}
                      >
                        {entry}
                      </button>
                    )
                  )}

                  <button
                    type="button"
                    disabled={safePage >= totalPages}
                    onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                  >
                    Berikutnya
                    <ChevronRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Bottom Save & Session Options Bar */}
          <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
            <div className="flex flex-col sm:flex-row sm:items-center gap-3 flex-1">
              <input
                type="text"
                value={sessionNotes}
                onChange={(e) => setSessionNotes(e.target.value)}
                maxLength={SCHEMA_LIMITS.notesMax}
                placeholder="Catatan sesi opname (mis. Pengecekan gudang & dapur shift sore)..."
                className="flex-1 max-w-md px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-lg focus:bg-white focus:outline-none focus:border-blue-600"
              />
              <label className="inline-flex items-center gap-2 text-xs text-slate-700 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={applyToLiveStock}
                  onChange={(e) => setApplyToLiveStock(e.target.checked)}
                  className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                />
                Perbarui stok live lokasi sesuai hasil opname
              </label>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {checkedCodes.length > 0 &&
                (confirmReset ? (
                  <div className="inline-flex items-center gap-1.5 bg-red-50 border border-red-200 rounded-lg px-2.5 py-1.5">
                    <span className="text-xs font-medium text-red-800">Reset semua hitungan?</span>
                    <button
                      type="button"
                      onClick={handleResetDraft}
                      className="px-2 py-0.5 text-xs font-semibold text-white bg-red-600 hover:bg-red-700 rounded"
                    >
                      Ya
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmReset(false)}
                      className="px-2 py-0.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded"
                    >
                      Batal
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmReset(true)}
                    className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-600 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    Reset Draf
                  </button>
                ))}

              <button
                type="button"
                disabled={saving || checkedCodes.length === 0}
                onClick={() => void handleSaveOpname()}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg disabled:opacity-50 transition-colors whitespace-nowrap"
              >
                <Save className="w-4 h-4" />
                {saving
                  ? 'Menyimpan...'
                  : `Simpan Hasil Opname (${checkedCodes.length} Barang)`}
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
};
