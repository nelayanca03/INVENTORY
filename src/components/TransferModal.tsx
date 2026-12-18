import React, { useMemo, useRef, useState } from 'react';
import { AlertTriangle, ArrowRight, Search, ShieldAlert, X } from 'lucide-react';
import {
  SCHEMA_LIMITS,
  canUserAccessLocation,
  type InventoryItem,
  type LocationDoc,
  type StockLedger,
  type UserProfile,
} from '../types';
import { mutateOrQueue } from '../lib/apiClient';
import { ItemPhoto } from './ItemPhoto';

interface TransferModalProps {
  items: InventoryItem[];
  locations: LocationDoc[];
  defaultKodeStok?: string;
  ledgerByKey: Map<string, StockLedger>;
  profile: UserProfile;
  allowInsufficientStockTransfer: boolean;
  onToggleInsufficientStock?: (next: boolean) => Promise<void>;
  onClose: () => void;
  onSaved: (message: string) => void;
}

export const TransferModal: React.FC<TransferModalProps> = ({
  items,
  locations,
  defaultKodeStok,
  ledgerByKey,
  profile,
  allowInsufficientStockTransfer,
  onToggleInsufficientStock,
  onClose,
  onSaved,
}) => {
  const activeLocations = useMemo(() => locations.filter((l) => l.active), [locations]);
  const allowedOriginLocations = useMemo(
    () => activeLocations.filter((loc) => canUserAccessLocation(profile, loc.id)),
    [activeLocations, profile]
  );

  const [kodeStok, setKodeStok] = useState(defaultKodeStok || '');
  const [searchQuery, setSearchQuery] = useState('');
  const searchInputRef = useRef<HTMLInputElement>(null);
  const submitLockRef = useRef(false);

  const [fromLocationId, setFromLocationId] = useState(allowedOriginLocations[0]?.id || '');
  const [toLocationId, setToLocationId] = useState(() => {
    const origin = allowedOriginLocations[0]?.id || '';
    return activeLocations.find((l) => l.id !== origin)?.id || '';
  });
  const [qty, setQty] = useState('');
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [togglingPolicy, setTogglingPolicy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedItem = useMemo(
    () => (kodeStok ? items.find((i) => i.kodeStok === kodeStok) || null : null),
    [items, kodeStok]
  );

  const getStockAt = (code: string, locId: string): number => {
    if (!code || !locId) return 0;
    const ledger = ledgerByKey.get(`${code}__${locId}`);
    return ledger ? ledger.fisik : 0;
  };

  const fromQty = selectedItem ? getStockAt(selectedItem.kodeStok, fromLocationId) : 0;
  const toQty = selectedItem ? getStockAt(selectedItem.kodeStok, toLocationId) : 0;

  const destinationOptions = activeLocations.filter((l) => l.id !== fromLocationId);

  // Search-only matching: never dumps a full list until user types a search term
  const searchMatches = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return { results: [] as InventoryItem[], totalMatches: 0 };
    const matched = items.filter(
      (it) =>
        it.kodeStok.toLowerCase().includes(q) ||
        it.name.toLowerCase().includes(q) ||
        it.category.toLowerCase().includes(q)
    );
    return {
      results: matched.slice(0, 12),
      totalMatches: matched.length,
    };
  }, [items, searchQuery]);

  const parsedQty = /^\d+$/.test(qty.trim()) ? Number.parseInt(qty.trim(), 10) : 0;
  const isQtyExceedingStock = Boolean(selectedItem && parsedQty > 0 && parsedQty > fromQty);
  const isOriginEmpty = Boolean(selectedItem && fromQty <= 0);
  const blockedByStock =
    !allowInsufficientStockTransfer && Boolean(selectedItem && (fromQty <= 0 || parsedQty > fromQty));

  const handleOriginChange = (newOriginId: string) => {
    setFromLocationId(newOriginId);
    setError(null);
    if (newOriginId === toLocationId) {
      const nextDest = activeLocations.find((l) => l.id !== newOriginId);
      setToLocationId(nextDest?.id || '');
    }
  };

  const handleSelectItem = (item: InventoryItem) => {
    setKodeStok(item.kodeStok);
    setSearchQuery('');
    setError(null);
  };

  const handleClearSelectedItem = () => {
    setKodeStok('');
    setQty('');
    setError(null);
    setTimeout(() => searchInputRef.current?.focus(), 0);
  };

  const handleQuickTogglePolicy = async () => {
    if (!onToggleInsufficientStock || profile.role !== 'central_admin') return;
    setTogglingPolicy(true);
    setError(null);
    try {
      await onToggleInsufficientStock(!allowInsufficientStockTransfer);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal mengubah pengaturan transfer.');
    } finally {
      setTogglingPolicy(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitLockRef.current) return;
    setError(null);
    if (!selectedItem) {
      setError('Cari dan pilih barang (Kode Stok) yang akan ditransfer terlebih dahulu.');
      return;
    }
    if (!fromLocationId || !toLocationId || fromLocationId === toLocationId) {
      setError('Pilih lokasi asal dan lokasi tujuan yang berbeda.');
      return;
    }
    if (!Number.isInteger(parsedQty) || parsedQty <= 0 || parsedQty > SCHEMA_LIMITS.maxQty) {
      setError('Jumlah transfer harus berupa bilangan bulat lebih dari 0.');
      return;
    }
    if (toQty + parsedQty > SCHEMA_LIMITS.maxQty) {
      setError('Stok di lokasi tujuan akan melebihi batas maksimum sistem.');
      return;
    }
    if (!allowInsufficientStockTransfer && parsedQty > fromQty) {
      setError(
        `Stok di lokasi asal tidak mencukupi (tersedia ${fromQty.toLocaleString('id-ID')} ${selectedItem.unit}, diminta ${parsedQty.toLocaleString('id-ID')} ${selectedItem.unit}).`
      );
      return;
    }

    submitLockRef.current = true;
    setSubmitting(true);
    try {
      const res = await mutateOrQueue<{ transfer?: { transferCode: string } }>({
        method: 'POST',
        endpoint: '/api/transfers',
        body: {
          kodeStok: selectedItem.kodeStok,
          fromLocationId,
          toLocationId,
          qty: parsedQty,
          notes: notes.trim(),
        },
        label: `Transfer ${selectedItem.kodeStok} (${parsedQty})`,
      });

      const fromCode = locations.find((l) => l.id === fromLocationId)?.code || fromLocationId;
      const toCode = locations.find((l) => l.id === toLocationId)?.code || toLocationId;
      onSaved(
        res.queuedOffline
          ? `Transfer ${selectedItem.kodeStok} (${fromCode} → ${toCode}) masuk antrean offline.`
          : `${parsedQty.toLocaleString('id-ID')} ${selectedItem.unit} [${selectedItem.kodeStok}] langsung terkirim dari ${fromCode} ke ${toCode}.`
      );
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memproses transfer stok.');
    } finally {
      submitLockRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-3 sm:p-4"
      onClick={() => {
        if (!submitting) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Transfer Barang Antar Lokasi"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-lg bg-white border border-slate-200 rounded-xl overflow-hidden shadow-xl max-h-[90vh] flex flex-col"
      >
        <div className="flex items-center justify-between gap-3 px-5 sm:px-6 py-4 border-b border-slate-200 shrink-0">
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-slate-900">Transfer Barang Antar Lokasi</h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Cari barang berdasarkan Kode Stok atau Nama Item, lalu kirim langsung ke lokasi tujuan.
            </p>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="p-2 text-slate-400 hover:text-slate-700 rounded-lg hover:bg-slate-100 shrink-0 cursor-pointer disabled:opacity-50"
            aria-label="Tutup"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="flex flex-col flex-1 min-h-0">
          <div className="p-5 sm:p-6 space-y-5 overflow-y-auto flex-1">
          {error && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-xs font-medium text-red-800">
              {error}
            </div>
          )}

          {activeLocations.length < 2 ? (
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900">
              Minimal diperlukan 2 lokasi aktif untuk melakukan transfer antar lokasi.
            </div>
          ) : allowedOriginLocations.length === 0 ? (
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900">
              Akun Anda belum memiliki akses lokasi asal (0 lokasi) untuk melakukan transfer.
              Hubungi Admin Pusat untuk menambahkan akses lokasi.
            </div>
          ) : (
            <>
              {/* Step 1: Origin & Destination Locations */}
              <div className="grid grid-cols-1 sm:grid-cols-[1fr_auto_1fr] gap-2.5 items-end">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1.5">
                    Lokasi Asal
                  </label>
                  <select
                    value={fromLocationId}
                    onChange={(e) => handleOriginChange(e.target.value)}
                    disabled={allowedOriginLocations.length <= 1}
                    className="w-full px-3 py-2 text-sm bg-white border border-slate-200 rounded-lg disabled:bg-slate-50"
                  >
                    {allowedOriginLocations.map((loc) => (
                      <option key={loc.id} value={loc.id}>
                        {loc.code} — {loc.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="hidden sm:flex items-center justify-center pb-2.5 text-slate-400">
                  <ArrowRight className="w-4 h-4" />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1.5">
                    Lokasi Tujuan
                  </label>
                  <select
                    value={toLocationId}
                    onChange={(e) => setToLocationId(e.target.value)}
                    className="w-full px-3 py-2 text-sm bg-white border border-slate-200 rounded-lg"
                  >
                    {destinationOptions.map((loc) => (
                      <option key={loc.id} value={loc.id}>
                        {loc.code} — {loc.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Step 2: Search-Only Item Picker (No Dropdown List) */}
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label className="block text-xs font-medium text-slate-700">
                    Cari Barang (Kode Stok / Nama Item)
                  </label>
                  {selectedItem && (
                    <button
                      type="button"
                      onClick={handleClearSelectedItem}
                      className="text-xs font-medium text-blue-600 hover:text-blue-700"
                    >
                      Ganti Barang
                    </button>
                  )}
                </div>

                {!selectedItem ? (
                  <div className="space-y-2">
                    <div className="relative">
                      <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input
                        ref={searchInputRef}
                        type="search"
                        autoFocus
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        placeholder="Ketik Kode Stok atau Nama Barang..."
                        className="w-full pl-10 pr-4 py-2.5 text-sm bg-slate-50 border border-slate-200 rounded-lg focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
                      />
                    </div>

                    {searchQuery.trim() === '' ? (
                      <p className="text-[11px] text-slate-500">
                        Ketik Kode Stok (mis. <span className="font-mono">STO1901</span>) atau nama
                        barang untuk menampilkan hasil pencarian.
                      </p>
                    ) : searchMatches.results.length === 0 ? (
                      <div className="rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 text-xs text-slate-600 text-center">
                        Tidak ditemukan barang untuk kata kunci &ldquo;{searchQuery.trim()}&rdquo;.
                      </div>
                    ) : (
                      <div className="border border-slate-200 rounded-lg overflow-hidden divide-y divide-slate-100 max-h-56 overflow-y-auto bg-white">
                        {searchMatches.results.map((it) => {
                          const avail = getStockAt(it.kodeStok, fromLocationId);
                          const hasStock = avail > 0;
                          return (
                            <button
                              key={it.kodeStok}
                              type="button"
                              onClick={() => handleSelectItem(it)}
                              className="w-full px-3 py-2.5 flex items-center gap-3 text-left hover:bg-blue-50/60 transition-colors"
                            >
                              <ItemPhoto
                                photoUrl={it.photoUrl}
                                alt={it.name}
                                sku={it.kodeStok}
                                className="w-10 h-8 rounded border border-slate-200 shrink-0"
                              />
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-2">
                                  <span className="font-mono text-xs font-semibold text-blue-700">
                                    {it.kodeStok}
                                  </span>
                                  <span className="text-[11px] text-slate-400">{it.unit}</span>
                                </div>
                                <div className="text-xs font-medium text-slate-900 truncate">
                                  {it.name}
                                </div>
                              </div>
                              <div className="text-right shrink-0">
                                <div
                                  className={`font-mono tabular-nums text-xs font-semibold ${
                                    hasStock ? 'text-emerald-700' : 'text-red-600'
                                  }`}
                                >
                                  {avail.toLocaleString('id-ID')} {it.unit}
                                </div>
                                <div className="text-[10px] text-slate-500">Stok asal</div>
                              </div>
                            </button>
                          );
                        })}
                        {searchMatches.totalMatches > searchMatches.results.length && (
                          <div className="px-3 py-2 bg-slate-50 text-[11px] text-slate-500 text-center">
                            Menampilkan {searchMatches.results.length} dari{' '}
                            {searchMatches.totalMatches} hasil. Ketik lebih spesifik untuk
                            mempersempit.
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="flex items-center gap-3 p-3 rounded-lg bg-slate-50 border border-slate-200">
                    <ItemPhoto
                      photoUrl={selectedItem.photoUrl}
                      alt={selectedItem.name}
                      sku={selectedItem.kodeStok}
                      className="w-14 h-11 rounded border border-slate-200 shrink-0"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="font-mono text-xs font-semibold text-blue-700">
                        {selectedItem.kodeStok}
                      </div>
                      <div className="text-xs font-semibold text-slate-900 truncate">
                        {selectedItem.name}
                      </div>
                      <div className="text-[11px] text-slate-600 mt-0.5">
                        Stok asal:{' '}
                        <span
                          className={`font-mono tabular-nums font-semibold ${
                            fromQty > 0 ? 'text-emerald-700' : 'text-red-600'
                          }`}
                        >
                          {fromQty.toLocaleString('id-ID')} {selectedItem.unit}
                        </span>{' '}
                        · Stok tujuan:{' '}
                        <span className="font-mono tabular-nums text-slate-800">
                          {toQty.toLocaleString('id-ID')} {selectedItem.unit}
                        </span>
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {/* Stock Sufficiency Feedback / Admin Override Notice */}
              {selectedItem && (isOriginEmpty || isQtyExceedingStock) && (
                allowInsufficientStockTransfer ? (
                  <div className="rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 flex items-start gap-2.5 text-xs text-amber-900">
                    <ShieldAlert className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                    <div>
                      <div className="font-semibold">
                        Mode Transfer Stok Kurang Aktif (Admin)
                      </div>
                      <div className="text-amber-800 mt-0.5">
                        Stok di lokasi asal hanya{' '}
                        <span className="font-mono font-semibold">
                          {fromQty.toLocaleString('id-ID')} {selectedItem.unit}
                        </span>
                        , namun transfer tetap dapat diproses sesuai kebijakan Admin.
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 flex items-start gap-2.5 text-xs text-red-800">
                    <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                    <div className="flex-1">
                      <div className="font-semibold">
                        {isOriginEmpty
                          ? 'Stok di lokasi asal kosong (0).'
                          : `Stok tidak mencukupi (tersedia ${fromQty.toLocaleString('id-ID')} ${selectedItem.unit}).`}
                      </div>
                      <div className="text-red-700 mt-0.5">
                        Transfer hanya bisa dilakukan jika stok mencukupi.
                      </div>
                    </div>
                  </div>
                )
              )}

              {/* Step 3: Quantity & Notes */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1.5">
                    Jumlah Transfer ({selectedItem?.unit || 'PCS'})
                  </label>
                  <input
                    type="text"
                    inputMode="numeric"
                    pattern="[0-9]*"
                    required
                    disabled={!selectedItem}
                    value={qty}
                    onChange={(e) => {
                      const digits = e.target.value.replace(/[^0-9]/g, '').slice(0, 8);
                      setQty(digits);
                    }}
                    onWheel={(e) => e.currentTarget.blur()}
                    placeholder={
                      !selectedItem
                        ? 'Pilih barang dulu'
                        : allowInsufficientStockTransfer
                          ? 'Bebas (mode stok kurang aktif)'
                          : `Maks. ${fromQty.toLocaleString('id-ID')}`
                    }
                    className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-200 rounded-lg disabled:bg-slate-50"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1.5">
                    Catatan Pengiriman
                  </label>
                  <input
                    type="text"
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    maxLength={SCHEMA_LIMITS.notesMax}
                    placeholder="No. surat jalan / keterangan..."
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                  />
                </div>
              </div>

              {/* Admin Pusat Inline Policy Toggle */}
              {profile.role === 'central_admin' && onToggleInsufficientStock && (
                <div className="rounded-lg border border-slate-200 bg-slate-50/80 px-3.5 py-2.5 flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-slate-800">
                      Izinkan Transfer Saat Stok Tidak Cukup
                    </div>
                    <div className="text-[11px] text-slate-500">
                      Khusus Admin Pusat — berlaku untuk input transfer stok kurang.
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={allowInsufficientStockTransfer}
                    disabled={togglingPolicy}
                    onClick={() => void handleQuickTogglePolicy()}
                    className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
                      allowInsufficientStockTransfer ? 'bg-blue-600' : 'bg-slate-300'
                    }`}
                  >
                    <span
                      className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform ${
                        allowInsufficientStockTransfer ? 'translate-x-4.5' : 'translate-x-1'
                      }`}
                    />
                  </button>
                </div>
              )}
            </>
          )}

          </div>

          <div className="flex flex-wrap items-center justify-end gap-2.5 px-5 sm:px-6 py-4 bg-slate-50 border-t border-slate-200 shrink-0">
            <button
              type="button"
              disabled={submitting}
              onClick={onClose}
              className="px-4 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-100 cursor-pointer whitespace-nowrap disabled:opacity-50"
            >
              Batal
            </button>
            <button
              type="submit"
              disabled={
                submitting ||
                activeLocations.length < 2 ||
                allowedOriginLocations.length === 0 ||
                !selectedItem ||
                blockedByStock
              }
              className="px-4 py-2 text-sm font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap"
            >
              {submitting ? 'Mengirim...' : 'Kirim ke Lokasi Tujuan'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};

