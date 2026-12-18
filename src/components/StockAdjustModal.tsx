import React, { useMemo, useRef, useState } from 'react';
import { ArrowRight, CheckCircle2, Layers, X } from 'lucide-react';
import {
  SCHEMA_LIMITS,
  canUserAccessLocation,
  computeSaldoAkhir,
  type InventoryItem,
  type LocationDoc,
  type MutationType,
  type StockLedger,
  type StockMutation,
  type UserProfile,
} from '../types';
import { mutateOrQueue } from '../lib/apiClient';
import { ItemPhoto } from './ItemPhoto';

interface StockAdjustModalProps {
  item: InventoryItem;
  locations: LocationDoc[];
  defaultLocationId?: string;
  ledgerByKey: Map<string, StockLedger>;
  mutations?: StockMutation[];
  profile: UserProfile;
  onClose: () => void;
  onSaved: (message: string) => void;
}

type AdjustMode = Extract<
  MutationType,
  | 'stock_in'
  | 'bt_retur'
  | 'costing_pecah'
  | 'costing_rusak'
  | 'costing_pemakaian'
  | 'costing_lainnya'
  | 'opname'
>;

const ADJUST_OPTIONS: { id: AdjustMode; label: string; group: string }[] = [
  { id: 'stock_in', label: 'Barang Masuk (+)', group: 'Masuk' },
  { id: 'opname', label: 'Opname Fisik (=)', group: 'Opname' },
  { id: 'bt_retur', label: 'BT Retur (-)', group: 'Retur' },
  { id: 'costing_pecah', label: 'Costing · Pecah (-)', group: 'Costing' },
  { id: 'costing_rusak', label: 'Costing · Rusak (-)', group: 'Costing' },
  { id: 'costing_pemakaian', label: 'Costing · Pemakaian (-)', group: 'Costing' },
  { id: 'costing_lainnya', label: 'Costing · Lainnya (-)', group: 'Costing' },
];

const SECTION_TAG_RE = /^\[Bagian:\s*([^\]]+)\]/i;

function extractSectionFromNotes(notes?: string): string {
  if (!notes) return '';
  const m = SECTION_TAG_RE.exec(notes.trim());
  return m ? m[1].trim() : '';
}

export const StockAdjustModal: React.FC<StockAdjustModalProps> = ({
  item,
  locations,
  defaultLocationId,
  ledgerByKey,
  mutations = [],
  profile,
  onClose,
  onSaved,
}) => {
  const manageableLocations = useMemo(
    () => locations.filter((loc) => loc.active && canUserAccessLocation(profile, loc.id)),
    [locations, profile]
  );

  const initialLocId =
    (defaultLocationId && manageableLocations.some((l) => l.id === defaultLocationId)
      ? defaultLocationId
      : manageableLocations[0]?.id) || '';

  const submitLockRef = useRef(false);
  const [locationId, setLocationId] = useState(initialLocId);
  const [selectedSection, setSelectedSection] = useState('');
  const [skipSectionConfirm, setSkipSectionConfirm] = useState(false);
  const [promptSectionPick, setPromptSectionPick] = useState(false);
  const [mode, setMode] = useState<AdjustMode>('stock_in');
  const [amount, setAmount] = useState('');
  const [referenceCode, setReferenceCode] = useState('');
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedLocation = useMemo(
    () => manageableLocations.find((l) => l.id === locationId) || null,
    [manageableLocations, locationId]
  );
  const locationSections = selectedLocation?.sections || [];
  const activeSection =
    selectedSection && locationSections.includes(selectedSection) ? selectedSection : '';

  // Aggregate previously recorded section mutations for this item at this location
  const sectionHistory = useMemo(() => {
    const totals = new Map<string, { netDelta: number; count: number }>();
    for (const m of mutations) {
      if (m.kodeStok !== item.kodeStok || m.locationId !== locationId) continue;
      const sec = extractSectionFromNotes(m.notes);
      if (!sec) continue;
      const cur = totals.get(sec) || { netDelta: 0, count: 0 };
      cur.netDelta += m.delta;
      cur.count += 1;
      totals.set(sec, cur);
    }
    return totals;
  }, [mutations, item.kodeStok, locationId]);

  const ledger = ledgerByKey.get(`${item.kodeStok}__${locationId}`);
  const currentSaldo = computeSaldoAkhir(ledger);
  const currentFisik = ledger?.fisik ?? 0;
  const parsedAmount = /^\d+$/.test(amount.trim()) ? Number.parseInt(amount.trim(), 10) : NaN;
  const safeParsedAmount = Number.isFinite(parsedAmount) ? parsedAmount : 0;
  const hasTypedAmount = amount.trim().length > 0 && Number.isFinite(parsedAmount);

  const isSubtractMode = mode !== 'stock_in' && mode !== 'opname';
  const actionSummaryLabel =
    mode === 'stock_in'
      ? `+${safeParsedAmount.toLocaleString('id-ID')} ${item.unit}`
      : mode === 'opname'
        ? `=${safeParsedAmount.toLocaleString('id-ID')} ${item.unit}`
        : `-${safeParsedAmount.toLocaleString('id-ID')} ${item.unit}`;

  const projectedValue = useMemo(() => {
    if (!amount.trim()) return mode === 'opname' ? currentFisik : currentSaldo;
    if (mode === 'stock_in') return currentSaldo + safeParsedAmount;
    if (mode === 'opname') return safeParsedAmount;
    return currentSaldo - safeParsedAmount;
  }, [amount, currentFisik, currentSaldo, mode, safeParsedAmount]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitLockRef.current) return;
    setError(null);
    if (!locationId) {
      setError('Tidak ada lokasi cabang yang dapat diakses akun Anda.');
      return;
    }
    if (!Number.isInteger(parsedAmount)) {
      setError('Masukkan jumlah stok berupa bilangan bulat yang valid.');
      return;
    }
    if (mode === 'opname') {
      if (parsedAmount < 0 || parsedAmount > SCHEMA_LIMITS.maxQty) {
        setError(
          `Jumlah fisik harus antara 0 hingga ${SCHEMA_LIMITS.maxQty.toLocaleString('id-ID')}.`
        );
        return;
      }
    } else if (parsedAmount <= 0 || parsedAmount > SCHEMA_LIMITS.maxQty) {
      setError(
        `Jumlah mutasi harus antara 1 hingga ${SCHEMA_LIMITS.maxQty.toLocaleString('id-ID')}.`
      );
      return;
    }
    if (mode === 'stock_in' && currentSaldo + parsedAmount > SCHEMA_LIMITS.maxQty) {
      setError('Total stok melebihi batas maksimum sistem.');
      return;
    }
    if (mode !== 'stock_in' && mode !== 'opname' && currentSaldo - parsedAmount < 0) {
      setError('Pengurangan melebihi saldo stok yang tersedia.');
      return;
    }

    // If this location has configured sections (e.g. Lantai 1, Lantai 2) and user hasn't picked one yet,
    // prompt them to pick the section right inline (with optional skip).
    if (locationSections.length > 0 && !activeSection && !skipSectionConfirm) {
      setPromptSectionPick(true);
      return;
    }

    submitLockRef.current = true;
    setSubmitting(true);
    try {
      const trimmedNotes = notes.trim();
      const finalNotes = (
        activeSection
          ? trimmedNotes
            ? `[Bagian: ${activeSection}] ${trimmedNotes}`
            : `[Bagian: ${activeSection}]`
          : trimmedNotes
      ).slice(0, SCHEMA_LIMITS.notesMax);

      const res = await mutateOrQueue({
        method: 'POST',
        endpoint: '/api/stock/adjust',
        body: {
          kodeStok: item.kodeStok,
          locationId,
          mode,
          amount: parsedAmount,
          referenceCode: referenceCode.trim(),
          notes: finalNotes,
        },
        label: `Input stok ${item.kodeStok}${activeSection ? ` (${activeSection})` : ''}`,
      });

      const locName = locations.find((l) => l.id === locationId)?.code || locationId;
      const sectionSuffix = activeSection ? ` · ${activeSection}` : '';
      onSaved(
        res.queuedOffline
          ? `Mutasi ${item.kodeStok} (${locName}${sectionSuffix}) disimpan ke antrean offline.`
          : `Stok ${item.kodeStok} di ${locName}${sectionSuffix} berhasil diperbarui.`
      );
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memperbarui stok.');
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
        aria-label="Input Stok, Costing & Opname"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-lg max-h-[90vh] bg-white border border-slate-200 rounded-xl shadow-xl flex flex-col overflow-hidden"
      >
        <div className="flex items-center justify-between gap-3 px-5 sm:px-6 py-4 border-b border-slate-200 shrink-0">
          <h2 className="text-base font-semibold text-slate-900">
            Input Stok, Costing &amp; Opname
          </h2>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="p-2 text-slate-400 hover:text-slate-700 rounded-lg hover:bg-slate-100 cursor-pointer disabled:opacity-50"
            aria-label="Tutup"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="flex flex-col flex-1 min-h-0">
          <div className="p-5 sm:p-6 space-y-5 overflow-y-auto flex-1">
            <div className="flex items-center gap-3.5 pb-4 border-b border-slate-100">
              <ItemPhoto
                photoUrl={item.photoUrl}
                alt={item.name}
                sku={item.kodeStok}
                className="w-16 h-12 rounded-lg shrink-0"
              />
              <div className="min-w-0">
                <div className="font-mono text-xs font-semibold text-blue-700">
                  {item.kodeStok}
                </div>
                <div className="text-sm font-semibold text-slate-900 truncate">{item.name}</div>
                <div className="text-xs text-slate-500 mt-0.5">
                  {item.category} · Satuan {item.unit}
                </div>
              </div>
            </div>

            {error && (
              <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-xs font-medium text-red-800">
                {error}
              </div>
            )}

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1.5">
                Lokasi Penyimpanan
              </label>
              {manageableLocations.length === 0 ? (
                <div className="rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-800">
                  Akun Anda belum memiliki akses ke lokasi mana pun (0 lokasi). Hubungi Admin Pusat.
                </div>
              ) : (
                <select
                  value={locationId}
                  onChange={(e) => {
                    setLocationId(e.target.value);
                    setSelectedSection('');
                    setPromptSectionPick(false);
                    setSkipSectionConfirm(false);
                  }}
                  disabled={manageableLocations.length <= 1}
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-200 rounded-lg disabled:bg-slate-50"
                >
                  {manageableLocations.map((loc) => {
                    const l = ledgerByKey.get(`${item.kodeStok}__${loc.id}`);
                    const secCount = loc.sections?.length || 0;
                    return (
                      <option key={loc.id} value={loc.id}>
                        {loc.code} — {loc.name} (Saldo: {computeSaldoAkhir(l)} | Fisik:{' '}
                        {l?.fisik ?? 0}
                        {secCount > 0 ? ` · ${secCount} bagian` : ''})
                      </option>
                    );
                  })}
                </select>
              )}
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1.5">
                Kolom Pencatatan Daftar Inventory
              </label>
              <select
                value={mode}
                onChange={(e) => setMode(e.target.value as AdjustMode)}
                className="w-full px-3 py-2 text-sm bg-white border border-slate-200 rounded-lg"
              >
                {ADJUST_OPTIONS.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 items-end">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1.5">
                  {mode === 'opname'
                    ? `Jumlah Fisik Aktual (${item.unit})`
                    : `Jumlah (${item.unit})`}
                </label>
                <input
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  required
                  value={amount}
                  onChange={(e) => {
                    const digits = e.target.value.replace(/[^0-9]/g, '').slice(0, 8);
                    setAmount(digits);
                  }}
                  onWheel={(e) => e.currentTarget.blur()}
                  placeholder="0"
                  className="w-full px-3 py-2 text-base font-mono tabular-nums font-medium border border-slate-200 rounded-lg"
                />
              </div>

              <div className="px-3.5 py-2 rounded-lg bg-slate-50 border border-slate-200 flex items-center justify-between">
                <div>
                  <div className="text-[11px] text-slate-500">
                    {mode === 'opname' ? 'Fisik Sebelum' : 'Saldo Akhir'}
                  </div>
                  <div className="text-sm font-mono tabular-nums font-semibold text-slate-900">
                    {mode === 'opname' ? currentFisik : currentSaldo}
                  </div>
                </div>
                <ArrowRight className="w-4 h-4 text-slate-400" />
                <div className="text-right">
                  <div className="text-[11px] text-slate-500">
                    {mode === 'opname' ? 'Fisik Baru' : 'Saldo Baru'}
                  </div>
                  <div
                    className={`text-sm font-mono tabular-nums font-semibold ${
                      projectedValue < 0 ? 'text-red-600' : 'text-slate-900'
                    }`}
                  >
                    {projectedValue} {item.unit}
                  </div>
                </div>
              </div>
            </div>

            {/* Section / Floor Picker — surfaces prominently when adding/subtracting stock */}
            {locationSections.length > 0 && (
              <div
                className={`rounded-xl border p-3.5 space-y-2.5 transition-colors ${
                  promptSectionPick && !activeSection
                    ? 'border-amber-400 bg-amber-50/70'
                    : hasTypedAmount
                      ? isSubtractMode
                        ? 'border-red-200 bg-red-50/40'
                        : 'border-blue-200 bg-blue-50/40'
                      : 'border-slate-200 bg-slate-50/60'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <label className="flex items-center gap-1.5 text-xs font-semibold text-slate-800">
                    <Layers
                      className={`w-3.5 h-3.5 ${
                        isSubtractMode && hasTypedAmount ? 'text-red-600' : 'text-blue-600'
                      }`}
                    />
                    {hasTypedAmount
                      ? `Pilih Bagian / Lantai untuk ${actionSummaryLabel}`
                      : `Bagian / Lantai di ${selectedLocation?.code || 'Lokasi Ini'}`}
                  </label>
                  {activeSection ? (
                    <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700">
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      {activeSection}
                    </span>
                  ) : (
                    <span className="text-[11px] text-slate-500">
                      {locationSections.length} bagian tersedia
                    </span>
                  )}
                </div>

                {promptSectionPick && !activeSection && (
                  <p className="text-[11px] font-medium text-amber-800">
                    Pilih bagian/lantai tempat stok {isSubtractMode ? 'dikurangi' : 'ditambahkan'}{' '}
                    di bawah ini, atau lanjutkan tanpa bagian.
                  </p>
                )}

                <div className="flex flex-wrap gap-1.5">
                  {locationSections.map((sec) => {
                    const isSelected = activeSection === sec;
                    const hist = sectionHistory.get(sec);
                    return (
                      <button
                        key={sec}
                        type="button"
                        onClick={() => {
                          setSelectedSection(isSelected ? '' : sec);
                          setPromptSectionPick(false);
                          setSkipSectionConfirm(false);
                        }}
                        className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-lg border transition-colors cursor-pointer ${
                          isSelected
                            ? isSubtractMode
                              ? 'bg-red-600 border-red-600 text-white'
                              : 'bg-blue-600 border-blue-600 text-white'
                            : 'bg-white border-slate-200 text-slate-700 hover:border-blue-400 hover:bg-blue-50/50'
                        }`}
                      >
                        <span>{sec}</span>
                        {hist && (
                          <span
                            className={`font-mono text-[10px] px-1.5 py-0.5 rounded ${
                              isSelected
                                ? 'bg-white/20 text-white'
                                : 'bg-slate-100 text-slate-600'
                            }`}
                            title={`${hist.count}× mutasi tercatat di ${sec}`}
                          >
                            {hist.netDelta > 0 ? `+${hist.netDelta}` : hist.netDelta}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>

                {sectionHistory.size > 0 && (
                  <div className="pt-2 border-t border-slate-200/70 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-600">
                    <span className="font-medium text-slate-500">Riwayat bagian tercatat:</span>
                    {Array.from(sectionHistory.entries()).map(([sec, info]) => (
                      <span key={sec} className="inline-flex items-center gap-1">
                        <span className="font-medium text-slate-800">{sec}</span>
                        <span
                          className={`font-mono font-semibold ${
                            info.netDelta < 0
                              ? 'text-red-600'
                              : info.netDelta > 0
                                ? 'text-emerald-700'
                                : 'text-slate-600'
                          }`}
                        >
                          {info.netDelta > 0 ? `+${info.netDelta}` : info.netDelta}
                        </span>
                      </span>
                    ))}
                  </div>
                )}

                {promptSectionPick && !activeSection && (
                  <div className="pt-1 flex justify-end">
                    <button
                      type="button"
                      onClick={() => {
                        setSkipSectionConfirm(true);
                        setPromptSectionPick(false);
                      }}
                      className="text-[11px] font-medium text-slate-600 hover:text-slate-900 underline underline-offset-2 cursor-pointer"
                    >
                      Lanjut simpan tanpa bagian
                    </button>
                  </div>
                )}
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1.5">
                  No. Referensi (Opsional)
                </label>
                <input
                  type="text"
                  value={referenceCode}
                  onChange={(e) => setReferenceCode(e.target.value)}
                  maxLength={SCHEMA_LIMITS.referenceCodeMax}
                  placeholder="Misal: PO-001 / OPN-12"
                  className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1.5">Catatan</label>
                <input
                  type="text"
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  maxLength={SCHEMA_LIMITS.notesMax}
                  placeholder="Keterangan mutasi..."
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                />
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
              disabled={submitting || !locationId || projectedValue < 0 || amount === ''}
              className="px-4 py-2 text-sm font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-50 cursor-pointer whitespace-nowrap"
            >
              {submitting ? 'Menyimpan...' : 'Simpan Pencatatan'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
