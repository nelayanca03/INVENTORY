import React, { useMemo, useState } from 'react';
import { AlertTriangle, CloudOff, Download, Search, Trash2, X } from 'lucide-react';
import {
  MUTATION_TYPE_LABELS,
  formatSyncDelay,
  getUserAllowedLocationIds,
  type LocationDoc,
  type MutationType,
  type StockMutation,
  type UserProfile,
} from '../types';
import { mutateOrQueue } from '../lib/apiClient';
import { exportMutationsReport } from '../lib/excelUtils';
import { DateRangePicker, type DateRangeValue } from './DateRangePicker';

interface MutationsViewProps {
  mutations: StockMutation[];
  locations: LocationDoc[];
  profile: UserProfile;
  onCleared: (message: string) => void;
}

interface SummarizedMutationRow {
  mutation: StockMutation;
  groupedCodes: string[];
}

export const MutationsView: React.FC<MutationsViewProps> = ({
  mutations,
  locations,
  profile,
  onCleared,
}) => {
  const [search, setSearch] = useState('');
  const [locationFilter, setLocationFilter] = useState('all');
  const [typeFilter, setTypeFilter] = useState<'all' | MutationType>('all');
  const [sourceFilter, setSourceFilter] = useState<'all' | 'offline' | 'online'>('all');
  const [dateRange, setDateRange] = useState<DateRangeValue>({ start: '', end: '' });

  const [clearModalOpen, setClearModalOpen] = useState(false);
  const [clearScope, setClearScope] = useState<string>('all');
  const [clearing, setClearing] = useState(false);
  const [clearError, setClearError] = useState<string | null>(null);

  const locationById = useMemo(() => new Map(locations.map((l) => [l.id, l])), [locations]);
  const canClear = profile.role !== 'branch_staff';

  // Automatically summarize any legacy row-by-row bulk import mutations into 1 row per (referenceCode + locationId)
  const summarizedRows = useMemo<SummarizedMutationRow[]>(() => {
    const result: SummarizedMutationRow[] = [];
    const importGroupIndex = new Map<string, number>();
    const importGroupData = new Map<
      string,
      {
        codes: Set<string>;
        count: number;
        qtyBefore: number;
        delta: number;
        qtyAfter: number;
        latestCreatedAt: string;
        base: StockMutation;
      }
    >();

    for (const m of mutations) {
      if (m.type === 'import' && m.referenceCode) {
        const key = `${m.referenceCode}__${m.locationId}`;
        const existing = importGroupData.get(key);
        if (!existing) {
          const codes = new Set<string>();
          if (m.kodeStok) codes.add(m.kodeStok);
          importGroupData.set(key, {
            codes,
            count: 1,
            qtyBefore: m.qtyBefore,
            delta: m.delta,
            qtyAfter: m.qtyAfter,
            latestCreatedAt: m.createdAt,
            base: m,
          });
          importGroupIndex.set(key, result.length);
          result.push({ mutation: m, groupedCodes: Array.from(codes) });
        } else {
          if (m.kodeStok) existing.codes.add(m.kodeStok);
          existing.count += 1;
          existing.qtyBefore += m.qtyBefore;
          existing.delta += m.delta;
          existing.qtyAfter += m.qtyAfter;
          if (new Date(m.createdAt).getTime() > new Date(existing.latestCreatedAt).getTime()) {
            existing.latestCreatedAt = m.createdAt;
          }
          const idx = importGroupIndex.get(key)!;
          const uniqueCodes = Array.from(existing.codes);
          const sample =
            uniqueCodes.slice(0, 4).join(', ') +
            (uniqueCodes.length > 4 ? `, +${uniqueCodes.length - 4} lainnya` : '');
          result[idx] = {
            mutation: {
              ...existing.base,
              kodeStok: `BATCH (${uniqueCodes.length} item)`,
              itemName: `Import Massal (${uniqueCodes.length} Kode Stok)`,
              qtyBefore: existing.qtyBefore,
              delta: existing.delta,
              qtyAfter: existing.qtyAfter,
              notes: `Rekap ${uniqueCodes.length} barang: ${sample}`,
              createdAt: existing.latestCreatedAt,
            },
            groupedCodes: uniqueCodes,
          };
        }
      } else {
        result.push({ mutation: m, groupedCodes: [m.kodeStok] });
      }
    }

    return result;
  }, [mutations]);

  const allOfflineCount = useMemo(
    () => summarizedRows.filter(({ mutation: m }) => Boolean(m.syncedFromOffline)).length,
    [summarizedRows]
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const fromTime = dateRange.start ? new Date(`${dateRange.start}T00:00:00`).getTime() : null;
    const toTime = dateRange.end ? new Date(`${dateRange.end}T23:59:59.999`).getTime() : null;

    return summarizedRows
      .filter(({ mutation: m, groupedCodes }) => {
        if (locationFilter !== 'all' && m.locationId !== locationFilter) return false;
        if (typeFilter !== 'all' && m.type !== typeFilter) return false;
        if (sourceFilter === 'offline' && !m.syncedFromOffline) return false;
        if (sourceFilter === 'online' && m.syncedFromOffline) return false;
        if (fromTime || toTime) {
          const ts = new Date(m.createdAt).getTime();
          if (fromTime && ts < fromTime) return false;
          if (toTime && ts > toTime) return false;
        }
        if (q) {
          return (
            m.itemName.toLowerCase().includes(q) ||
            m.kodeStok.toLowerCase().includes(q) ||
            m.referenceCode.toLowerCase().includes(q) ||
            m.actorName.toLowerCase().includes(q) ||
            m.notes.toLowerCase().includes(q) ||
            groupedCodes.some((c) => c.toLowerCase().includes(q))
          );
        }
        return true;
      })
      .map((entry) => entry.mutation);
  }, [summarizedRows, locationFilter, typeFilter, sourceFilter, dateRange, search]);

  const summary = useMemo(() => {
    let totalIn = 0;
    let totalOut = 0;
    for (const m of filtered) {
      if (m.delta > 0) totalIn += m.delta;
      if (m.delta < 0) totalOut += Math.abs(m.delta);
    }
    return { totalIn, totalOut, net: totalIn - totalOut };
  }, [filtered]);

  const openClearModal = () => {
    setClearError(null);
    if (profile.role === 'central_admin') {
      setClearScope(locationFilter !== 'all' ? locationFilter : 'all');
    } else {
      setClearScope(getUserAllowedLocationIds(profile)[0] || '');
    }
    setClearModalOpen(true);
  };

  const countToClear = useMemo(() => {
    if (clearScope === 'all') return mutations.length;
    return mutations.filter((m) => m.locationId === clearScope).length;
  }, [mutations, clearScope]);

  const handleConfirmClear = async () => {
    setClearing(true);
    setClearError(null);
    try {
      const locLabel =
        clearScope === 'all'
          ? 'semua lokasi'
          : locationById.get(clearScope)?.name || clearScope;

      const { data, queuedOffline } = await mutateOrQueue<{
        deletedCount: number;
        remainingCount: number;
      }>({
        method: 'POST',
        endpoint: '/api/mutations/clear',
        body: { locationId: clearScope || 'all' },
        label: `Hapus riwayat mutasi (${locLabel})`,
      });

      setClearModalOpen(false);
      onCleared(
        queuedOffline
          ? `Permintaan hapus mutasi (${locLabel}) disimpan lokal & akan tersinkron saat online.`
          : `Berhasil menghapus ${data?.deletedCount ?? countToClear} catatan mutasi (${locLabel}).`
      );
    } catch (err) {
      setClearError(err instanceof Error ? err.message : 'Gagal menghapus riwayat mutasi.');
    } finally {
      setClearing(false);
    }
  };

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 bg-white border border-slate-200 rounded-xl divide-y sm:divide-y-0 sm:divide-x divide-slate-200 overflow-hidden">
        <div className="p-4">
          <div className="text-xs font-medium text-slate-500">Total Mutasi Masuk</div>
          <div className="mt-1 text-2xl font-mono tabular-nums font-bold text-emerald-700">
            +{summary.totalIn.toLocaleString('id-ID')}
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500">
            Dari {filtered.length} catatan (impor massal direkap 1 baris)
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs font-medium text-slate-500">Total Mutasi Keluar</div>
          <div className="mt-1 text-2xl font-mono tabular-nums font-bold text-red-700">
            -{summary.totalOut.toLocaleString('id-ID')}
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500">Retur, costing, &amp; transfer keluar</div>
        </div>
        <div className="p-4">
          <div className="text-xs font-medium text-slate-500">Perubahan Bersih (Netto)</div>
          <div className="mt-1 text-2xl font-mono tabular-nums font-bold text-slate-900">
            {summary.net >= 0
              ? `+${summary.net.toLocaleString('id-ID')}`
              : summary.net.toLocaleString('id-ID')}
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500">Sesuai filter aktif</div>
        </div>
        <button
          type="button"
          onClick={() => setSourceFilter((prev) => (prev === 'offline' ? 'all' : 'offline'))}
          className={`p-4 text-left transition-colors cursor-pointer ${
            sourceFilter === 'offline'
              ? 'bg-amber-50/80 hover:bg-amber-50'
              : 'hover:bg-slate-50/80'
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-slate-500">Input Offline / Telat</span>
            <CloudOff
              className={`w-3.5 h-3.5 ${
                allOfflineCount > 0 || sourceFilter === 'offline'
                  ? 'text-amber-600'
                  : 'text-slate-400'
              }`}
            />
          </div>
          <div
            className={`mt-1 text-2xl font-mono tabular-nums font-bold ${
              allOfflineCount > 0 ? 'text-amber-700' : 'text-slate-900'
            }`}
          >
            {allOfflineCount.toLocaleString('id-ID')}
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500">
            {sourceFilter === 'offline'
              ? 'Filter aktif · klik untuk lihat semua'
              : 'Klik untuk filter log input telat'}
          </div>
        </button>
      </div>

      <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="relative flex-1 max-w-lg">
            <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Cari Kode Stok, item, referensi, atau petugas..."
              className="w-full pl-10 pr-4 py-2 text-sm bg-slate-50 border border-slate-200 rounded-lg focus:bg-white focus:outline-none focus:border-blue-600"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => exportMutationsReport(filtered, locationById, 'xlsx')}
              disabled={filtered.length === 0}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-lg disabled:opacity-50 whitespace-nowrap cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              Excel
            </button>
            <button
              type="button"
              onClick={() => exportMutationsReport(filtered, locationById, 'csv')}
              disabled={filtered.length === 0}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg disabled:opacity-50 whitespace-nowrap cursor-pointer"
            >
              CSV
            </button>
            {canClear && mutations.length > 0 && (
              <button
                type="button"
                onClick={openClearModal}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-red-700 bg-white border border-red-200 hover:bg-red-50 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Hapus Semua
              </button>
            )}
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5 pt-2.5 border-t border-slate-100">
          <select
            value={locationFilter}
            onChange={(e) => setLocationFilter(e.target.value)}
            aria-label="Filter lokasi"
            className="w-full px-3 py-2 text-xs font-medium bg-white border border-slate-200 rounded-lg text-slate-700"
          >
            <option value="all">Semua Lokasi</option>
            {locations.map((loc) => (
              <option key={loc.id} value={loc.id}>
                {loc.code} — {loc.name}
              </option>
            ))}
          </select>

          <select
            value={typeFilter}
            onChange={(e) => setTypeFilter(e.target.value as 'all' | MutationType)}
            aria-label="Filter jenis mutasi"
            className="w-full px-3 py-2 text-xs font-medium bg-white border border-slate-200 rounded-lg text-slate-700"
          >
            <option value="all">Semua Jenis Mutasi</option>
            {(Object.keys(MUTATION_TYPE_LABELS) as MutationType[]).map((t) => (
              <option key={t} value={t}>
                {MUTATION_TYPE_LABELS[t]}
              </option>
            ))}
          </select>

          <select
            value={sourceFilter}
            onChange={(e) => setSourceFilter(e.target.value as 'all' | 'offline' | 'online')}
            aria-label="Filter sumber input"
            className={`w-full px-3 py-2 text-xs font-medium border rounded-lg ${
              sourceFilter === 'offline'
                ? 'bg-amber-50 border-amber-300 text-amber-900'
                : 'bg-white border-slate-200 text-slate-700'
            }`}
          >
            <option value="all">Semua Sumber</option>
            <option value="offline">Input Offline / Telat ({allOfflineCount})</option>
            <option value="online">Input Online Langsung</option>
          </select>

          <DateRangePicker
            value={dateRange}
            onChange={setDateRange}
            allowClear
            placeholder="Semua Tanggal"
            align="right"
            className="w-full"
          />
        </div>
      </div>

      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        {filtered.length === 0 ? (
          <div className="p-10 text-center text-sm text-slate-600">
            Belum ada catatan mutasi stok yang sesuai filter.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/80 text-xs font-semibold text-slate-600">
                  <th className="py-3 px-4">Waktu</th>
                  <th className="py-3 px-4">KODE STOK</th>
                  <th className="py-3 px-4">Nama Item</th>
                  <th className="py-3 px-4">Lokasi</th>
                  <th className="py-3 px-4">Jenis Mutasi</th>
                  <th className="py-3 px-4 text-right">Awal</th>
                  <th className="py-3 px-4 text-right">Selisih</th>
                  <th className="py-3 px-4 text-right">Akhir</th>
                  <th className="py-3 px-4">Referensi &amp; Petugas</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {filtered.map((m) => {
                  const loc = locationById.get(m.locationId);
                  return (
                    <tr
                      key={m.id}
                      className={
                        m.syncedFromOffline
                          ? 'bg-amber-50/40 hover:bg-amber-50/70 transition-colors'
                          : 'hover:bg-slate-50/70 transition-colors'
                      }
                    >
                      <td className="py-2.5 px-4 text-xs font-mono tabular-nums text-slate-600 whitespace-nowrap">
                        {m.syncedFromOffline ? (
                          <div className="space-y-0.5">
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-sans font-semibold bg-amber-100 text-amber-800 border border-amber-200">
                              <CloudOff className="w-2.5 h-2.5 shrink-0" />
                              {m.pendingSync
                                ? 'Menunggu Sinkron'
                                : `Offline · ${formatSyncDelay(m.syncDelaySeconds)}`}
                            </span>
                            {m.offlineRecordedAt && (
                              <div className="text-[11px] text-amber-900">
                                Input:{' '}
                                {new Date(m.offlineRecordedAt).toLocaleString('id-ID', {
                                  dateStyle: 'short',
                                  timeStyle: 'short',
                                })}
                              </div>
                            )}
                            {!m.pendingSync && (
                              <div className="text-[10px] text-slate-500">
                                Online:{' '}
                                {new Date(m.createdAt).toLocaleString('id-ID', {
                                  dateStyle: 'short',
                                  timeStyle: 'short',
                                })}
                              </div>
                            )}
                          </div>
                        ) : (
                          new Date(m.createdAt).toLocaleString('id-ID', {
                            dateStyle: 'short',
                            timeStyle: 'short',
                          })
                        )}
                      </td>
                      <td className="py-2.5 px-4 font-mono text-xs font-semibold text-blue-700 whitespace-nowrap">
                        {m.kodeStok}
                      </td>
                      <td className="py-2.5 px-4 font-medium text-slate-900">{m.itemName}</td>
                      <td className="py-2.5 px-4 text-xs text-slate-700 whitespace-nowrap">
                        <span className="font-mono font-medium">{loc?.code || m.locationId}</span>
                      </td>
                      <td className="py-2.5 px-4 text-xs font-medium text-slate-700 whitespace-nowrap">
                        {MUTATION_TYPE_LABELS[m.type]}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-500">
                        {m.qtyBefore.toLocaleString('id-ID')}
                      </td>
                      <td
                        className={`py-2.5 px-4 text-right font-mono tabular-nums font-semibold ${
                          m.delta > 0
                            ? 'text-emerald-700'
                            : m.delta < 0
                              ? 'text-red-700'
                              : 'text-slate-500'
                        }`}
                      >
                        {m.delta > 0
                          ? `+${m.delta.toLocaleString('id-ID')}`
                          : m.delta.toLocaleString('id-ID')}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums font-semibold text-slate-900">
                        {m.qtyAfter.toLocaleString('id-ID')}
                      </td>
                      <td className="py-2.5 px-4 text-xs text-slate-600">
                        <div className="font-mono text-slate-800">{m.referenceCode || '—'}</div>
                        <div className="text-[11px] text-slate-500 truncate max-w-[260px]" title={m.notes}>
                          {m.actorName}
                          {m.notes ? ` · ${m.notes}` : ''}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Confirmation Modal for Clearing Mutation History */}
      {clearModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/45 flex items-center justify-center p-4"
          onClick={() => !clearing && setClearModalOpen(false)}
        >
          <div
            className="bg-white border border-slate-200 rounded-xl max-w-md w-full shadow-xl overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-red-600" />
                <h3 className="text-sm font-semibold text-slate-900">Hapus Riwayat Mutasi</h3>
              </div>
              <button
                type="button"
                onClick={() => !clearing && setClearModalOpen(false)}
                className="p-1 text-slate-400 hover:text-slate-700 rounded-md"
                aria-label="Tutup"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4">
              {profile.role === 'central_admin' ? (
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1.5">
                    Pilih Cakupan Mutasi yang Dihapus
                  </label>
                  <select
                    value={clearScope}
                    onChange={(e) => setClearScope(e.target.value)}
                    className="w-full px-3 py-2 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 focus:outline-none focus:border-blue-600"
                  >
                    <option value="all">
                      Semua Lokasi ({mutations.length} catatan mutasi)
                    </option>
                    {locations.map((loc) => {
                      const locCount = mutations.filter((m) => m.locationId === loc.id).length;
                      return (
                        <option key={loc.id} value={loc.id}>
                          {loc.code} — {loc.name} ({locCount} catatan)
                        </option>
                      );
                    })}
                  </select>
                </div>
              ) : (
                <div className="text-xs text-slate-600">
                  Cakupan:{' '}
                  <span className="font-semibold text-slate-900">
                    {locationById.get(clearScope)?.name || clearScope}
                  </span>
                </div>
              )}

              <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-3 text-xs text-red-800 space-y-1">
                <p className="font-semibold">
                  {countToClear} catatan riwayat mutasi akan dihapus permanen.
                </p>
                <p className="text-red-700">
                  Jumlah stok barang di setiap lokasi dan Master Barang tetap aman dan tidak berubah.
                </p>
              </div>

              {clearError && (
                <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs font-medium text-red-700">
                  {clearError}
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={clearing}
                  onClick={() => setClearModalOpen(false)}
                  className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg"
                >
                  Batal
                </button>
                <button
                  type="button"
                  disabled={clearing || countToClear === 0}
                  onClick={() => void handleConfirmClear()}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-red-600 hover:bg-red-700 rounded-lg disabled:opacity-50"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  {clearing ? 'Menghapus...' : 'Hapus Permanen'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

