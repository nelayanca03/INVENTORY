import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Building2,
  Check,
  Cloud,
  ImageUp,
  KeyRound,
  Layers,
  Lock,
  MapPin,
  Plus,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import {
  ROLE_LABELS,
  SCHEMA_LIMITS,
  canUserAccessLocation,
  computeSaldoAkhir,
  getUserAllowedLocationIds,
  sanitizeLocationSections,
  type LocationDoc,
  type StockLedger,
  type UserProfile,
  type UserRole,
} from '../types';

import {
  formatErrorMessage,
  mutateOrQueue,
  sendAuthenticatedMutation,
} from '../lib/apiClient';
import { testCloudinaryUploadConfig } from '../lib/photoCache';

const QUICK_SECTION_PRESETS = [
  'Lantai 1',
  'Lantai 2',
  'Lantai 3',
  'Lantai 4',
  'Gudang',
  'Dapur',
  'Bar',
];

interface BranchesAccessViewProps {
  locations: LocationDoc[];
  users: UserProfile[];
  stockLevels: StockLedger[];
  periodLabel: string;
  allowInsufficientStockTransfer: boolean;
  hasCustomMasterDeletePassword: boolean;
  cloudinaryCloudName: string;
  cloudinaryUploadPreset: string;
  cloudinaryFolder: string;
  profile: UserProfile;
  onToggleInsufficientStock: (next: boolean) => Promise<void>;
  onNotify: (message: string) => void;
}

export const BranchesAccessView: React.FC<BranchesAccessViewProps> = ({
  locations,
  users,
  stockLevels,
  periodLabel,
  allowInsufficientStockTransfer,
  hasCustomMasterDeletePassword,
  cloudinaryCloudName,
  cloudinaryUploadPreset,
  cloudinaryFolder,
  profile,
  onToggleInsufficientStock,
  onNotify,
}) => {
  const isCentral = profile.role === 'central_admin';

  // Period label editor, transfer policy toggle, master delete password & Cloudinary photo storage
  const [periodInput, setPeriodInput] = useState(periodLabel);
  const [savingPeriod, setSavingPeriod] = useState(false);
  const [savingTransferPolicy, setSavingTransferPolicy] = useState(false);
  const [showMasterPwForm, setShowMasterPwForm] = useState(false);
  const [newMasterDeletePw, setNewMasterDeletePw] = useState('');
  const [confirmMasterDeletePw, setConfirmMasterDeletePw] = useState('');
  const [savingMasterPw, setSavingMasterPw] = useState(false);
  const [masterPwError, setMasterPwError] = useState<string | null>(null);

  const isCloudinaryActive = Boolean(cloudinaryCloudName && cloudinaryUploadPreset);
  const [showCloudinaryForm, setShowCloudinaryForm] = useState(false);
  const [cloudNameInput, setCloudNameInput] = useState(cloudinaryCloudName);
  const [uploadPresetInput, setUploadPresetInput] = useState(cloudinaryUploadPreset);
  const [cloudFolderInput, setCloudFolderInput] = useState(cloudinaryFolder || 'stoklintas-master');
  const [savingCloudinary, setSavingCloudinary] = useState(false);
  const [cloudinaryError, setCloudinaryError] = useState<string | null>(null);

  useEffect(() => {
    setCloudNameInput(cloudinaryCloudName);
    setUploadPresetInput(cloudinaryUploadPreset);
    setCloudFolderInput(cloudinaryFolder || 'stoklintas-master');
  }, [cloudinaryCloudName, cloudinaryUploadPreset, cloudinaryFolder]);

  // Add Location form
  const [showAddLoc, setShowAddLoc] = useState(false);
  const [locCode, setLocCode] = useState('');
  const [locName, setLocName] = useState('');
  const [locCity, setLocCity] = useState('');
  const [locAddress, setLocAddress] = useState('');
  const [locSections, setLocSections] = useState<string[]>([]);
  const [locSectionDraft, setLocSectionDraft] = useState('');
  const [savingLoc, setSavingLoc] = useState(false);
  const [locError, setLocError] = useState<string | null>(null);

  // Edit Sections (Bagian) inline panel on existing locations
  const [editingLocSectionsId, setEditingLocSectionsId] = useState<string | null>(null);
  const [editSectionsList, setEditSectionsList] = useState<string[]>([]);
  const [editSectionDraft, setEditSectionDraft] = useState('');
  const [savingLocSections, setSavingLocSections] = useState(false);

  const [userError, setUserError] = useState<string | null>(null);

  // Multi-location access editor per user (0, 1, or more locations)
  const [editingAccessUserId, setEditingAccessUserId] = useState<string | null>(null);
  const [accessDraftLocIds, setAccessDraftLocIds] = useState<string[]>([]);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);

  // Delete location confirmation modal state
  const [deleteTargetLoc, setDeleteTargetLoc] = useState<LocationDoc | null>(null);
  const [deletingLoc, setDeletingLoc] = useState(false);
  const [deleteLocError, setDeleteLocError] = useState<string | null>(null);

  const unitTotalsByLocation = useMemo(() => {
    const map = new Map<string, number>();
    for (const l of stockLevels) {
      map.set(l.locationId, (map.get(l.locationId) ?? 0) + computeSaldoAkhir(l));
    }
    return map;
  }, [stockLevels]);

  const handleSavePeriod = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!periodInput.trim()) return;
    setSavingPeriod(true);
    try {
      await mutateOrQueue({
        method: 'PATCH',
        endpoint: '/api/settings/period',
        body: { periodLabel: periodInput.trim() },
        label: 'Ubah periode inventory',
      });
      onNotify(`Periode Daftar Inventory diperbarui menjadi "${periodInput.trim()}".`);
    } finally {
      setSavingPeriod(false);
    }
  };

  const handleSaveMasterDeletePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setMasterPwError(null);
    if (newMasterDeletePw.length < 6) {
      setMasterPwError('Password hapus Master Data minimal 6 karakter.');
      return;
    }
    if (newMasterDeletePw !== confirmMasterDeletePw) {
      setMasterPwError('Konfirmasi password hapus Master Data tidak cocok.');
      return;
    }

    setSavingMasterPw(true);
    try {
      await sendAuthenticatedMutation({
        method: 'PATCH',
        endpoint: '/api/settings/master-delete-password',
        body: {
          newPassword: newMasterDeletePw,
        },
      });
      setNewMasterDeletePw('');
      setConfirmMasterDeletePw('');
      setShowMasterPwForm(false);
      onNotify('Password khusus hapus Master Data berhasil diperbarui.');
    } catch (err) {
      setMasterPwError(formatErrorMessage(err, 'Gagal menyimpan password hapus Master Data.'));
    } finally {
      setSavingMasterPw(false);
    }
  };

  const handleClearCustomMasterDeletePassword = async () => {
    setMasterPwError(null);
    setSavingMasterPw(true);
    try {
      await sendAuthenticatedMutation({
        method: 'PATCH',
        endpoint: '/api/settings/master-delete-password',
        body: {
          clear: true,
        },
      });
      setNewMasterDeletePw('');
      setConfirmMasterDeletePw('');
      setShowMasterPwForm(false);
      onNotify(
        'Password khusus dihapus — penghapusan Master Data kembali menggunakan konfirmasi kata HAPUS.'
      );
    } catch (err) {
      setMasterPwError(formatErrorMessage(err, 'Gagal mereset password hapus Master Data.'));
    } finally {
      setSavingMasterPw(false);
    }
  };

  const handleSaveCloudinary = async (e: React.FormEvent) => {
    e.preventDefault();
    setCloudinaryError(null);
    const cleanCloud = cloudNameInput.trim();
    const cleanPreset = uploadPresetInput.trim();
    const cleanFolder = cloudFolderInput.trim() || 'stoklintas-master';

    if (!cleanCloud || !cleanPreset) {
      setCloudinaryError('Cloud Name dan Unsigned Upload Preset wajib diisi.');
      return;
    }

    setSavingCloudinary(true);
    try {
      await testCloudinaryUploadConfig({
        cloudName: cleanCloud,
        uploadPreset: cleanPreset,
        folder: cleanFolder,
      });
      await sendAuthenticatedMutation({
        method: 'PATCH',
        endpoint: '/api/settings/cloudinary',
        body: {
          cloudName: cleanCloud,
          uploadPreset: cleanPreset,
          folder: cleanFolder,
        },
      });
      setShowCloudinaryForm(false);
      onNotify(
        `Cloudinary Free (${cleanCloud}) terhubung! Semua foto Master baru dari seluruh cabang akan otomatis tersimpan di Cloudinary.`
      );
    } catch (err) {
      setCloudinaryError(formatErrorMessage(err, 'Gagal menghubungkan ke Cloudinary.'));
    } finally {
      setSavingCloudinary(false);
    }
  };

  const handleDisconnectCloudinary = async () => {
    setCloudinaryError(null);
    setSavingCloudinary(true);
    try {
      await sendAuthenticatedMutation({
        method: 'PATCH',
        endpoint: '/api/settings/cloudinary',
        body: { clear: true },
      });
      setShowCloudinaryForm(false);
      onNotify('Cloudinary diputuskan — unggah foto Master kembali menggunakan Firestore Spark gratis.');
    } catch (err) {
      setCloudinaryError(formatErrorMessage(err, 'Gagal memutuskan konfigurasi Cloudinary.'));
    } finally {
      setSavingCloudinary(false);
    }
  };

  const appendSectionDraft = (
    rawInput: string,
    currentList: string[],
    setList: React.Dispatch<React.SetStateAction<string[]>>,
    setDraft: React.Dispatch<React.SetStateAction<string>>
  ) => {
    const pieces = rawInput
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (pieces.length === 0) return;
    setList(sanitizeLocationSections([...currentList, ...pieces]));
    setDraft('');
  };

  const handleCreateLocation = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocError(null);
    setSavingLoc(true);
    try {
      const pendingParts = locSectionDraft
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const finalSections = sanitizeLocationSections([...locSections, ...pendingParts]);

      const res = await mutateOrQueue({
        method: 'POST',
        endpoint: '/api/locations',
        body: {
          code: locCode.trim().toUpperCase(),
          name: locName.trim(),
          city: locCity.trim(),
          address: locAddress.trim(),
          sections: finalSections,
        },
        label: `Tambah lokasi ${locCode}`,
      });
      setLocCode('');
      setLocName('');
      setLocCity('');
      setLocAddress('');
      setLocSections([]);
      setLocSectionDraft('');
      setShowAddLoc(false);
      onNotify(
        res.queuedOffline
          ? `Lokasi baru "${locName}" disimpan ke antrean offline.`
          : `Lokasi baru "${locName}" berhasil ditambahkan${
              finalSections.length > 0 ? ` (${finalSections.length} bagian)` : ''
            }.`
      );
    } catch (err) {
      setLocError(err instanceof Error ? err.message : 'Gagal menambahkan lokasi.');
    } finally {
      setSavingLoc(false);
    }
  };

  const handleSaveLocationSections = async (loc: LocationDoc) => {
    setSavingLocSections(true);
    setLocError(null);
    try {
      const pendingParts = editSectionDraft
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const finalSections = sanitizeLocationSections([...editSectionsList, ...pendingParts]);
      await mutateOrQueue({
        method: 'PATCH',
        endpoint: `/api/locations/${encodeURIComponent(loc.id)}`,
        body: { sections: finalSections },
        label: `Perbarui bagian lokasi ${loc.code}`,
      });
      setEditingLocSectionsId(null);
      setEditSectionsList([]);
      setEditSectionDraft('');
      onNotify(
        `Daftar bagian untuk ${loc.name} berhasil disimpan (${finalSections.length} bagian).`
      );
    } catch (err) {
      setLocError(err instanceof Error ? err.message : 'Gagal menyimpan bagian lokasi.');
    } finally {
      setSavingLocSections(false);
    }
  };

  const handleToggleLocation = async (loc: LocationDoc) => {
    try {
      await mutateOrQueue({
        method: 'PATCH',
        endpoint: `/api/locations/${encodeURIComponent(loc.id)}`,
        body: { active: !loc.active },
        label: `Ubah status lokasi ${loc.code}`,
      });
      onNotify(`Status lokasi ${loc.name} diperbarui.`);
    } catch (err) {
      setLocError(err instanceof Error ? err.message : 'Gagal memperbarui lokasi.');
    }
  };

  const handleConfirmDeleteLocation = async () => {
    if (!deleteTargetLoc) return;
    setDeletingLoc(true);
    setDeleteLocError(null);
    try {
      const res = await mutateOrQueue<{
        deletedLocationName?: string;
        reassignedUsersCount?: number;
      }>({
        method: 'POST',
        endpoint: `/api/locations/${encodeURIComponent(deleteTargetLoc.id)}/delete`,
        body: {},
        label: `Hapus lokasi ${deleteTargetLoc.code}`,
      });
      const targetName = deleteTargetLoc.name;
      setDeleteTargetLoc(null);
      if (res.queuedOffline) {
        onNotify(`Penghapusan lokasi "${targetName}" masuk antrean offline.`);
      } else {
        const affected = res.data?.reassignedUsersCount ?? 0;
        const extra =
          affected > 0 ? ` Akses lokasi ini dicabut dari ${affected} akun.` : '';
        onNotify(`Lokasi "${targetName}" berhasil dihapus.${extra}`);
      }
    } catch (err) {
      setDeleteLocError(err instanceof Error ? err.message : 'Gagal menghapus lokasi.');
    } finally {
      setDeletingLoc(false);
    }
  };

  const handleUpdateUser = async (
    targetId: string,
    patch: {
      role?: UserRole;
      allowedLocationIds?: string[];
      active?: boolean;
    }
  ) => {
    setBusyUserId(targetId);
    setUserError(null);
    try {
      await mutateOrQueue({
        method: 'PATCH',
        endpoint: `/api/users/${encodeURIComponent(targetId)}`,
        body: patch,
        label: `Ubah akun ${targetId}`,
      });
      onNotify(`Data akun berhasil diperbarui.`);
      if (patch.allowedLocationIds !== undefined) {
        setEditingAccessUserId(null);
        setAccessDraftLocIds([]);
      }
    } catch (err) {
      setUserError(err instanceof Error ? err.message : 'Gagal memperbarui akun.');
    } finally {
      setBusyUserId(null);
    }
  };

  return (
    <div className="space-y-6">
      {/* Admin System Settings: Period Label & Transfer Policy */}
      {isCentral && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <section className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">Periode Daftar Inventory</h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Ditampilkan pada judul tabel Daftar Inventory dan laporan periode.
              </p>
            </div>
            <form onSubmit={handleSavePeriod} className="flex items-center gap-2 shrink-0">
              <input
                type="text"
                value={periodInput}
                onChange={(e) => setPeriodInput(e.target.value)}
                maxLength={60}
                className="px-3 py-2 text-xs font-mono bg-white border border-slate-200 rounded-lg w-44"
              />
              <button
                type="submit"
                disabled={savingPeriod}
                className="px-3.5 py-2 text-xs font-medium text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap"
              >
                Simpan
              </button>
            </form>
          </section>

          <section className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">
                Transfer Saat Stok Tidak Cukup
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Izinkan input transfer antar lokasi walaupun stok di lokasi asal kosong atau tidak
                mencukupi.
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={allowInsufficientStockTransfer}
              disabled={savingTransferPolicy}
              onClick={async () => {
                setSavingTransferPolicy(true);
                try {
                  await onToggleInsufficientStock(!allowInsufficientStockTransfer);
                } finally {
                  setSavingTransferPolicy(false);
                }
              }}
              className={`inline-flex items-center gap-2 px-3.5 py-2 text-xs font-semibold rounded-lg border transition-colors shrink-0 self-start sm:self-auto whitespace-nowrap disabled:opacity-50 ${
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
              {savingTransferPolicy
                ? 'Menyimpan...'
                : allowInsufficientStockTransfer
                  ? 'Aktif'
                  : 'Nonaktif'}
            </button>
          </section>

          <section className="lg:col-span-2 bg-white border border-slate-200 rounded-xl p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div className="flex items-start gap-3">
                <div className="w-9 h-9 rounded-lg bg-red-50 border border-red-200 flex items-center justify-center text-red-600 shrink-0">
                  <Lock className="w-4 h-4" />
                </div>
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-sm font-semibold text-slate-900">
                      Password Hapus Master Data
                    </h2>
                    <span
                      className={`text-[11px] font-semibold ${
                        hasCustomMasterDeletePassword ? 'text-emerald-700' : 'text-slate-500'
                      }`}
                    >
                      ·{' '}
                      {hasCustomMasterDeletePassword
                        ? 'Password Khusus Aktif'
                        : 'Konfirmasi Teks "HAPUS"'}
                    </span>
                  </div>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Setiap penghapusan Master Barang atau data inventory memerlukan konfirmasi.
                    Atur password khusus di sini sebagai perlindungan tambahan.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setMasterPwError(null);
                  setShowMasterPwForm((v) => !v);
                }}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg transition-colors whitespace-nowrap shrink-0 self-start sm:self-auto cursor-pointer"
              >
                <KeyRound className="w-3.5 h-3.5 text-red-600" />
                {showMasterPwForm
                  ? 'Tutup Pengaturan'
                  : hasCustomMasterDeletePassword
                    ? 'Ubah Password Hapus'
                    : 'Atur Password Khusus'}
              </button>
            </div>

            {showMasterPwForm && (
              <form
                onSubmit={handleSaveMasterDeletePassword}
                className="pt-4 border-t border-slate-100 space-y-3"
              >
                {masterPwError && (
                  <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs font-medium text-red-800">
                    {masterPwError}
                  </div>
                )}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Password Hapus Master Baru *
                    </label>
                    <input
                      type="password"
                      required
                      minLength={6}
                      autoComplete="new-password"
                      value={newMasterDeletePw}
                      onChange={(e) => setNewMasterDeletePw(e.target.value)}
                      placeholder="Minimal 6 karakter"
                      className="w-full px-3 py-2 text-xs bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Ulangi Password Baru *
                    </label>
                    <input
                      type="password"
                      required
                      minLength={6}
                      autoComplete="new-password"
                      value={confirmMasterDeletePw}
                      onChange={(e) => setConfirmMasterDeletePw(e.target.value)}
                      placeholder="Konfirmasi password baru"
                      className="w-full px-3 py-2 text-xs bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
                    />
                  </div>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <div>
                    {hasCustomMasterDeletePassword && (
                      <button
                        type="button"
                        disabled={savingMasterPw}
                        onClick={() => void handleClearCustomMasterDeletePassword()}
                        className="text-xs font-medium text-red-700 hover:underline disabled:opacity-50 cursor-pointer"
                      >
                        Hapus Password Khusus (Kembali ke Konfirmasi HAPUS)
                      </button>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setShowMasterPwForm(false)}
                      className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 cursor-pointer"
                    >
                      Batal
                    </button>
                    <button
                      type="submit"
                      disabled={savingMasterPw}
                      className="px-3.5 py-1.5 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg disabled:opacity-50 cursor-pointer"
                    >
                      {savingMasterPw ? 'Menyimpan...' : 'Simpan Password Hapus'}
                    </button>
                  </div>
                </div>
              </form>
            )}
          </section>

          <section className="lg:col-span-2 bg-white border border-slate-200 rounded-xl p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div className="flex items-start gap-3">
                <div className="w-9 h-9 rounded-lg bg-blue-50 border border-blue-200 flex items-center justify-center text-blue-600 shrink-0">
                  <Cloud className="w-4 h-4" />
                </div>
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-sm font-semibold text-slate-900">
                      Penyimpanan Foto Master (Cloudinary Free)
                    </h2>
                    <span
                      className={`text-[11px] font-semibold ${
                        isCloudinaryActive ? 'text-emerald-700' : 'text-slate-500'
                      }`}
                    >
                      ·{' '}
                      {isCloudinaryActive
                        ? `Aktif (${cloudinaryCloudName})`
                        : 'Belum Diatur (Pakai Firestore Spark)'}
                    </span>
                  </div>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Simpan ribuan foto barang secara gratis di CDN Cloudinary (tanpa kartu kredit),
                    sehingga Firestore hanya menyimpan link URL dan kuota baca harian tetap lega.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setCloudinaryError(null);
                  setShowCloudinaryForm((v) => !v);
                }}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg transition-colors whitespace-nowrap shrink-0 self-start sm:self-auto cursor-pointer"
              >
                <ImageUp className="w-3.5 h-3.5 text-blue-600" />
                {showCloudinaryForm
                  ? 'Tutup Pengaturan'
                  : isCloudinaryActive
                    ? 'Ubah Konfigurasi'
                    : 'Hubungkan Cloudinary Free'}
              </button>
            </div>

            {showCloudinaryForm && (
              <form
                onSubmit={handleSaveCloudinary}
                className="pt-4 border-t border-slate-100 space-y-3.5"
              >
                <div className="rounded-lg bg-slate-50 border border-slate-200 px-3.5 py-3 text-xs text-slate-600 space-y-1">
                  <p className="font-semibold text-slate-800">
                    Cara mendapatkan Cloud Name &amp; Unsigned Upload Preset (100% Gratis, tanpa API Key):
                  </p>
                  <ol className="list-decimal list-inside space-y-0.5 text-[11px] leading-relaxed">
                    <li>
                      Daftar gratis di <span className="font-semibold text-slate-800">cloudinary.com</span> (tanpa kartu kredit), lalu salin <span className="font-semibold text-slate-800">Cloud Name</span> di Dashboard.
                    </li>
                    <li>
                      Buka <span className="font-semibold text-slate-800">Settings → Upload → Upload presets → Add upload preset</span>.
                    </li>
                    <li>
                      Ubah <span className="font-semibold text-slate-800">Signing Mode</span> menjadi <span className="font-semibold text-blue-700">Unsigned</span>, klik Save, lalu salin nama preset-nya di bawah ini.
                    </li>
                  </ol>
                </div>

                {cloudinaryError && (
                  <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs font-medium text-red-800">
                    {cloudinaryError}
                  </div>
                )}

                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Cloud Name *
                    </label>
                    <input
                      type="text"
                      required
                      maxLength={80}
                      value={cloudNameInput}
                      onChange={(e) => setCloudNameInput(e.target.value)}
                      placeholder="contoh: dkx9a2bcd"
                      className="w-full px-3 py-2 text-xs font-mono bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Unsigned Upload Preset *
                    </label>
                    <input
                      type="text"
                      required
                      maxLength={100}
                      value={uploadPresetInput}
                      onChange={(e) => setUploadPresetInput(e.target.value)}
                      placeholder="contoh: stoklintas_unsigned"
                      className="w-full px-3 py-2 text-xs font-mono bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Folder Penyimpanan (Opsional)
                    </label>
                    <input
                      type="text"
                      maxLength={80}
                      value={cloudFolderInput}
                      onChange={(e) => setCloudFolderInput(e.target.value)}
                      placeholder="stoklintas-master"
                      className="w-full px-3 py-2 text-xs font-mono bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <div>
                    {isCloudinaryActive && (
                      <button
                        type="button"
                        disabled={savingCloudinary}
                        onClick={() => void handleDisconnectCloudinary()}
                        className="text-xs font-medium text-red-700 hover:underline disabled:opacity-50 cursor-pointer"
                      >
                        Putuskan Cloudinary (Kembali ke Firestore Spark)
                      </button>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setShowCloudinaryForm(false)}
                      className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 cursor-pointer"
                    >
                      Batal
                    </button>
                    <button
                      type="submit"
                      disabled={savingCloudinary}
                      className="px-3.5 py-1.5 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg disabled:opacity-50 cursor-pointer"
                    >
                      {savingCloudinary ? 'Menguji & Menyimpan...' : 'Tes Koneksi & Simpan'}
                    </button>
                  </div>
                </div>
              </form>
            )}
          </section>
        </div>
      )}

      {/* Locations Management */}
      <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Lokasi Gudang &amp; Cabang ({locations.length})
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Daftar lokasi penyimpanan stok lintas cabang.
            </p>
          </div>
          {isCentral && (
            <button
              type="button"
              onClick={() => setShowAddLoc((v) => !v)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 whitespace-nowrap"
            >
              <Plus className="w-3.5 h-3.5" />
              Tambah Lokasi
            </button>
          )}
        </div>

        {showAddLoc && isCentral && (
          <form
            onSubmit={handleCreateLocation}
            className="p-6 bg-slate-50/70 border-b border-slate-200 space-y-4"
          >
            {locError && (
              <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-2.5 text-xs font-medium text-red-800">
                {locError}
              </div>
            )}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Kode Lokasi *
                </label>
                <input
                  type="text"
                  required
                  value={locCode}
                  onChange={(e) => setLocCode(e.target.value.toUpperCase())}
                  maxLength={SCHEMA_LIMITS.locationCodeMax}
                  placeholder="LOC-03"
                  className="w-full px-3 py-2 text-sm font-mono bg-white border border-slate-200 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Nama Lokasi / Cabang *
                </label>
                <input
                  type="text"
                  required
                  value={locName}
                  onChange={(e) => setLocName(e.target.value)}
                  maxLength={SCHEMA_LIMITS.locationNameMax}
                  placeholder="Lokasi 3 — Cabang Cemara"
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-200 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Kota</label>
                <input
                  type="text"
                  value={locCity}
                  onChange={(e) => setLocCity(e.target.value)}
                  maxLength={SCHEMA_LIMITS.cityMax}
                  placeholder="Medan"
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-200 rounded-lg"
                />
              </div>
            </div>
            <div className="space-y-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Alamat</label>
                <input
                  type="text"
                  value={locAddress}
                  onChange={(e) => setLocAddress(e.target.value)}
                  maxLength={SCHEMA_LIMITS.addressMax}
                  placeholder="Alamat gudang..."
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-200 rounded-lg"
                />
              </div>

              {/* Bagian / Lantai within this Location */}
              <div className="rounded-lg border border-slate-200 bg-white p-3.5 space-y-2.5">
                <div>
                  <label className="flex items-center gap-1.5 text-xs font-semibold text-slate-800">
                    <Layers className="w-3.5 h-3.5 text-blue-600" />
                    Bagian / Lantai di Lokasi Ini (Opsional)
                  </label>
                  <p className="text-[11px] text-slate-500 mt-0.5">
                    Tambahkan beberapa bagian atau lantai (mis. Lantai 1, Lantai 2, Gudang, Dapur).
                    Daftar bagian akan muncul otomatis saat penginputan tambah/kurang stok.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] text-slate-500">Tambah cepat:</span>
                  {QUICK_SECTION_PRESETS.map((preset) => {
                    const alreadyAdded = locSections.some(
                      (s) => s.toLowerCase() === preset.toLowerCase()
                    );
                    return (
                      <button
                        key={preset}
                        type="button"
                        disabled={alreadyAdded}
                        onClick={() =>
                          setLocSections((prev) => sanitizeLocationSections([...prev, preset]))
                        }
                        className="px-2 py-0.5 text-[11px] font-medium rounded border border-slate-200 bg-slate-50 text-slate-700 hover:border-blue-400 hover:bg-blue-50 hover:text-blue-700 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                      >
                        + {preset}
                      </button>
                    );
                  })}
                </div>

                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={locSectionDraft}
                    onChange={(e) => setLocSectionDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        appendSectionDraft(locSectionDraft, locSections, setLocSections, setLocSectionDraft);
                      }
                    }}
                    maxLength={120}
                    placeholder="Ketik bagian/lantai lain (pisahkan koma, mis. Lantai 1, Lantai 2)..."
                    className="flex-1 px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-lg focus:bg-white focus:outline-none focus:border-blue-600"
                  />
                  <button
                    type="button"
                    onClick={() =>
                      appendSectionDraft(locSectionDraft, locSections, setLocSections, setLocSectionDraft)
                    }
                    disabled={!locSectionDraft.trim()}
                    className="inline-flex items-center gap-1 px-3 py-2 text-xs font-medium text-blue-700 bg-blue-50 border border-blue-200 hover:bg-blue-100 rounded-lg disabled:opacity-40 whitespace-nowrap cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    Tambah Bagian
                  </button>
                </div>

                {locSections.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 pt-1">
                    {locSections.map((sec) => (
                      <span
                        key={sec}
                        className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium bg-slate-100 text-slate-800 border border-slate-200 rounded-md"
                      >
                        {sec}
                        <button
                          type="button"
                          onClick={() =>
                            setLocSections((prev) => prev.filter((item) => item !== sec))
                          }
                          className="text-slate-400 hover:text-red-600 cursor-pointer"
                          aria-label={`Hapus bagian ${sec}`}
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </div>

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => {
                    setShowAddLoc(false);
                    setLocSections([]);
                    setLocSectionDraft('');
                  }}
                  className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg cursor-pointer"
                >
                  Batal
                </button>
                <button
                  type="submit"
                  disabled={savingLoc}
                  className="px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-lg disabled:opacity-50 cursor-pointer"
                >
                  {savingLoc ? 'Menyimpan...' : 'Simpan Lokasi'}
                </button>
              </div>
            </div>
          </form>
        )}

        <div className="divide-y divide-slate-100">
          {locations.map((loc) => {
            const sections = loc.sections || [];
            const isEditingSections = editingLocSectionsId === loc.id;
            return (
              <div key={loc.id} className="px-6 py-4 space-y-3 hover:bg-slate-50/70">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                  <div className="flex items-start gap-3.5 min-w-0">
                    <div className="w-9 h-9 rounded-lg bg-slate-100 border border-slate-200 flex items-center justify-center shrink-0 mt-0.5">
                      <Building2 className="w-4 h-4 text-slate-600" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-xs font-semibold text-blue-700">
                          {loc.code}
                        </span>
                        <span className="text-sm font-semibold text-slate-900 truncate">
                          {loc.name}
                        </span>
                      </div>
                      <div className="text-xs text-slate-500 mt-0.5">
                        {loc.city || '—'}
                        {loc.address ? ` · ${loc.address}` : ''}
                      </div>
                      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                        <span className="text-[11px] font-medium text-slate-500">Bagian:</span>
                        {sections.length === 0 ? (
                          <span className="text-[11px] text-slate-400">Belum ada bagian</span>
                        ) : (
                          sections.map((sec) => (
                            <span
                              key={sec}
                              className="px-2 py-0.5 text-[11px] font-medium bg-slate-100 text-slate-700 border border-slate-200 rounded"
                            >
                              {sec}
                            </span>
                          ))
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-4 shrink-0">
                    <div className="text-right">
                      <div className="font-mono tabular-nums text-sm font-semibold text-slate-900">
                        {(unitTotalsByLocation.get(loc.id) ?? 0).toLocaleString('id-ID')}
                      </div>
                      <div className="text-[11px] text-slate-500">Total Saldo</div>
                    </div>
                    <span
                      className={`text-xs font-medium ${
                        loc.active ? 'text-emerald-700' : 'text-slate-400'
                      }`}
                    >
                      {loc.active ? 'Aktif' : 'Nonaktif'}
                    </span>
                    {(isCentral ||
                      (profile.role === 'branch_admin' && canUserAccessLocation(profile, loc.id))) && (
                      <div className="inline-flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            if (isEditingSections) {
                              setEditingLocSectionsId(null);
                              setEditSectionsList([]);
                              setEditSectionDraft('');
                            } else {
                              setEditingLocSectionsId(loc.id);
                              setEditSectionsList([...sections]);
                              setEditSectionDraft('');
                            }
                          }}
                          className={`inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium border rounded-md cursor-pointer ${
                            isEditingSections
                              ? 'bg-blue-50 border-blue-300 text-blue-800'
                              : 'text-slate-700 bg-white border-slate-200 hover:bg-slate-100'
                          }`}
                        >
                          <Layers className="w-3 h-3" />
                          Kelola Bagian
                        </button>
                        {isCentral && (
                          <>
                            <button
                              type="button"
                              onClick={() => void handleToggleLocation(loc)}
                              className="px-2.5 py-1 text-xs font-medium text-slate-600 border border-slate-200 rounded-md hover:bg-slate-100 cursor-pointer"
                            >
                              {loc.active ? 'Nonaktifkan' : 'Aktifkan'}
                            </button>
                            <button
                              type="button"
                              disabled={locations.length <= 1}
                              onClick={() => {
                                setDeleteLocError(null);
                                setDeleteTargetLoc(loc);
                              }}
                              title={
                                locations.length <= 1
                                  ? 'Minimal harus ada 1 lokasi tersisa'
                                  : `Hapus lokasi ${loc.name}`
                              }
                              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-red-700 bg-white border border-red-200 rounded-md hover:bg-red-50 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                              Hapus
                            </button>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                </div>

                {/* Inline Manage Sections / Floors Editor */}
                {(isCentral ||
                  (profile.role === 'branch_admin' && canUserAccessLocation(profile, loc.id))) &&
                  isEditingSections && (
                  <div className="ml-0 sm:ml-12 rounded-lg border border-blue-200 bg-blue-50/40 p-3.5 space-y-2.5">
                    <div className="text-xs font-semibold text-slate-800">
                      Atur Bagian / Lantai untuk {loc.code} — {loc.name}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[11px] text-slate-500">Tambah cepat:</span>
                      {QUICK_SECTION_PRESETS.map((preset) => {
                        const alreadyAdded = editSectionsList.some(
                          (s) => s.toLowerCase() === preset.toLowerCase()
                        );
                        return (
                          <button
                            key={preset}
                            type="button"
                            disabled={alreadyAdded}
                            onClick={() =>
                              setEditSectionsList((prev) =>
                                sanitizeLocationSections([...prev, preset])
                              )
                            }
                            className="px-2 py-0.5 text-[11px] font-medium rounded border border-slate-200 bg-white text-slate-700 hover:border-blue-400 hover:bg-blue-50 hover:text-blue-700 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                          >
                            + {preset}
                          </button>
                        );
                      })}
                    </div>

                    <div className="flex items-center gap-2">
                      <input
                        type="text"
                        value={editSectionDraft}
                        onChange={(e) => setEditSectionDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            appendSectionDraft(
                              editSectionDraft,
                              editSectionsList,
                              setEditSectionsList,
                              setEditSectionDraft
                            );
                          }
                        }}
                        maxLength={120}
                        placeholder="Ketik bagian/lantai baru (pisahkan koma, mis. Lantai 1, Lantai 2)..."
                        className="flex-1 px-3 py-1.5 text-xs bg-white border border-slate-200 rounded-md focus:outline-none focus:border-blue-600"
                      />
                      <button
                        type="button"
                        disabled={!editSectionDraft.trim()}
                        onClick={() =>
                          appendSectionDraft(
                            editSectionDraft,
                            editSectionsList,
                            setEditSectionsList,
                            setEditSectionDraft
                          )
                        }
                        className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-blue-700 bg-white border border-blue-200 hover:bg-blue-50 rounded-md disabled:opacity-40 whitespace-nowrap cursor-pointer"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        Tambah
                      </button>
                    </div>

                    {editSectionsList.length === 0 ? (
                      <p className="text-[11px] text-slate-500">
                        Belum ada bagian terdaftar. Klik tombol cepat di atas atau ketik nama
                        bagian/lantai lalu klik Simpan Bagian.
                      </p>
                    ) : (
                      <div className="flex flex-wrap items-center gap-1.5">
                        {editSectionsList.map((sec) => (
                          <span
                            key={sec}
                            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium bg-white text-slate-800 border border-slate-200 rounded-md"
                          >
                            {sec}
                            <button
                              type="button"
                              onClick={() =>
                                setEditSectionsList((prev) => prev.filter((item) => item !== sec))
                              }
                              className="text-slate-400 hover:text-red-600 cursor-pointer"
                              aria-label={`Hapus bagian ${sec}`}
                            >
                              <X className="w-3 h-3" />
                            </button>
                          </span>
                        ))}
                      </div>
                    )}

                    <div className="flex items-center justify-end gap-2 pt-1">
                      <button
                        type="button"
                        disabled={savingLocSections}
                        onClick={() => {
                          setEditingLocSectionsId(null);
                          setEditSectionsList([]);
                          setEditSectionDraft('');
                        }}
                        className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-md cursor-pointer"
                      >
                        Batal
                      </button>
                      <button
                        type="button"
                        disabled={savingLocSections}
                        onClick={() => void handleSaveLocationSections(loc)}
                        className="px-3.5 py-1.5 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-md disabled:opacity-50 cursor-pointer"
                      >
                        {savingLocSections ? 'Menyimpan...' : 'Simpan Bagian'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </section>

      {/* Admin-Only Account & Branch Access Management */}
      <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Akun Pengguna &amp; Level Akses Cabang ({users.length})
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Anggota tim baru cukup masuk dengan akun Google di halaman login — akun otomatis
              muncul di sini (0 lokasi) agar Admin Pusat dapat menetapkan role &amp; cabang.
            </p>
          </div>
          <ShieldCheck className="w-5 h-5 text-slate-400 shrink-0" />
        </div>

        {!isCentral ? (
          <div className="p-6 space-y-2 text-sm text-slate-700">
            <div className="font-semibold text-slate-900">
              {profile.displayName} ({ROLE_LABELS[profile.role]})
              {profile.email && (
                <span className="ml-2 font-mono text-xs font-normal text-slate-500">
                  {profile.email}
                </span>
              )}
            </div>
            <p className="text-xs text-slate-600">
              Akses lokasi:{' '}
              <strong>
                {(() => {
                  const ids = getUserAllowedLocationIds(profile);
                  if (ids.length === 0) return 'Belum ada akses lokasi (0 lokasi)';
                  return ids
                    .map((id) => {
                      const loc = locations.find((l) => l.id === id);
                      return loc ? `${loc.code} — ${loc.name}` : id;
                    })
                    .join(', ');
                })()}
              </strong>
              . Perubahan level akses atau cabang hanya dapat dilakukan oleh Admin Pusat.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            {userError && (
              <div className="m-4 rounded-lg border border-red-200 bg-red-50 px-4 py-2.5 text-xs font-medium text-red-800">
                {userError}
              </div>
            )}
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/80 text-xs font-semibold text-slate-600">
                  <th className="py-3 px-6">Pengguna &amp; Email</th>
                  <th className="py-3 px-4">Level Akses</th>
                  <th className="py-3 px-4">Akses Lokasi</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4 text-right">Aksi</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {users.map((u) => {
                  const isSelf = u.id === profile.id;
                  const userLocIds = getUserAllowedLocationIds(u).filter((id) =>
                    locations.some((l) => l.id === id)
                  );
                  const isEditingAccess = editingAccessUserId === u.id;
                  return (
                    <tr key={u.id} className="hover:bg-slate-50/70 align-top">
                      <td className="py-3 px-6">
                        <div className="font-medium text-slate-900">
                          {u.displayName} {isSelf ? '(Anda)' : ''}
                        </div>
                        <div className="font-mono text-xs text-slate-500">
                          {u.email || u.id}
                        </div>
                      </td>
                      <td className="py-3 px-4">
                        <select
                          value={u.role}
                          disabled={busyUserId === u.id || isSelf}
                          onChange={(e) => {
                            const nextRole = e.target.value as UserRole;
                            void handleUpdateUser(u.id, {
                              role: nextRole,
                              allowedLocationIds:
                                nextRole === 'central_admin' ? [] : userLocIds,
                            });
                          }}
                          aria-label={`Level akses ${u.id}`}
                          className="px-2.5 py-1.5 text-xs font-medium bg-white border border-slate-200 rounded-lg disabled:bg-slate-50"
                        >
                          <option value="central_admin">Admin Pusat</option>
                          <option value="branch_admin">Admin Cabang</option>
                          <option value="branch_staff">Staf Cabang</option>
                        </select>
                      </td>
                      <td className="py-3 px-4 min-w-[240px]">
                        {u.role === 'central_admin' ? (
                          <span className="text-xs font-medium text-slate-600">Semua Lokasi</span>
                        ) : (
                          <div className="space-y-2">
                            <div className="flex flex-wrap items-center gap-1.5">
                              {userLocIds.length === 0 ? (
                                <span className="text-xs font-medium text-amber-700">
                                  0 Lokasi (Belum ada akses)
                                </span>
                              ) : (
                                userLocIds.map((locId) => {
                                  const loc = locations.find((l) => l.id === locId);
                                  return (
                                    <span
                                      key={locId}
                                      className="inline-flex items-center px-2 py-0.5 text-[11px] font-mono font-semibold bg-blue-50 text-blue-800 border border-blue-200 rounded"
                                      title={loc?.name || locId}
                                    >
                                      {loc ? loc.code : locId}
                                    </span>
                                  );
                                })
                              )}
                              <button
                                type="button"
                                disabled={busyUserId === u.id}
                                onClick={() => {
                                  if (isEditingAccess) {
                                    setEditingAccessUserId(null);
                                    setAccessDraftLocIds([]);
                                  } else {
                                    setEditingAccessUserId(u.id);
                                    setAccessDraftLocIds([...userLocIds]);
                                  }
                                }}
                                className={`inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium border rounded-md transition-colors cursor-pointer ${
                                  isEditingAccess
                                    ? 'bg-slate-900 border-slate-900 text-white'
                                    : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-100'
                                }`}
                              >
                                <MapPin className="w-3 h-3" />
                                {isEditingAccess ? 'Tutup' : 'Atur Lokasi'}
                              </button>
                            </div>

                            {isEditingAccess && (
                              <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 space-y-2.5">
                                <div className="flex items-center justify-between gap-2 text-[11px]">
                                  <span className="font-semibold text-slate-700">
                                    Pilih Lokasi ({accessDraftLocIds.length} dipilih)
                                  </span>
                                  <div className="flex items-center gap-2">
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setAccessDraftLocIds(locations.map((l) => l.id))
                                      }
                                      className="text-blue-700 hover:underline font-medium cursor-pointer"
                                    >
                                      Pilih Semua
                                    </button>
                                    <span className="text-slate-300">·</span>
                                    <button
                                      type="button"
                                      onClick={() => setAccessDraftLocIds([])}
                                      className="text-slate-600 hover:text-red-700 hover:underline font-medium cursor-pointer"
                                    >
                                      Kosongkan (0)
                                    </button>
                                  </div>
                                </div>

                                <div className="space-y-1 max-h-44 overflow-y-auto pr-1">
                                  {locations.map((loc) => {
                                    const checked = accessDraftLocIds.includes(loc.id);
                                    return (
                                      <label
                                        key={loc.id}
                                        className={`flex items-center gap-2 px-2 py-1.5 rounded-md border text-xs cursor-pointer transition-colors ${
                                          checked
                                            ? 'bg-blue-50/70 border-blue-200 text-slate-900'
                                            : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
                                        }`}
                                      >
                                        <input
                                          type="checkbox"
                                          checked={checked}
                                          onChange={() => {
                                            setAccessDraftLocIds((prev) =>
                                              prev.includes(loc.id)
                                                ? prev.filter((id) => id !== loc.id)
                                                : [...prev, loc.id]
                                            );
                                          }}
                                          className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                                        />
                                        <span className="font-mono font-semibold text-blue-700 shrink-0">
                                          {loc.code}
                                        </span>
                                        <span className="truncate">{loc.name}</span>
                                        {!loc.active && (
                                          <span className="text-[10px] text-slate-400 shrink-0">
                                            (Nonaktif)
                                          </span>
                                        )}
                                      </label>
                                    );
                                  })}
                                </div>

                                <div className="flex items-center justify-end gap-1.5 pt-1 border-t border-slate-200">
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setEditingAccessUserId(null);
                                      setAccessDraftLocIds([]);
                                    }}
                                    className="px-2.5 py-1 text-[11px] font-medium text-slate-700 bg-white border border-slate-200 rounded-md cursor-pointer"
                                  >
                                    Batal
                                  </button>
                                  <button
                                    type="button"
                                    disabled={busyUserId === u.id}
                                    onClick={() =>
                                      void handleUpdateUser(u.id, {
                                        allowedLocationIds: accessDraftLocIds,
                                      })
                                    }
                                    className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-md disabled:opacity-50 cursor-pointer"
                                  >
                                    <Check className="w-3 h-3" />
                                    Simpan Akses
                                  </button>
                                </div>
                              </div>
                            )}
                          </div>
                        )}
                      </td>
                      <td className="py-3 px-4 text-xs font-medium">
                        <span className={u.active ? 'text-emerald-700' : 'text-red-600'}>
                          {u.active ? 'Aktif' : 'Nonaktif'}
                        </span>
                      </td>
                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        {!isSelf ? (
                          <button
                            type="button"
                            disabled={busyUserId === u.id}
                            onClick={() => void handleUpdateUser(u.id, { active: !u.active })}
                            className="px-2.5 py-1 text-xs font-medium text-slate-600 border border-slate-200 rounded-md hover:bg-slate-100 cursor-pointer disabled:opacity-50"
                          >
                            {u.active ? 'Nonaktifkan' : 'Aktifkan'}
                          </button>
                        ) : (
                          <span className="text-xs text-slate-400">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Delete Location Confirmation Modal (Admin Pusat Only) */}
      {deleteTargetLoc && isCentral && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/45 flex items-center justify-center p-4"
          onClick={() => !deletingLoc && setDeleteTargetLoc(null)}
        >
          <div
            className="bg-white border border-slate-200 rounded-xl max-w-md w-full shadow-xl overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-red-600" />
                <h3 className="text-sm font-semibold text-slate-900">Hapus Lokasi</h3>
              </div>
              <button
                type="button"
                onClick={() => !deletingLoc && setDeleteTargetLoc(null)}
                className="p-1 text-slate-400 hover:text-slate-700 rounded-md"
                aria-label="Tutup"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4">
              <div className="text-sm text-slate-700">
                Anda akan menghapus lokasi{' '}
                <strong className="text-slate-900">
                  [{deleteTargetLoc.code}] {deleteTargetLoc.name}
                </strong>
                .
              </div>

              <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-3 text-xs text-red-800 space-y-1">
                <p className="font-semibold">
                  Stok lokasi ({(unitTotalsByLocation.get(deleteTargetLoc.id) ?? 0).toLocaleString('id-ID')}{' '}
                  unit) dan sesi opname di lokasi ini akan ikut terhapus permanen.
                </p>
                <p className="text-red-700">
                  Data Master Barang dan stok di lokasi lain tetap aman.
                  {users.filter(
                    (u) =>
                      u.role !== 'central_admin' &&
                      getUserAllowedLocationIds(u).includes(deleteTargetLoc.id)
                  ).length > 0 &&
                    ` Akses lokasi ini akan otomatis dicabut dari akun terkait.`}
                </p>
              </div>

              {deleteLocError && (
                <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs font-medium text-red-700">
                  {deleteLocError}
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={deletingLoc}
                  onClick={() => setDeleteTargetLoc(null)}
                  className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg"
                >
                  Batal
                </button>
                <button
                  type="button"
                  disabled={deletingLoc}
                  onClick={() => void handleConfirmDeleteLocation()}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-red-600 hover:bg-red-700 rounded-lg disabled:opacity-50"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  {deletingLoc ? 'Menghapus...' : 'Hapus Lokasi Permanen'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
