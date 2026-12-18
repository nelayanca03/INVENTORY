import React, { useMemo, useState } from 'react';
import { AlertTriangle, Eye, EyeOff, Lock, Trash2, X } from 'lucide-react';
import {
  canUserAccessLocation,
  type InventoryItem,
  type LocationDoc,
  type OpnameSession,
  type StockLedger,
  type UserProfile,
} from '../types';
import { formatErrorMessage, sendAuthenticatedMutation } from '../lib/apiClient';
import { ItemPhoto } from './ItemPhoto';

interface DeleteDataModalProps {
  /** If provided, deletes only this single item from selected location(s) or Master. */
  targetItem?: InventoryItem | null;
  defaultLocationId?: string;
  /** Initial scope when Admin Pusat opens the modal ('all' for per-item Master delete). */
  defaultScope?: 'locations' | 'all';
  locations: LocationDoc[];
  items: InventoryItem[];
  stockLevels: StockLedger[];
  opnameSessions: OpnameSession[];
  hasCustomMasterDeletePassword?: boolean;
  profile: UserProfile;
  onOpenPasswordSettings?: () => void;
  onClose: () => void;
  onDeleted: (message: string) => void;
}

export const DeleteDataModal: React.FC<DeleteDataModalProps> = ({
  targetItem,
  defaultLocationId,
  defaultScope,
  locations,
  items,
  stockLevels,
  opnameSessions,
  hasCustomMasterDeletePassword = false,
  profile,
  onOpenPasswordSettings,
  onClose,
  onDeleted,
}) => {
  const isAdmin = profile.role === 'central_admin';

  const manageableLocations = useMemo(
    () => locations.filter((l) => canUserAccessLocation(profile, l.id)),
    [locations, profile]
  );

  const [scope, setScope] = useState<'locations' | 'all'>(() =>
    isAdmin && defaultScope === 'all' ? 'all' : 'locations'
  );
  const [selectedLocIds, setSelectedLocIds] = useState<string[]>(() => {
    if (defaultLocationId && manageableLocations.some((l) => l.id === defaultLocationId)) {
      return [defaultLocationId];
    }
    if (manageableLocations.length === 1) {
      return [manageableLocations[0].id];
    }
    return manageableLocations[0] ? [manageableLocations[0].id] : [];
  });
  const [cleanOrphanItems, setCleanOrphanItems] = useState(true);
  const [includeHistory, setIncludeHistory] = useState(false);
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const statsByLocation = useMemo(() => {
    const map = new Map<string, { itemCount: number; opnameCount: number; itemQty: number }>();
    for (const loc of locations) {
      if (targetItem) {
        const ledger = stockLevels.find(
          (s) => s.kodeStok === targetItem.kodeStok && s.locationId === loc.id
        );
        const opnameCount = opnameSessions.filter(
          (sess) =>
            sess.locationId === loc.id &&
            sess.entries.some((e) => e.kodeStok === targetItem.kodeStok)
        ).length;
        map.set(loc.id, {
          itemCount: ledger ? 1 : 0,
          opnameCount,
          itemQty: ledger?.fisik ?? 0,
        });
      } else {
        const locStocks = stockLevels.filter((s) => s.locationId === loc.id);
        const opnameCount = opnameSessions.filter((sess) => sess.locationId === loc.id).length;
        map.set(loc.id, {
          itemCount: locStocks.length,
          opnameCount,
          itemQty: locStocks.reduce((sum, s) => sum + s.fisik, 0),
        });
      }
    }
    return map;
  }, [locations, stockLevels, opnameSessions, targetItem]);

  const toggleLocation = (locId: string) => {
    setSelectedLocIds((prev) =>
      prev.includes(locId) ? prev.filter((id) => id !== locId) : [...prev, locId]
    );
  };

  const handleConfirmDelete = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (scope === 'locations' && selectedLocIds.length === 0) {
      setError('Pilih minimal satu lokasi yang akan dihapus datanya.');
      return;
    }

    if (!confirmPassword) {
      setError(
        hasCustomMasterDeletePassword
          ? 'Masukkan Password Hapus Master Data terlebih dahulu.'
          : 'Masukkan kata sandi konfirmasi HAPUS terlebih dahulu.'
      );
      return;
    }

    setSubmitting(true);
    try {
      if (targetItem) {
        const data = await sendAuthenticatedMutation<{ removedFromMaster: boolean }>({
          method: 'POST',
          endpoint: `/api/items/${encodeURIComponent(targetItem.kodeStok)}/delete`,
          body: {
            scope,
            locationIds: scope === 'locations' ? selectedLocIds : [],
            cleanIfOrphan: cleanOrphanItems,
            password: confirmPassword,
          },
        });

        const msg =
          scope === 'all' || data?.removedFromMaster
            ? `Barang ${targetItem.kodeStok} berhasil dihapus dari Master & semua lokasi.`
            : `Stok ${targetItem.kodeStok} berhasil dihapus dari ${selectedLocIds.length} lokasi terpilih (data di lokasi lain tetap aman).`;
        onDeleted(msg);
      } else {
        const data = await sendAuthenticatedMutation<{
          deletedItemCount: number;
          deletedStockCount: number;
          deletedOpnameCount: number;
        }>({
          method: 'POST',
          endpoint: '/api/data/delete',
          body: {
            scope,
            locationIds: scope === 'locations' ? selectedLocIds : [],
            cleanOrphanItems,
            includeHistory,
            password: confirmPassword,
          },
        });

        const locNames = locations
          .filter((l) => selectedLocIds.includes(l.id))
          .map((l) => l.code)
          .join(', ');

        const msg =
          scope === 'all'
            ? `Seluruh data inventory (${data?.deletedItemCount ?? 0} barang, ${data?.deletedStockCount ?? 0} catatan stok) berhasil dihapus.`
            : `Data lokasi ${locNames} berhasil dihapus (${data?.deletedStockCount ?? 0} stok, ${data?.deletedOpnameCount ?? 0} opname${
                (data?.deletedItemCount ?? 0) > 0
                  ? `, ${data?.deletedItemCount} barang unik dibersihkan dari Master`
                  : ''
              }).`;
        onDeleted(msg);
      }
      onClose();
    } catch (err) {
      setError(formatErrorMessage(err, 'Gagal menghapus data.'));
    } finally {
      setSubmitting(false);
    }
  };

  const modalTitle = targetItem
    ? scope === 'all'
      ? 'Hapus Master Barang Ini'
      : 'Hapus Data Barang'
    : 'Hapus Data Inventory';

  const modalSubtitle = targetItem
    ? scope === 'all'
      ? 'Hapus permanen 1 barang ini dari Master & seluruh lokasi (wajib password)'
      : 'Hapus stok barang ini di lokasi tertentu atau permanen dari Master'
    : 'Pilih lokasi mana yang datanya ingin dihapus (wajib verifikasi password)';

  const submitLabel = submitting
    ? 'Memverifikasi & Menghapus...'
    : targetItem
      ? scope === 'all'
        ? 'Hapus Barang dari Master'
        : 'Hapus di Lokasi Terpilih'
      : scope === 'all'
        ? 'Hapus Semua Data & Master'
        : 'Hapus Data Lokasi Terpilih';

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
        aria-label={modalTitle}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-lg max-h-[90vh] bg-white border border-slate-200 rounded-xl shadow-xl flex flex-col overflow-hidden"
      >
        <div className="flex items-center justify-between gap-3 px-5 sm:px-6 py-4 border-b border-slate-200 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-red-50 border border-red-200 flex items-center justify-center text-red-600 shrink-0">
              <Trash2 className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h2 className="text-base font-semibold text-slate-900 truncate">{modalTitle}</h2>
              <p className="text-xs text-slate-500 line-clamp-1">{modalSubtitle}</p>
            </div>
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

        <form onSubmit={handleConfirmDelete} className="flex flex-col flex-1 min-h-0">
          <div className="p-5 sm:p-6 space-y-5 overflow-y-auto flex-1">
            {targetItem && (
              <div className="flex items-center gap-3 p-3 rounded-lg bg-slate-50 border border-slate-200">
                <ItemPhoto
                  photoUrl={targetItem.photoUrl}
                  alt={targetItem.name}
                  sku={targetItem.kodeStok}
                  className="w-14 h-11 rounded-md shrink-0"
                />
                <div className="min-w-0 flex-1">
                  <div className="font-mono text-xs font-semibold text-blue-700">
                    {targetItem.kodeStok}
                  </div>
                  <div className="text-sm font-semibold text-slate-900 truncate">
                    {targetItem.name}
                  </div>
                  <div className="text-[11px] text-slate-500 truncate">
                    {targetItem.category} · {targetItem.unit}
                  </div>
                </div>
              </div>
            )}

            {error && (
              <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-xs font-medium text-red-800">
                {error}
              </div>
            )}

            {/* Scope selector for Admin Pusat */}
            {isAdmin && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 p-1 bg-slate-100 rounded-lg">
                <button
                  type="button"
                  onClick={() => setScope('locations')}
                  className={`px-3 py-2 text-xs font-semibold rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                    scope === 'locations'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Hapus di Lokasi Tertentu
                </button>
                <button
                  type="button"
                  onClick={() => setScope('all')}
                  className={`px-3 py-2 text-xs font-semibold rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                    scope === 'all'
                      ? 'bg-red-600 text-white shadow-xs'
                      : 'text-slate-600 hover:text-red-700'
                  }`}
                >
                  {targetItem ? 'Hapus Permanen dari Master' : 'Semua Lokasi + Master'}
                </button>
              </div>
            )}

            {scope === 'locations' ? (
              <div className="space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-xs font-semibold text-slate-700">
                    Pilih Lokasi yang Akan Dihapus Datanya
                  </label>
                  {manageableLocations.length > 1 && (
                    <button
                      type="button"
                      onClick={() =>
                        setSelectedLocIds(
                          selectedLocIds.length === manageableLocations.length
                            ? []
                            : manageableLocations.map((l) => l.id)
                        )
                      }
                      className="text-xs font-medium text-blue-600 hover:text-blue-700 whitespace-nowrap cursor-pointer"
                    >
                      {selectedLocIds.length === manageableLocations.length
                        ? 'Kosongkan pilihan'
                        : 'Pilih semua'}
                    </button>
                  )}
                </div>

                <div className="space-y-2 max-h-52 overflow-y-auto pr-1">
                  {manageableLocations.map((loc) => {
                    const checked = selectedLocIds.includes(loc.id);
                    const stat = statsByLocation.get(loc.id);
                    return (
                      <label
                        key={loc.id}
                        className={`flex items-center justify-between gap-3 p-3 rounded-lg border cursor-pointer transition-colors ${
                          checked
                            ? 'bg-red-50/60 border-red-300'
                            : 'bg-white border-slate-200 hover:bg-slate-50'
                        }`}
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleLocation(loc.id)}
                            className="rounded border-slate-300 text-red-600 focus:ring-red-500 shrink-0"
                          />
                          <div className="min-w-0">
                            <div className="text-sm font-semibold text-slate-900 truncate">
                              {loc.code} — {loc.name}
                            </div>
                            <div className="text-xs text-slate-500">
                              {targetItem
                                ? stat && stat.itemCount > 0
                                  ? `Stok tercatat: ${stat.itemQty} ${targetItem.unit}`
                                  : 'Tidak tercatat di lokasi ini'
                                : `${stat?.itemCount ?? 0} data stok · ${stat?.opnameCount ?? 0} catatan opname`}
                            </div>
                          </div>
                        </div>
                      </label>
                    );
                  })}
                </div>
              </div>
            ) : (
              <div className="rounded-lg border border-red-200 bg-red-50 p-4 flex items-start gap-3">
                <AlertTriangle className="w-5 h-5 text-red-600 shrink-0 mt-0.5" />
                <div className="text-xs text-red-900 space-y-1">
                  <div className="font-semibold">
                    {targetItem
                      ? `Hapus permanen 1 barang (${targetItem.kodeStok}) dari Master & semua lokasi`
                      : `Hapus seluruh data (${items.length} barang Master & ${stockLevels.length} catatan stok)`}
                  </div>
                  <p>
                    {targetItem
                      ? 'Hanya barang ini saja yang akan dihapus dari Master Barang serta seluruh lokasi penyimpanan. Barang lain di Master tetap aman.'
                      : 'Seluruh daftar barang, stok semua lokasi, dan hasil pengecekan opname akan dikosongkan. Akun pengguna dan daftar cabang tetap tersimpan.'}
                  </p>
                </div>
              </div>
            )}

            {/* Extra options */}
            {(scope === 'locations' || !targetItem) && (
              <div className="space-y-2.5 pt-2 border-t border-slate-100">
                {scope === 'locations' && (
                  <label className="flex items-start gap-2.5 text-xs text-slate-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={cleanOrphanItems}
                      onChange={(e) => setCleanOrphanItems(e.target.checked)}
                      className="mt-0.5 rounded border-slate-300 text-red-600 focus:ring-red-500 shrink-0"
                    />
                    <span>
                      <strong className="text-slate-900">
                        Bersihkan dari Master jika tidak ada di lokasi lain
                      </strong>{' '}
                      — barang yang masih ada di lokasi lain tetap aman di Master Barang.
                    </span>
                  </label>
                )}

                {!targetItem && (
                  <label className="flex items-start gap-2.5 text-xs text-slate-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={includeHistory}
                      onChange={(e) => setIncludeHistory(e.target.checked)}
                      className="mt-0.5 rounded border-slate-300 text-red-600 focus:ring-red-500 shrink-0"
                    />
                    <span>
                      <strong className="text-slate-900">
                        Hapus juga riwayat mutasi &amp; transfer
                      </strong>{' '}
                      yang terkait dengan {scope === 'all' ? 'semua lokasi' : 'lokasi terpilih'}.
                    </span>
                  </label>
                )}
              </div>
            )}

            {/* Required Master Data Delete Password Confirmation */}
            <div className="pt-3 border-t border-slate-200 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label
                  htmlFor="master-delete-password"
                  className="flex items-center gap-1.5 text-xs font-semibold text-slate-900"
                >
                  <Lock className="w-3.5 h-3.5 text-red-600 shrink-0" />
                  {hasCustomMasterDeletePassword
                    ? 'Password Hapus Master Data *'
                    : 'Password Konfirmasi Hapus (Ketik HAPUS) *'}
                </label>
                {!hasCustomMasterDeletePassword && isAdmin && onOpenPasswordSettings && (
                  <button
                    type="button"
                    onClick={onOpenPasswordSettings}
                    className="text-[11px] font-semibold text-blue-700 hover:text-blue-800 hover:underline whitespace-nowrap cursor-pointer"
                  >
                    Atur Password Khusus →
                  </button>
                )}
              </div>

              <p className="text-[11px] text-slate-500">
                {hasCustomMasterDeletePassword
                  ? 'Masukkan Password Hapus Master Data yang diatur Admin Pusat untuk melanjutkan penghapusan.'
                  : 'Admin Pusat belum mengatur password khusus. Ketik HAPUS sebagai kata sandi konfirmasi, atau atur password khusus di menu Cabang & Akun.'}
              </p>

              <div className="relative">
                <input
                  id="master-delete-password"
                  type={showPassword ? 'text' : 'password'}
                  required
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder={
                    hasCustomMasterDeletePassword
                      ? 'Masukkan password hapus Master...'
                      : 'Ketik HAPUS...'
                  }
                  className="w-full pl-3 pr-10 py-2.5 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-red-500 focus:ring-2 focus:ring-red-500/15"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  aria-label={showPassword ? 'Sembunyikan password' : 'Tampilkan password'}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
                >
                  {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>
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
                !confirmPassword ||
                (scope === 'locations' && selectedLocIds.length === 0)
              }
              className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-semibold text-white bg-red-600 hover:bg-red-700 disabled:opacity-50 rounded-lg cursor-pointer whitespace-nowrap"
            >
              <Trash2 className="w-4 h-4 shrink-0" />
              {submitLabel}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
