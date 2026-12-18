import React, { useMemo, useState } from 'react';
import { ArrowLeftRight, ArrowRight, CloudOff, Download, Search, ShieldAlert } from 'lucide-react';
import { formatSyncDelay, type LocationDoc, type StockTransfer, type UserProfile } from '../types';
import { exportTransfersReport } from '../lib/excelUtils';
import { DateRangePicker, type DateRangeValue } from './DateRangePicker';

interface TransfersViewProps {
  transfers: StockTransfer[];
  locations: LocationDoc[];
  profile: UserProfile;
  allowInsufficientStockTransfer: boolean;
  onToggleInsufficientStock: (next: boolean) => Promise<void>;
  onOpenNewTransfer: () => void;
}

export const TransfersView: React.FC<TransfersViewProps> = ({
  transfers,
  locations,
  profile,
  allowInsufficientStockTransfer,
  onToggleInsufficientStock,
  onOpenNewTransfer,
}) => {
  const [search, setSearch] = useState('');
  const [locationFilter, setLocationFilter] = useState('all');
  const [sourceFilter, setSourceFilter] = useState<'all' | 'offline' | 'online'>('all');
  const [dateRange, setDateRange] = useState<DateRangeValue>({ start: '', end: '' });
  const [togglingPolicy, setTogglingPolicy] = useState(false);

  const locationById = useMemo(() => new Map(locations.map((l) => [l.id, l])), [locations]);

  const offlineCount = useMemo(
    () => transfers.filter((t) => Boolean(t.syncedFromOffline)).length,
    [transfers]
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const fromTime = dateRange.start ? new Date(`${dateRange.start}T00:00:00`).getTime() : null;
    const toTime = dateRange.end ? new Date(`${dateRange.end}T23:59:59.999`).getTime() : null;

    return transfers.filter((t) => {
      if (
        locationFilter !== 'all' &&
        t.fromLocationId !== locationFilter &&
        t.toLocationId !== locationFilter
      ) {
        return false;
      }
      if (sourceFilter === 'offline' && !t.syncedFromOffline) return false;
      if (sourceFilter === 'online' && t.syncedFromOffline) return false;
      if (fromTime || toTime) {
        const ts = new Date(t.createdAt).getTime();
        if (fromTime && ts < fromTime) return false;
        if (toTime && ts > toTime) return false;
      }
      if (q) {
        const fromName = locationById.get(t.fromLocationId)?.name.toLowerCase() || '';
        const toName = locationById.get(t.toLocationId)?.name.toLowerCase() || '';
        return (
          t.transferCode.toLowerCase().includes(q) ||
          t.kodeStok.toLowerCase().includes(q) ||
          t.itemName.toLowerCase().includes(q) ||
          fromName.includes(q) ||
          toName.includes(q)
        );
      }
      return true;
    });
  }, [transfers, locationFilter, sourceFilter, dateRange, search, locationById]);

  const totalMovedQty = useMemo(
    () => filtered.reduce((sum, t) => sum + t.qty, 0),
    [filtered]
  );

  const handleTogglePolicy = async () => {
    setTogglingPolicy(true);
    try {
      await onToggleInsufficientStock(!allowInsufficientStockTransfer);
    } finally {
      setTogglingPolicy(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* Admin Transfer Policy Switch (or Active Notice for Branch Users) */}
      {profile.role === 'central_admin' ? (
        <div className="bg-white border border-slate-200 rounded-xl px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <ShieldAlert
              className={`w-4 h-4 shrink-0 mt-0.5 ${
                allowInsufficientStockTransfer ? 'text-amber-600' : 'text-slate-400'
              }`}
            />
            <div>
              <div className="text-xs font-semibold text-slate-900">
                Mode Transfer Saat Stok Tidak Cukup:{' '}
                <span
                  className={
                    allowInsufficientStockTransfer ? 'text-amber-700' : 'text-slate-500'
                  }
                >
                  {allowInsufficientStockTransfer ? 'Aktif' : 'Nonaktif (Wajib Stok Cukup)'}
                </span>
              </div>
              <p className="text-[11px] text-slate-500 mt-0.5">
                Jika dihidupkan, transfer barang tetap bisa diinput walaupun stok lokasi asal tidak
                mencukupi.
              </p>
            </div>
          </div>

          <button
            type="button"
            role="switch"
            aria-checked={allowInsufficientStockTransfer}
            disabled={togglingPolicy}
            onClick={() => void handleTogglePolicy()}
            className={`inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors self-start sm:self-auto whitespace-nowrap disabled:opacity-50 ${
              allowInsufficientStockTransfer
                ? 'bg-amber-50 border-amber-300 text-amber-900 hover:bg-amber-100'
                : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
            }`}
          >
            <span
              className={`relative inline-flex h-4 w-7 items-center rounded-full transition-colors ${
                allowInsufficientStockTransfer ? 'bg-amber-600' : 'bg-slate-300'
              }`}
            >
              <span
                className={`inline-block h-3 w-3 transform rounded-full bg-white transition-transform ${
                  allowInsufficientStockTransfer ? 'translate-x-3.5' : 'translate-x-0.5'
                }`}
              />
            </span>
            {togglingPolicy
              ? 'Menyimpan...'
              : allowInsufficientStockTransfer
                ? 'Matikan Mode'
                : 'Hidupkan Mode'}
          </button>
        </div>
      ) : allowInsufficientStockTransfer ? (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5 flex items-center gap-2.5 text-xs text-amber-900">
          <ShieldAlert className="w-4 h-4 text-amber-600 shrink-0" />
          <span>
            <strong>Info Admin:</strong> Fitur transfer barang saat stok tidak cukup sedang
            diaktifkan oleh Admin Pusat.
          </span>
        </div>
      ) : null}

      {/* Toolbar */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
        <div className="flex flex-col lg:flex-row gap-3 lg:items-center justify-between">
          <div className="relative flex-1 max-w-lg">
            <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Cari kode transfer, Kode Stok, barang, atau lokasi..."
              className="w-full pl-10 pr-4 py-2 text-sm bg-slate-50 border border-slate-200 rounded-lg focus:bg-white focus:outline-none focus:border-blue-600"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <span className="text-xs font-mono tabular-nums text-slate-500 mr-1">
              {filtered.length} transfer · {totalMovedQty.toLocaleString('id-ID')} unit
            </span>
            <button
              type="button"
              onClick={() => exportTransfersReport(filtered, locationById, 'xlsx')}
              disabled={filtered.length === 0}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              Export Excel
            </button>
            <button
              type="button"
              onClick={onOpenNewTransfer}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 whitespace-nowrap cursor-pointer"
            >
              <ArrowLeftRight className="w-3.5 h-3.5" />
              Transfer Antar Lokasi
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5 pt-2.5 border-t border-slate-100">
          <select
            value={locationFilter}
            onChange={(e) => setLocationFilter(e.target.value)}
            aria-label="Filter lokasi transfer"
            className="w-full px-3 py-2 text-xs font-medium bg-white border border-slate-200 rounded-lg text-slate-700"
          >
            <option value="all">Semua Lokasi</option>
            {locations.map((loc) => (
              <option key={loc.id} value={loc.id}>
                {loc.code} — {loc.name}
              </option>
            ))}
          </select>

          {(profile.role === 'central_admin' || offlineCount > 0) && (
            <select
              value={sourceFilter}
              onChange={(e) => setSourceFilter(e.target.value as 'all' | 'offline' | 'online')}
              aria-label="Filter sumber input transfer"
              className={`w-full px-3 py-2 text-xs font-medium border rounded-lg ${
                sourceFilter === 'offline'
                  ? 'bg-amber-50 border-amber-300 text-amber-900'
                  : 'bg-white border-slate-200 text-slate-700'
              }`}
            >
              <option value="all">Semua Sumber</option>
              <option value="offline">Input Offline / Telat ({offlineCount})</option>
              <option value="online">Input Online</option>
            </select>
          )}

          <DateRangePicker
            value={dateRange}
            onChange={setDateRange}
            allowClear
            placeholder="Semua Tanggal"
            className="w-full"
          />
        </div>
      </div>

      {/* Transfers History Table (Direct — No Status Workflow) */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        {filtered.length === 0 ? (
          <div className="p-10 text-center">
            <p className="text-sm font-medium text-slate-900">
              Belum ada riwayat perpindahan barang antar lokasi.
            </p>
            <p className="mt-1 text-xs text-slate-500">
              Setiap transfer langsung tercatat terkirim ke lokasi tujuan dan masuk laporan mutasi.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/80 text-xs font-semibold text-slate-600">
                  <th className="py-3 px-4">Kode &amp; Waktu</th>
                  <th className="py-3 px-4">KODE STOK</th>
                  <th className="py-3 px-4">Nama Item</th>
                  <th className="py-3 px-4">Perpindahan Lokasi</th>
                  <th className="py-3 px-4 text-right">Qty</th>
                  <th className="py-3 px-4">Petugas &amp; Catatan</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {filtered.map((t) => {
                  const fromLoc = locationById.get(t.fromLocationId);
                  const toLoc = locationById.get(t.toLocationId);

                  return (
                    <tr
                      key={t.id}
                      className={
                        t.syncedFromOffline
                          ? 'bg-amber-50/40 hover:bg-amber-50/70 transition-colors'
                          : 'hover:bg-slate-50/70 transition-colors'
                      }
                    >
                      <td className="py-3 px-4 whitespace-nowrap">
                        <div className="font-mono text-xs font-semibold text-slate-900">
                          {t.transferCode}
                        </div>
                        {t.syncedFromOffline ? (
                          <div className="mt-1 space-y-0.5">
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-100 text-amber-800 border border-amber-200">
                              <CloudOff className="w-2.5 h-2.5 shrink-0" />
                              {t.pendingSync
                                ? 'Menunggu Sinkron'
                                : `Offline · ${formatSyncDelay(t.syncDelaySeconds)}`}
                            </span>
                            {t.offlineRecordedAt && (
                              <div className="text-[11px] font-mono text-amber-900">
                                Input:{' '}
                                {new Date(t.offlineRecordedAt).toLocaleString('id-ID', {
                                  dateStyle: 'short',
                                  timeStyle: 'short',
                                })}
                              </div>
                            )}
                            {!t.pendingSync && (
                              <div className="text-[10px] font-mono text-slate-500">
                                Online:{' '}
                                {new Date(t.createdAt).toLocaleString('id-ID', {
                                  dateStyle: 'short',
                                  timeStyle: 'short',
                                })}
                              </div>
                            )}
                          </div>
                        ) : (
                          <div className="text-[11px] text-slate-500 mt-0.5">
                            {new Date(t.createdAt).toLocaleString('id-ID', {
                              dateStyle: 'medium',
                              timeStyle: 'short',
                            })}
                          </div>
                        )}
                      </td>
                      <td className="py-3 px-4 font-mono text-xs font-semibold text-blue-700 whitespace-nowrap">
                        {t.kodeStok}
                      </td>
                      <td className="py-3 px-4 font-medium text-slate-900">{t.itemName}</td>
                      <td className="py-3 px-4 whitespace-nowrap">
                        <div className="inline-flex items-center gap-2 text-xs">
                          <span className="font-mono font-medium text-slate-800">
                            {fromLoc ? fromLoc.code : t.fromLocationId}
                          </span>
                          <ArrowRight className="w-3.5 h-3.5 text-slate-400" />
                          <span className="font-mono font-semibold text-emerald-700">
                            {toLoc ? toLoc.code : t.toLocationId}
                          </span>
                        </div>
                        <div className="text-[11px] text-slate-500 mt-0.5">
                          {fromLoc?.name || t.fromLocationId} → {toLoc?.name || t.toLocationId}
                        </div>
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums font-semibold text-slate-900">
                        {t.qty.toLocaleString('id-ID')}
                      </td>
                      <td className="py-3 px-4 text-xs text-slate-600">
                        <div className="font-medium text-slate-800">{t.createdByName}</div>
                        {t.notes && (
                          <div className="text-[11px] text-slate-500 max-w-xs truncate">
                            {t.notes}
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
