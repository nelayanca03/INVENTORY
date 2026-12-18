import React, { useMemo, useState } from 'react';
import {
  ArrowLeftRight,
  Calendar,
  Check,
  CheckCheck,
  ClipboardCheck,
  Database,
  Download,
  Filter,
  LayoutGrid,
  MapPin,
  Plus,
  Save,
  Search,
  SlidersHorizontal,
  Table2,
  Trash2,
  X,
} from 'lucide-react';
import {
  SCHEMA_LIMITS,
  canUserAccessLocation,
  computeSaldoAkhir,
  type InventoryItem,
  type LocationDoc,
  type OpnameLiveEntry,
  type OpnameSession,
  type StockLedger,
  type UserProfile,
} from '../types';
import { mutateOrQueue } from '../lib/apiClient';
import { exportStockCheckReport } from '../lib/excelUtils';
import { buildPriorOpnameCarryForwardMap, resolveOpeningStock } from '../lib/opnameCarryForward';
import { ItemPhoto } from './ItemPhoto';
import {
  DateRangePicker,
  formatRangeDisplay,
  getTodayIso,
  type DateRangeValue,
} from './DateRangePicker';

interface InventoryViewProps {
  items: InventoryItem[];
  locations: LocationDoc[];
  ledgerByKey: Map<string, StockLedger>;
  opnameSessions: OpnameSession[];
  opnameLiveEntries?: OpnameLiveEntry[];
  profile: UserProfile;
  loading: boolean;
  seeding: boolean;
  onSeedDemo: () => void;
  onOpenNewItem: () => void;
  onOpenDetail: (item: InventoryItem) => void;
  onOpenAdjust: (item: InventoryItem, locationId?: string) => void;
  onOpenTransfer: (item: InventoryItem) => void;
  onOpnameSaved: (message: string) => void;
  onOpenDeleteData: (locationId?: string) => void;
  onOpenDeleteItem?: (item: InventoryItem, locationId?: string) => void;
  onOpenOpnameView: (locationId: string, checkDate: string) => void;
}

interface DraftValues {
  fisikAwal: string;
  fisikSesudah: string;
}

function formatDateLong(dateStr: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return dateStr;
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return dt.toLocaleDateString('id-ID', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
}

export const InventoryView: React.FC<InventoryViewProps> = ({
  items,
  locations,
  ledgerByKey,
  opnameSessions,
  opnameLiveEntries = [],
  profile,
  loading,
  seeding,
  onSeedDemo,
  onOpenNewItem,
  onOpenDetail,
  onOpenAdjust,
  onOpenTransfer,
  onOpnameSaved,
  onOpenDeleteData,
  onOpenDeleteItem,
  onOpenOpnameView,
}) => {
  const activeLocations = useMemo(() => locations.filter((l) => l.active), [locations]);
  const accessibleLocations = useMemo(
    () => activeLocations.filter((l) => canUserAccessLocation(profile, l.id)),
    [activeLocations, profile]
  );

  const defaultLoc = accessibleLocations[0]?.id || '';

  const [selectedLocationId, setSelectedLocationId] = useState<string>(defaultLoc);
  const [dateRange, setDateRange] = useState<DateRangeValue>(() => {
    const today = getTodayIso();
    return { start: today, end: today };
  });
  const [search, setSearch] = useState('');
  const [inStockOnly, setInStockOnly] = useState(false);
  const [showAllMaster, setShowAllMaster] = useState(false);
  const [viewMode, setViewMode] = useState<'table' | 'photo'>('table');

  // Inline Opname / Pengecekan Sebelum & Sesudah state
  const [opnameMode, setOpnameMode] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, DraftValues>>({});
  const [sessionNotes, setSessionNotes] = useState('');
  const [applyToLiveStock, setApplyToLiveStock] = useState(true);
  const [savingOpname, setSavingOpname] = useState(false);
  const [opnameError, setOpnameError] = useState<string | null>(null);

  const effectiveLocationId =
    selectedLocationId && accessibleLocations.some((l) => l.id === selectedLocationId)
      ? selectedLocationId
      : accessibleLocations[0]?.id || '';

  const selectedLocation = useMemo(
    () => accessibleLocations.find((l) => l.id === effectiveLocationId) || null,
    [accessibleLocations, effectiveLocationId]
  );

  const canOpnameLocation =
    Boolean(effectiveLocationId) && canUserAccessLocation(profile, effectiveLocationId);

  const rangeStart = dateRange.start || getTodayIso();
  const rangeEnd = dateRange.end || rangeStart;
  const isSingleDay = rangeStart === rangeEnd;
  const opnameTargetDate = rangeEnd;
  const rangeDisplayLabel = formatRangeDisplay({ start: rangeStart, end: rangeEnd });
  const rangeExportStamp = isSingleDay ? rangeStart : `${rangeStart}_sd_${rangeEnd}`;

  // Saved sessions for the chosen location (sorted newest first)
  const locationSessions = useMemo(
    () =>
      opnameSessions
        .filter((s) => s.locationId === effectiveLocationId)
        .sort((a, b) => b.checkDate.localeCompare(a.checkDate)),
    [opnameSessions, effectiveLocationId]
  );

  const locationSessionDates = useMemo(
    () => new Set(locationSessions.map((s) => s.checkDate)),
    [locationSessions]
  );

  // All sessions within the selected date range (sorted oldest -> newest)
  const rangeSessions = useMemo(
    () =>
      locationSessions
        .filter((s) => s.checkDate >= rangeStart && s.checkDate <= rangeEnd)
        .sort((a, b) => a.checkDate.localeCompare(b.checkDate)),
    [locationSessions, rangeStart, rangeEnd]
  );

  const activeSession = rangeSessions.length > 0 ? rangeSessions[rangeSessions.length - 1] : null;

  const sessionEntryByCode = useMemo(() => {
    const map = new Map<string, { fisikAwal: number; fisikSesudah: number; notes: string }>();
    for (const sess of rangeSessions) {
      for (const entry of sess.entries) {
        const existing = map.get(entry.kodeStok);
        if (!existing) {
          map.set(entry.kodeStok, { ...entry });
        } else {
          // Earliest fisikAwal in range -> Latest fisikSesudah in range
          map.set(entry.kodeStok, {
            fisikAwal: existing.fisikAwal,
            fisikSesudah: entry.fisikSesudah,
            notes: entry.notes || existing.notes,
          });
        }
      }
    }
    return map;
  }, [rangeSessions]);

  const priorCarryForwardMap = useMemo(
    () =>
      buildPriorOpnameCarryForwardMap({
        opnameSessions,
        opnameLiveEntries,
        locationId: effectiveLocationId,
        beforeDate: rangeStart,
      }),
    [opnameSessions, opnameLiveEntries, effectiveLocationId, rangeStart]
  );

  // Compute display rows for the chosen Location & Date
  const allMasterRows = useMemo(() => {
    return items.map((item) => {
      const ledger = effectiveLocationId
        ? ledgerByKey.get(`${item.kodeStok}__${effectiveLocationId}`)
        : undefined;
      const liveStock = ledger ? ledger.fisik : 0;
      const saved = sessionEntryByCode.get(item.kodeStok);
      const hasPriorOpname = priorCarryForwardMap.has(item.kodeStok);
      const existsInLocation = Boolean(ledger || saved || hasPriorOpname);

      const fisikAwal = resolveOpeningStock({
        kodeStok: item.kodeStok,
        savedFisikAwal: saved?.fisikAwal,
        priorCarryForwardMap,
        ledger,
      });
      const fisikSesudah = saved ? saved.fisikSesudah : null;

      return {
        item,
        fisikAwal,
        fisikSesudah,
        liveStock,
        existsInLocation,
      };
    });
  }, [items, effectiveLocationId, ledgerByKey, sessionEntryByCode, priorCarryForwardMap]);

  const locationOnlyRows = useMemo(
    () => allMasterRows.filter((r) => r.existsInLocation),
    [allMasterRows]
  );

  const allRows = useMemo(
    () => (showAllMaster ? allMasterRows : locationOnlyRows),
    [showAllMaster, allMasterRows, locationOnlyRows]
  );

  const inStockCount = useMemo(
    () =>
      allRows.filter(
        (r) => r.fisikAwal > 0 || (r.fisikSesudah !== null && r.fisikSesudah > 0)
      ).length,
    [allRows]
  );

  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return allRows.filter((r) => {
      if (inStockOnly) {
        const hasStock = r.fisikAwal > 0 || (r.fisikSesudah !== null && r.fisikSesudah > 0);
        if (!hasStock) return false;
      }
      if (q) {
        return (
          r.item.kodeStok.toLowerCase().includes(q) ||
          r.item.name.toLowerCase().includes(q) ||
          r.item.category.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [allRows, search, inStockOnly]);

  const startOpnameMode = () => {
    if (!canOpnameLocation) return;
    const nextDrafts: Record<string, DraftValues> = {};
    for (const row of allRows) {
      nextDrafts[row.item.kodeStok] = {
        fisikAwal: String(row.fisikAwal),
        fisikSesudah:
          row.fisikSesudah !== null ? String(row.fisikSesudah) : String(row.fisikAwal),
      };
    }
    setDrafts(nextDrafts);
    setSessionNotes(activeSession?.notes || '');
    const hasLaterSession = locationSessions.some((s) => s.checkDate > opnameTargetDate);
    setApplyToLiveStock(!hasLaterSession);
    setOpnameError(null);
    setViewMode('table');
    setOpnameMode(true);
  };

  const cancelOpnameMode = () => {
    setOpnameMode(false);
    setDrafts({});
    setOpnameError(null);
  };

  const updateDraftField = (
    kodeStok: string,
    field: 'fisikAwal' | 'fisikSesudah',
    value: string
  ) => {
    setDrafts((prev) => {
      const cur = prev[kodeStok] || { fisikAwal: '0', fisikSesudah: '0' };
      return {
        ...prev,
        [kodeStok]: {
          ...cur,
          [field]: value,
        },
      };
    });
  };

  const handleMatchAllToAwal = () => {
    setDrafts((prev) => {
      const next: Record<string, DraftValues> = {};
      for (const row of allRows) {
        const cur = prev[row.item.kodeStok] || {
          fisikAwal: String(row.fisikAwal),
          fisikSesudah: String(row.fisikAwal),
        };
        next[row.item.kodeStok] = {
          fisikAwal: cur.fisikAwal,
          fisikSesudah: cur.fisikAwal,
        };
      }
      return next;
    });
  };

  const handleSaveOpname = async () => {
    if (!effectiveLocationId) return;
    setOpnameError(null);

    const entries = allRows.map((row) => {
      const d = drafts[row.item.kodeStok];
      const awalNum = Math.max(0, Math.round(Number(d?.fisikAwal ?? row.fisikAwal) || 0));
      const sesudahNum = Math.max(
        0,
        Math.round(Number(d?.fisikSesudah ?? row.fisikAwal) || 0)
      );
      return {
        kodeStok: row.item.kodeStok,
        fisikAwal: Math.min(SCHEMA_LIMITS.maxQty, awalNum),
        fisikSesudah: Math.min(SCHEMA_LIMITS.maxQty, sesudahNum),
        notes: '',
      };
    });

    if (entries.length === 0) {
      setOpnameError('Belum ada item inventory untuk dicek.');
      return;
    }

    setSavingOpname(true);
    try {
      const res = await mutateOrQueue<{ checkedCount: number; changedCount: number }>({
        method: 'POST',
        endpoint: '/api/opname',
        body: {
          locationId: effectiveLocationId,
          checkDate: opnameTargetDate,
          notes: sessionNotes.trim(),
          applyToLiveStock,
          entries,
        },
        label: `Opname ${selectedLocation?.code || effectiveLocationId} (${opnameTargetDate})`,
      });

      setOpnameMode(false);
      setDrafts({});

      const locLabel = selectedLocation?.name || effectiveLocationId;
      onOpnameSaved(
        res.queuedOffline
          ? `Hasil pengecekan ${locLabel} (${opnameTargetDate}) disimpan ke antrean offline.`
          : `Pengecekan stok ${locLabel} tanggal ${formatDateLong(opnameTargetDate)} tersimpan (${res.data?.checkedCount ?? entries.length} item, ${res.data?.changedCount ?? 0} selisih).`
      );
    } catch (err) {
      setOpnameError(err instanceof Error ? err.message : 'Gagal menyimpan hasil pengecekan.');
    } finally {
      setSavingOpname(false);
    }
  };

  // Live KPI metrics (reflecting draft inputs if in opnameMode)
  const summary = useMemo(() => {
    let totalAwal = 0;
    let totalSesudah = 0;
    let checkedItems = 0;
    let diffItems = 0;

    for (const row of filteredRows) {
      if (opnameMode) {
        const d = drafts[row.item.kodeStok];
        const a = Math.max(0, Math.round(Number(d?.fisikAwal ?? row.fisikAwal) || 0));
        const s = Math.max(0, Math.round(Number(d?.fisikSesudah ?? a) || 0));
        totalAwal += a;
        totalSesudah += s;
        checkedItems++;
        if (s !== a) diffItems++;
      } else {
        totalAwal += row.fisikAwal;
        if (row.fisikSesudah !== null) {
          totalSesudah += row.fisikSesudah;
          checkedItems++;
          if (row.fisikSesudah !== row.fisikAwal) diffItems++;
        }
      }
    }

    return {
      totalAwal,
      totalSesudah,
      checkedItems,
      diffItems,
      totalSelisih: checkedItems > 0 ? totalSesudah - totalAwal : 0,
    };
  }, [filteredRows, opnameMode, drafts]);

  if (loading) {
    return (
      <div className="bg-white border border-slate-200 rounded-xl p-8 animate-pulse space-y-4">
        <div className="h-5 w-64 bg-slate-200 rounded" />
        <div className="h-64 bg-slate-100 rounded-lg" />
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {/* Location & Date Selector Strip */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 flex-1 max-w-2xl">
            <div>
              <label
                htmlFor="inv-location-select"
                className="flex items-center gap-1.5 text-xs font-semibold text-slate-700 mb-1.5"
              >
                <MapPin className="w-3.5 h-3.5 text-blue-600" />
                Pilih Lokasi
              </label>
              {accessibleLocations.length === 0 ? (
                <div className="w-full px-3 py-2 text-xs font-medium bg-amber-50 border border-amber-200 rounded-lg text-amber-800">
                  0 Lokasi — Belum ada akses lokasi
                </div>
              ) : (
                <select
                  id="inv-location-select"
                  value={effectiveLocationId}
                  disabled={opnameMode || accessibleLocations.length <= 1}
                  onChange={(e) => {
                    setSelectedLocationId(e.target.value);
                    setOpnameError(null);
                  }}
                  className="w-full px-3 py-2 text-sm font-medium bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600 disabled:bg-slate-50"
                >
                  {accessibleLocations.map((loc) => (
                    <option key={loc.id} value={loc.id}>
                      {loc.code} — {loc.name}
                    </option>
                  ))}
                </select>
              )}
            </div>

            <div>
              <label className="flex items-center gap-1.5 text-xs font-semibold text-slate-700 mb-1.5">
                <Calendar className="w-3.5 h-3.5 text-blue-600" />
                Rentang Tanggal Pengecekan
              </label>
              <DateRangePicker
                value={{ start: rangeStart, end: rangeEnd }}
                onChange={(next) => {
                  if (next.start && next.end) setDateRange(next);
                  setOpnameError(null);
                }}
                highlightedDates={locationSessionDates}
                disabled={opnameMode}
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {items.length > 0 && !opnameMode && (
              <button
                type="button"
                onClick={() => onOpenOpnameView(effectiveLocationId, opnameTargetDate)}
                disabled={!canOpnameLocation}
                title={
                  canOpnameLocation
                    ? 'Buka fitur Opname / Pengecekan bertahap untuk lokasi & tanggal ini'
                    : 'Anda hanya dapat melakukan opname pada lokasi cabang Anda'
                }
                className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-40 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
              >
                <ClipboardCheck className="w-4 h-4" />
                {activeSession ? 'Lanjutkan Opname Bertahap' : 'Buka Opname Bertahap'}
              </button>
            )}

            {profile.role === 'central_admin' && items.length > 0 && !opnameMode && (
              <button
                type="button"
                onClick={() =>
                  exportStockCheckReport(
                    filteredRows.map((r, i) => ({
                      no: i + 1,
                      kodeStok: r.item.kodeStok,
                      name: r.item.name,
                      fisikAwal: r.fisikAwal,
                      fisikSesudah: r.fisikSesudah,
                    })),
                    selectedLocation?.code || 'lokasi',
                    rangeExportStamp,
                    'xlsx'
                  )
                }
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 transition-colors whitespace-nowrap cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                Export Excel
              </button>
            )}

            {profile.role !== 'branch_staff' && items.length > 0 && !opnameMode && (
              <button
                type="button"
                onClick={() => onOpenDeleteData(effectiveLocationId || undefined)}
                title="Hapus data massal lokasi ini atau seluruh Master (wajib password)"
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-red-700 bg-white border border-red-200 rounded-lg hover:bg-red-50 transition-colors whitespace-nowrap cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Hapus Massal
              </button>
            )}
          </div>
        </div>

        {/* Saved check dates quick bar for selected location */}
        {locationSessions.length > 0 && !opnameMode && (
          <div className="pt-3 border-t border-slate-100 flex flex-wrap items-center gap-2 text-xs">
            <span className="text-slate-500 font-medium">Riwayat Tanggal Pengecekan:</span>
            {locationSessions.slice(0, 6).map((sess) => {
              const isSelected =
                sess.checkDate >= rangeStart && sess.checkDate <= rangeEnd;
              return (
                <button
                  key={sess.id}
                  type="button"
                  onClick={() =>
                    setDateRange({ start: sess.checkDate, end: sess.checkDate })
                  }
                  className={`px-2.5 py-1 rounded-md font-mono text-[11px] border transition-colors ${
                    isSelected
                      ? 'bg-slate-900 border-slate-900 text-white'
                      : 'bg-slate-50 border-slate-200 text-slate-700 hover:bg-slate-100'
                  }`}
                >
                  {sess.checkDate}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* 4-Column Flat KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 bg-white border border-slate-200 rounded-xl divide-y lg:divide-y-0 lg:divide-x divide-slate-200">
        <div className="p-4">
          <div className="text-xs font-medium text-slate-500">Total Kode Stok</div>
          <div className="mt-1 text-2xl font-mono tabular-nums font-bold text-slate-900">
            {filteredRows.length}
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500">
            {selectedLocation ? selectedLocation.code : 'Lokasi'} · {rangeDisplayLabel}
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs font-medium text-slate-500">Total Fisik Awal</div>
          <div className="mt-1 text-2xl font-mono tabular-nums font-bold text-slate-900">
            {summary.totalAwal.toLocaleString('id-ID')}
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500">Sebelum pengecekan</div>
        </div>
        <div className="p-4">
          <div className="text-xs font-medium text-slate-500">Fisik Setelah Pengecekan</div>
          <div className="mt-1 text-2xl font-mono tabular-nums font-bold text-blue-700">
            {summary.checkedItems > 0 ? summary.totalSesudah.toLocaleString('id-ID') : '—'}
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500">
            {summary.checkedItems > 0
              ? `${summary.checkedItems} dari ${filteredRows.length} item dicek`
              : 'Belum dilakukan pengecekan'}
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs font-medium text-slate-500">Selisih Pengecekan</div>
          <div
            className={`mt-1 text-2xl font-mono tabular-nums font-bold ${
              summary.checkedItems === 0
                ? 'text-slate-400'
                : summary.totalSelisih < 0
                  ? 'text-red-700'
                  : summary.totalSelisih > 0
                    ? 'text-emerald-700'
                    : 'text-slate-900'
            }`}
          >
            {summary.checkedItems === 0
              ? '—'
              : summary.totalSelisih > 0
                ? `+${summary.totalSelisih.toLocaleString('id-ID')}`
                : summary.totalSelisih.toLocaleString('id-ID')}
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500">
            {summary.checkedItems === 0
              ? 'Klik Mulai Opname untuk cek'
              : `${summary.diffItems} item memiliki selisih`}
          </div>
        </div>
      </div>

      {/* No Accessible Location State OR Empty Catalog State */}
      {accessibleLocations.length === 0 ? (
        <div className="bg-amber-50 border border-amber-200 rounded-xl p-8 text-center max-w-2xl mx-auto">
          <h3 className="text-base font-semibold text-amber-950">
            Akun Anda Belum Memiliki Akses Lokasi (0 Lokasi)
          </h3>
          <p className="mt-2 text-xs text-amber-800 max-w-md mx-auto">
            Hubungi Admin Pusat pada menu Cabang &amp; Akun untuk memilih satu atau lebih lokasi
            yang dapat Anda akses.
          </p>
        </div>
      ) : items.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-xl p-10 text-center max-w-2xl mx-auto">
          <h3 className="text-base font-semibold text-slate-900">
            Daftar Inventory masih kosong
          </h3>
          <p className="mt-2 text-sm text-slate-600 max-w-md mx-auto">
            Input barang baru berdasarkan Kode Stok, impor file Excel template opname, atau muat
            data contoh untuk mulai melakukan pengecekan stok.
          </p>
          <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
            {profile.role === 'central_admin' && (
              <button
                type="button"
                onClick={onSeedDemo}
                disabled={seeding}
                className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-50 transition-colors"
              >
                <Database className="w-4 h-4" />
                {seeding ? 'Memuat Data Contoh...' : 'Muat Data Contoh Inventory'}
              </button>
            )}
            <button
              type="button"
              onClick={onOpenNewItem}
              className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium text-slate-800 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 transition-colors"
            >
              <Plus className="w-4 h-4" />
              Input Barang Baru
            </button>
          </div>
        </div>
      ) : (
        <>
          {/* Opname Active Banner */}
          {opnameMode && (
            <div className="bg-blue-50 border border-blue-200 rounded-xl p-4 space-y-3">
              <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                <div>
                  <div className="text-sm font-semibold text-blue-950">
                    Mode Opname / Pengecekan Stok — {selectedLocation?.name} ({formatDateLong(opnameTargetDate)})
                  </div>
                  <p className="text-xs text-blue-800 mt-0.5">
                    Isi atau sesuaikan <strong>Fisik Awal</strong> (sebelum) dan{' '}
                    <strong>Fisik Setelah Pengecekan</strong> (sesudah) langsung pada tabel di bawah,
                    lalu klik Simpan.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={handleMatchAllToAwal}
                    className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-blue-900 bg-white border border-blue-200 rounded-lg hover:bg-blue-100/60 whitespace-nowrap"
                  >
                    <CheckCheck className="w-3.5 h-3.5" />
                    Samakan Semua ke Fisik Awal
                  </button>
                  <button
                    type="button"
                    onClick={cancelOpnameMode}
                    disabled={savingOpname}
                    className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 whitespace-nowrap"
                  >
                    <X className="w-3.5 h-3.5" />
                    Batal
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleSaveOpname()}
                    disabled={savingOpname}
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg whitespace-nowrap"
                  >
                    <Save className="w-3.5 h-3.5" />
                    {savingOpname ? 'Menyimpan...' : 'Simpan Hasil Pengecekan'}
                  </button>
                </div>
              </div>

              <div className="flex flex-col sm:flex-row sm:items-center gap-3 pt-2 border-t border-blue-200/70">
                <input
                  type="text"
                  value={sessionNotes}
                  onChange={(e) => setSessionNotes(e.target.value)}
                  maxLength={300}
                  placeholder="Catatan opname / pengecekan (opsional)..."
                  className="flex-1 px-3 py-1.5 text-xs bg-white border border-blue-200 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
                />
                <label className="inline-flex items-center gap-2 text-xs text-blue-950 font-medium cursor-pointer shrink-0">
                  <input
                    type="checkbox"
                    checked={applyToLiveStock}
                    onChange={(e) => setApplyToLiveStock(e.target.checked)}
                    className="rounded border-blue-300 text-blue-600 focus:ring-blue-600"
                  />
                  Perbarui stok aktif lokasi sesuai hasil pengecekan
                </label>
              </div>

              {opnameError && (
                <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs font-medium text-red-800">
                  {opnameError}
                </div>
              )}
            </div>
          )}

          {/* Search & View Switch Toolbar */}
          <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-col lg:flex-row gap-3 items-stretch lg:items-center justify-between">
            <div className="relative flex-1 max-w-xl">
              <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Cari Kode Stok (misal: STO1901) atau Nama Item..."
                className="w-full pl-10 pr-4 py-2 text-sm bg-slate-50 border border-slate-200 rounded-lg focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {allMasterRows.length > locationOnlyRows.length && (
                <button
                  type="button"
                  onClick={() => setShowAllMaster((v) => !v)}
                  className={`px-3 py-2 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap ${
                    showAllMaster
                      ? 'bg-blue-50 border-blue-300 text-blue-800'
                      : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  {showAllMaster
                    ? `Menampilkan Semua Master (${allMasterRows.length})`
                    : `Tampilkan Semua Master (${allMasterRows.length})`}
                </button>
              )}

              <button
                type="button"
                onClick={() => setInStockOnly((v) => !v)}
                className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap ${
                  inStockOnly
                    ? 'bg-emerald-50 border-emerald-300 text-emerald-800'
                    : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                }`}
              >
                <Filter className="w-3.5 h-3.5" />
                Hanya Ada Stok ({inStockCount})
              </button>

              {!opnameMode && (
                <div className="inline-flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
                  <button
                    type="button"
                    onClick={() => setViewMode('table')}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                      viewMode === 'table'
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    <Table2 className="w-3.5 h-3.5" />
                    Daftar Inventory
                  </button>
                  <button
                    type="button"
                    onClick={() => setViewMode('photo')}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                      viewMode === 'photo'
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    <LayoutGrid className="w-3.5 h-3.5" />
                    Katalog Foto
                  </button>
                </div>
              )}
            </div>
          </div>

          {filteredRows.length === 0 ? (
            <div className="bg-white border border-slate-200 rounded-xl p-10 text-center space-y-3">
              <p className="text-sm font-medium text-slate-900">
                {locationOnlyRows.length === 0 && !showAllMaster
                  ? `Belum ada barang tercatat di ${selectedLocation?.name || 'lokasi ini'}.`
                  : 'Tidak ada item yang cocok dengan filter atau pencarian Anda.'}
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2">
                {!showAllMaster && allMasterRows.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowAllMaster(true)}
                    className="px-3.5 py-2 text-xs font-medium text-blue-700 bg-blue-50 hover:bg-blue-100 rounded-lg"
                  >
                    Tampilkan Semua Master ({allMasterRows.length})
                  </button>
                )}
                {(search || inStockOnly) && (
                  <button
                    type="button"
                    onClick={() => {
                      setSearch('');
                      setInStockOnly(false);
                    }}
                    className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg"
                  >
                    Reset filter
                  </button>
                )}
              </div>
            </div>
          ) : viewMode === 'table' || opnameMode ? (
            /* Simplified Daftar Inventory Table: No | Kode Stok | Nama Item | Fisik Awal | Fisik Setelah Pengecekan */
            <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
              <div className="px-5 py-3 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="text-sm font-semibold text-slate-900">
                    {selectedLocation ? `${selectedLocation.code} — ${selectedLocation.name}` : 'Daftar Inventory'}
                  </div>
                  <div className="text-xs text-slate-500 mt-0.5">
                    Periode:{' '}
                    <span className="font-mono font-medium text-slate-700">
                      {isSingleDay ? formatDateLong(rangeStart) : rangeDisplayLabel}
                    </span>
                    {activeSession ? (
                      <>
                        {' · '}
                        <span className="text-emerald-700 font-medium">
                          {rangeSessions.length > 1
                            ? `${rangeSessions.length} sesi pengecekan (terakhir oleh ${activeSession.updatedByName})`
                            : `Sudah dicek oleh ${activeSession.updatedByName}`}
                        </span>
                        {activeSession.notes ? ` · "${activeSession.notes}"` : ''}
                      </>
                    ) : (
                      <> · Belum ada catatan opname pada rentang tanggal ini</>
                    )}
                  </div>
                </div>
                {!opnameMode && canOpnameLocation && (
                  <button
                    type="button"
                    onClick={startOpnameMode}
                    className="text-xs font-semibold text-blue-700 hover:text-blue-800 whitespace-nowrap cursor-pointer"
                  >
                    {activeSession ? 'Ubah Cepat di Tabel →' : 'Edit Cepat di Tabel →'}
                  </button>
                )}
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-sm">
                  <thead>
                    <tr className="bg-slate-50/70 border-b border-slate-200 text-xs font-semibold text-slate-600">
                      <th className="py-3 px-4 text-center w-14">No</th>
                      <th className="py-3 px-4 whitespace-nowrap w-36">Kode Stok</th>
                      <th className="py-3 px-4 min-w-[260px]">Nama Item</th>
                      <th className="py-3 px-4 text-right whitespace-nowrap w-40">
                        Fisik Awal
                      </th>
                      <th className="py-3 px-4 text-right whitespace-nowrap w-52">
                        Fisik Setelah Pengecekan
                      </th>
                      <th className="py-3 px-4 text-right whitespace-nowrap w-28">Selisih</th>
                      {!opnameMode && (
                        <th className="py-3 px-4 text-right whitespace-nowrap w-36">Aksi</th>
                      )}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {filteredRows.map((row, index) => {
                      const draft = drafts[row.item.kodeStok];
                      const awalVal = opnameMode
                        ? Math.max(0, Math.round(Number(draft?.fisikAwal ?? row.fisikAwal) || 0))
                        : row.fisikAwal;
                      const sesudahVal = opnameMode
                        ? Math.max(
                            0,
                            Math.round(Number(draft?.fisikSesudah ?? awalVal) || 0)
                          )
                        : row.fisikSesudah;
                      const selisih = sesudahVal !== null ? sesudahVal - awalVal : null;

                      return (
                        <tr
                          key={row.item.kodeStok}
                          className={`transition-colors ${
                            opnameMode && selisih !== null && selisih !== 0
                              ? 'bg-amber-50/40'
                              : 'hover:bg-slate-50/80'
                          }`}
                        >
                          <td className="py-3 px-4 text-center font-mono tabular-nums text-xs text-slate-500">
                            {index + 1}
                          </td>

                          <td className="py-3 px-4 font-mono text-xs font-semibold text-blue-700 whitespace-nowrap">
                            <button
                              type="button"
                              onClick={() => onOpenDetail(row.item)}
                              className="hover:underline text-left"
                            >
                              {row.item.kodeStok}
                            </button>
                          </td>

                          <td className="py-3 px-4">
                            <button
                              type="button"
                              onClick={() => onOpenDetail(row.item)}
                              className="flex items-center gap-3 text-left group w-full"
                            >
                              <ItemPhoto
                                photoUrl={row.item.photoUrl}
                                alt={row.item.name}
                                sku={row.item.kodeStok}
                                className="w-10 h-8 rounded shrink-0"
                              />
                              <div className="min-w-0">
                                <div className="text-sm font-medium text-slate-900 group-hover:text-blue-700 leading-snug">
                                  {row.item.name}
                                </div>
                                <div className="text-[11px] text-slate-500">
                                  {row.item.unit} · {row.item.category}
                                </div>
                              </div>
                            </button>
                          </td>

                          {/* Fisik Awal */}
                          <td className="py-3 px-4 text-right font-mono tabular-nums">
                            {opnameMode ? (
                              <input
                                type="number"
                                min={0}
                                max={SCHEMA_LIMITS.maxQty}
                                aria-label={`Fisik awal ${row.item.kodeStok}`}
                                value={draft?.fisikAwal ?? String(row.fisikAwal)}
                                onChange={(e) =>
                                  updateDraftField(row.item.kodeStok, 'fisikAwal', e.target.value)
                                }
                                className="w-24 px-2.5 py-1.5 text-right text-sm font-mono tabular-nums bg-slate-50 border border-slate-300 rounded-lg text-slate-900 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
                              />
                            ) : (
                              <span className="font-semibold text-slate-900">
                                {row.fisikAwal.toLocaleString('id-ID')}
                              </span>
                            )}
                          </td>

                          {/* Fisik Setelah Pengecekan */}
                          <td className="py-3 px-4 text-right font-mono tabular-nums">
                            {opnameMode ? (
                              <div className="inline-flex items-center justify-end gap-1.5">
                                <input
                                  type="number"
                                  min={0}
                                  max={SCHEMA_LIMITS.maxQty}
                                  aria-label={`Fisik setelah pengecekan ${row.item.kodeStok}`}
                                  value={draft?.fisikSesudah ?? String(row.fisikAwal)}
                                  onChange={(e) =>
                                    updateDraftField(
                                      row.item.kodeStok,
                                      'fisikSesudah',
                                      e.target.value
                                    )
                                  }
                                  className="w-24 px-2.5 py-1.5 text-right text-sm font-mono tabular-nums font-semibold bg-white border border-blue-400 rounded-lg text-blue-900 focus:outline-none focus:ring-2 focus:ring-blue-600/30 focus:border-blue-600"
                                />
                                <button
                                  type="button"
                                  title="Samakan dengan Fisik Awal"
                                  onClick={() =>
                                    updateDraftField(
                                      row.item.kodeStok,
                                      'fisikSesudah',
                                      draft?.fisikAwal ?? String(row.fisikAwal)
                                    )
                                  }
                                  className="p-1.5 text-slate-400 hover:text-emerald-700 hover:bg-emerald-50 rounded-md transition-colors"
                                >
                                  <Check className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            ) : row.fisikSesudah !== null ? (
                              <span className="font-semibold text-blue-700">
                                {row.fisikSesudah.toLocaleString('id-ID')}
                              </span>
                            ) : (
                              <span className="text-xs font-sans text-slate-400">Belum dicek</span>
                            )}
                          </td>

                          {/* Selisih */}
                          <td className="py-3 px-4 text-right font-mono tabular-nums text-xs font-semibold whitespace-nowrap">
                            {selisih === null ? (
                              <span className="text-slate-300">—</span>
                            ) : selisih === 0 ? (
                              <span className="text-slate-500">0</span>
                            ) : selisih > 0 ? (
                              <span className="text-emerald-700">
                                +{selisih.toLocaleString('id-ID')}
                              </span>
                            ) : (
                              <span className="text-red-700">
                                {selisih.toLocaleString('id-ID')}
                              </span>
                            )}
                          </td>

                          {!opnameMode && (
                            <td className="py-3 px-4 text-right whitespace-nowrap">
                              <div className="inline-flex items-center gap-1">
                                <button
                                  type="button"
                                  onClick={() =>
                                    onOpenAdjust(row.item, effectiveLocationId || undefined)
                                  }
                                  className="px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 rounded-md transition-colors cursor-pointer"
                                >
                                  Input
                                </button>
                                <button
                                  type="button"
                                  onClick={() => onOpenTransfer(row.item)}
                                  className="px-2.5 py-1.5 text-xs font-medium text-blue-700 hover:bg-blue-50 rounded-md transition-colors cursor-pointer"
                                >
                                  Transfer
                                </button>
                                {profile.role !== 'branch_staff' && onOpenDeleteItem && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      onOpenDeleteItem(row.item, effectiveLocationId || undefined)
                                    }
                                    title="Hapus barang ini dari lokasi atau Master (wajib password)"
                                    className="p-1.5 text-slate-400 hover:text-red-700 hover:bg-red-50 rounded-md transition-colors cursor-pointer"
                                    aria-label={`Hapus ${row.item.kodeStok}`}
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </button>
                                )}
                              </div>
                            </td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {opnameMode && (
                <div className="px-5 py-3.5 bg-slate-50 border-t border-slate-200 flex flex-wrap items-center justify-between gap-3">
                  <div className="text-xs text-slate-600">
                    Total Fisik Awal:{' '}
                    <strong className="font-mono text-slate-900">
                      {summary.totalAwal.toLocaleString('id-ID')}
                    </strong>{' '}
                    · Setelah Pengecekan:{' '}
                    <strong className="font-mono text-blue-700">
                      {summary.totalSesudah.toLocaleString('id-ID')}
                    </strong>{' '}
                    · Item Selisih:{' '}
                    <strong className="font-mono text-slate-900">{summary.diffItems}</strong>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={cancelOpnameMode}
                      disabled={savingOpname}
                      className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-100"
                    >
                      Batal
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleSaveOpname()}
                      disabled={savingOpname}
                      className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg"
                    >
                      <Save className="w-3.5 h-3.5" />
                      {savingOpname ? 'Menyimpan...' : 'Simpan Hasil Pengecekan'}
                    </button>
                  </div>
                </div>
              )}
            </div>
          ) : (
            /* Photo Catalog Grid View */
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-5">
              {filteredRows.map((row) => (
                <article
                  key={row.item.kodeStok}
                  className="bg-white border border-slate-200 rounded-xl overflow-hidden flex flex-col hover:border-slate-300 transition-colors"
                >
                  <button
                    type="button"
                    onClick={() => onOpenDetail(row.item)}
                    className="text-left group focus:outline-none"
                  >
                    <div className="aspect-[4/3] bg-slate-100 overflow-hidden border-b border-slate-100">
                      <ItemPhoto
                        photoUrl={row.item.photoUrl}
                        alt={row.item.name}
                        sku={row.item.kodeStok}
                        className="w-full h-full group-hover:scale-[1.02] transition-transform duration-200"
                      />
                    </div>
                    <div className="p-4 pb-3">
                      <div className="flex items-baseline justify-between gap-2 text-xs">
                        <span className="font-mono font-semibold text-blue-700">
                          {row.item.kodeStok}
                        </span>
                        <span className="text-slate-500">
                          {row.item.category} · {row.item.unit}
                        </span>
                      </div>
                      <h3 className="mt-1 text-sm font-semibold text-slate-900 group-hover:text-blue-700 line-clamp-2">
                        {row.item.name}
                      </h3>
                      <div className="mt-2.5 flex items-baseline justify-between gap-2">
                        <div>
                          <span className="text-2xl font-mono tabular-nums font-bold text-slate-900">
                            {row.fisikSesudah !== null ? row.fisikSesudah : row.fisikAwal}
                          </span>
                          <span className="ml-1.5 text-xs text-slate-500">{row.item.unit}</span>
                        </div>
                        <span className="text-[11px] font-mono text-slate-500">
                          Awal: {row.fisikAwal}
                          {row.fisikSesudah !== null ? ` → Cek: ${row.fisikSesudah}` : ''}
                        </span>
                      </div>
                    </div>
                  </button>

                  <div className="px-4 py-2.5 border-t border-slate-100 bg-slate-50/60 space-y-1 flex-1">
                    {activeLocations.slice(0, 4).map((loc) => {
                      const l = ledgerByKey.get(`${row.item.kodeStok}__${loc.id}`);
                      const qty = l ? l.fisik : computeSaldoAkhir(l);
                      return (
                        <div
                          key={loc.id}
                          className="flex items-center justify-between text-xs gap-2"
                        >
                          <span className="text-slate-600 truncate">
                            <span className="font-mono text-slate-500">{loc.code}</span> · {loc.name}
                          </span>
                          <span className="font-mono tabular-nums font-semibold text-slate-900 shrink-0">
                            {qty}
                          </span>
                        </div>
                      );
                    })}
                  </div>

                  <div className="px-4 py-3 border-t border-slate-100 flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => onOpenAdjust(row.item, effectiveLocationId || undefined)}
                      className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
                    >
                      <SlidersHorizontal className="w-3.5 h-3.5" />
                      Input / Opname
                    </button>
                    <button
                      type="button"
                      onClick={() => onOpenTransfer(row.item)}
                      className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium text-blue-700 bg-blue-50 hover:bg-blue-100 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
                    >
                      <ArrowLeftRight className="w-3.5 h-3.5" />
                      Transfer
                    </button>
                    {profile.role !== 'branch_staff' && onOpenDeleteItem && (
                      <button
                        type="button"
                        onClick={() =>
                          onOpenDeleteItem(row.item, effectiveLocationId || undefined)
                        }
                        title="Hapus barang ini dari lokasi atau Master (wajib password)"
                        aria-label={`Hapus ${row.item.kodeStok}`}
                        className="p-1.5 text-red-600 bg-white border border-red-200 hover:bg-red-50 rounded-lg transition-colors shrink-0 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </article>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
};
