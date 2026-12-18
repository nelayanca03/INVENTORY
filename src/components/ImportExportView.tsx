import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Download,
  FileSpreadsheet,
  Layers,
  MapPin,
  Trash2,
  Upload,
} from 'lucide-react';
import {
  canUserAccessLocation,
  type InventoryItem,
  type LocationDoc,
  type ParsedImportRow,
  type StockLedger,
  type StockMutation,
  type StockTransfer,
  type UserProfile,
} from '../types';
import {
  downloadImportTemplate,
  downloadMasterImportTemplate,
  exportDaftarInventoryReport,
  exportMutationsReport,
  exportOpnameTemplateFormat,
  exportTransfersReport,
  parseInventoryFile,
} from '../lib/excelUtils';
import { mutateOrQueue } from '../lib/apiClient';

interface ImportExportViewProps {
  items: InventoryItem[];
  locations: LocationDoc[];
  ledgerByKey: Map<string, StockLedger>;
  mutations: StockMutation[];
  transfers: StockTransfer[];
  profile: UserProfile;
  defaultImportTarget?: 'location' | 'master';
  onImportComplete: (message: string) => void;
  onOpenDeleteData: (locationId?: string) => void;
}

export const ImportExportView: React.FC<ImportExportViewProps> = ({
  items,
  locations,
  ledgerByKey,
  mutations,
  transfers,
  profile,
  defaultImportTarget = 'location',
  onImportComplete,
  onOpenDeleteData,
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const submitLockRef = useRef(false);
  const canImportMaster = profile.role !== 'branch_staff';

  const manageableLocations = useMemo(
    () => locations.filter((l) => l.active && canUserAccessLocation(profile, l.id)),
    [locations, profile]
  );

  const [importTarget, setImportTarget] = useState<'location' | 'master'>(
    defaultImportTarget === 'master' && canImportMaster ? 'master' : 'location'
  );
  const [targetLocationId, setTargetLocationId] = useState(manageableLocations[0]?.id || '');
  const [exportLocationId, setExportLocationId] = useState(manageableLocations[0]?.id || 'all');
  const [importMode, setImportMode] = useState<'set' | 'add'>('set');
  const [fileName, setFileName] = useState('');
  const [parsedRows, setParsedRows] = useState<ParsedImportRow[]>([]);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (defaultImportTarget === 'master' && canImportMaster) {
      setImportTarget('master');
    } else if (defaultImportTarget === 'location') {
      setImportTarget('location');
    }
  }, [defaultImportTarget, canImportMaster]);

  const locationById = useMemo(() => new Map(locations.map((l) => [l.id, l])), [locations]);
  const existingCodes = useMemo(() => new Set(items.map((i) => i.kodeStok)), [items]);

  const validRowCount = parsedRows.filter((r) => !r.error).length;
  const invalidRowCount = parsedRows.filter((r) => Boolean(r.error)).length;

  const handleFileSelected = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    setFileName(file.name);
    try {
      const rows = await parseInventoryFile(file);
      setParsedRows(rows);
    } catch (err) {
      setParsedRows([]);
      setError(err instanceof Error ? err.message : 'Gagal membaca file Excel/CSV.');
    }
  };

  const handleRunImport = async () => {
    if (submitLockRef.current || validRowCount === 0) return;
    submitLockRef.current = true;

    setError(null);
    setImporting(true);
    try {
      const validRows = parsedRows.filter((r) => !r.error);

      if (importTarget === 'master') {
        const res = await mutateOrQueue<{
          createdCount: number;
          updatedCount: number;
          skippedCount: number;
          totalMaster: number;
        }>({
          method: 'POST',
          endpoint: '/api/import/master',
          body: {
            rows: validRows.map((r) => ({
              productCode: r.productCode,
              productName: r.productName,
              category: r.category,
              subCategory: r.subCategory,
              unit: r.unit,
              unitPrice: r.unitPrice,
            })),
          },
          label: `Import Master ${validRows.length} baris`,
        });

        setParsedRows([]);
        setFileName('');
        if (fileInputRef.current) fileInputRef.current.value = '';

        onImportComplete(
          res.queuedOffline
            ? `${validRows.length} baris Import Master disimpan ke antrean offline.`
            : `Import Master selesai: ${res.data?.createdCount ?? 0} barang baru, ${res.data?.updatedCount ?? 0} diperbarui (total Master unik: ${res.data?.totalMaster ?? items.length}).`
        );
      } else {
        const locId = targetLocationId || manageableLocations[0]?.id;
        if (!locId) {
          setError('Pilih lokasi tujuan import.');
          return;
        }

        const res = await mutateOrQueue<{
          importedCount: number;
          skippedCount: number;
          duplicateCount?: number;
        }>({
          method: 'POST',
          endpoint: '/api/import',
          body: {
            locationId: locId,
            mode: importMode,
            rows: validRows.map((r) => ({
              productCode: r.productCode,
              productName: r.productName,
              category: r.category,
              subCategory: r.subCategory,
              unit: r.unit,
              opnameQty: r.opnameQty,
              unitPrice: r.unitPrice,
            })),
          },
          label: `Import ${validRows.length} baris`,
        });

        setParsedRows([]);
        setFileName('');
        if (fileInputRef.current) fileInputRef.current.value = '';

        const locLabel = locationById.get(locId)?.code || locId;
        const dupSuffix =
          res.data?.duplicateCount && res.data.duplicateCount > 0
            ? ` (${res.data.duplicateCount} baris duplikat dilewati)`
            : '';
        onImportComplete(
          res.queuedOffline
            ? `${validRows.length} baris import (${locLabel}) disimpan ke antrean offline.`
            : `${res.data?.importedCount ?? validRows.length} baris berhasil diimpor ke ${locLabel} berdasarkan Product Code${dupSuffix}.`
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal mengimpor data.');
    } finally {
      submitLockRef.current = false;
      setImporting(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 xl:grid-cols-[1.4fr_1fr] gap-6 items-start">
        {/* Upload & Import Section (Location Stock OR Master Barang) */}
        <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
          {/* Import Mode Tabs: Stok Lokasi vs Master Barang */}
          <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-slate-100">
            <div className="inline-flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
              <button
                type="button"
                onClick={() => {
                  setImportTarget('location');
                  setError(null);
                }}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-md transition-colors whitespace-nowrap ${
                  importTarget === 'location'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <MapPin className="w-3.5 h-3.5 text-blue-600" />
                Import Stok Lokasi
              </button>
              {canImportMaster && (
                <button
                  type="button"
                  onClick={() => {
                    setImportTarget('master');
                    setError(null);
                  }}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-md transition-colors whitespace-nowrap ${
                    importTarget === 'master'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <Layers className="w-3.5 h-3.5 text-blue-600" />
                  Import Master Barang
                </button>
              )}
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() =>
                  importTarget === 'master'
                    ? downloadMasterImportTemplate('xlsx')
                    : downloadImportTemplate('xlsx')
                }
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 whitespace-nowrap"
              >
                <Download className="w-3.5 h-3.5" />
                {importTarget === 'master' ? 'Template Master .xlsx' : 'Template .xlsx'}
              </button>
              <button
                type="button"
                onClick={() =>
                  importTarget === 'master'
                    ? downloadMasterImportTemplate('csv')
                    : downloadImportTemplate('csv')
                }
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 whitespace-nowrap"
              >
                .csv
              </button>
            </div>
          </div>

          <div>
            <h2 className="text-base font-semibold text-slate-900">
              {importTarget === 'master'
                ? 'Upload & Import Master Barang (Semua Lokasi)'
                : 'Upload & Import Opname Stok per Lokasi (Excel / CSV)'}
            </h2>
            <p className="text-xs text-slate-500 mt-1">
              {importTarget === 'master' ? (
                <>
                  Mendaftarkan atau memperbarui daftar barang ke <strong>Master Barang</strong>{' '}
                  berdasarkan <strong>Product Code (Kode Stok)</strong> tanpa mengubah stok
                  masing-masing lokasi. Kode yang sama dihitung 1 item.
                </>
              ) : (
                <>
                  Format kolom:{' '}
                  <span className="font-mono text-slate-700">
                    No · Product Name · Product Code · Category · Sub Category · Unit · Opname Qty
                  </span>
                  . Stok diterapkan khusus ke lokasi terpilih dan otomatis tergabung di Master.
                </>
              )}
            </p>
          </div>

          {importTarget === 'location' ? (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div className="min-w-0">
                <label className="block text-xs font-medium text-slate-700 mb-1.5">
                  Lokasi Tujuan Import
                </label>
                <select
                  value={targetLocationId}
                  onChange={(e) => setTargetLocationId(e.target.value)}
                  disabled={manageableLocations.length <= 1}
                  className="w-full px-3 py-2 text-xs bg-white border border-slate-200 rounded-lg text-slate-800 disabled:bg-slate-50"
                >
                  {manageableLocations.map((loc) => (
                    <option key={loc.id} value={loc.id}>
                      {loc.code} — {loc.name}
                    </option>
                  ))}
                </select>
              </div>

              <div className="min-w-0">
                <label className="block text-xs font-medium text-slate-700 mb-1.5">
                  Mode Penerapan Opname Qty
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-1 p-1 bg-slate-100 rounded-lg">
                  <button
                    type="button"
                    onClick={() => setImportMode('set')}
                    className={`px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                      importMode === 'set'
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Atur Opname Qty (=)
                  </button>
                  <button
                    type="button"
                    onClick={() => setImportMode('add')}
                    className={`px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                      importMode === 'add'
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Tambah Barang Masuk (+)
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <div className="rounded-lg bg-blue-50/70 border border-blue-200 px-4 py-3 text-xs text-blue-900">
              <strong>Mode Import Master:</strong> Anda bisa menggunakan Template Master maupun file
              Excel Opname yang sudah ada — kolom <span className="font-mono">Opname Qty</span>{' '}
              tidak akan mengubah stok di lokasi mana pun, dan foto master yang sudah terpasang
              tetap dipertahankan.
            </div>
          )}

          <div>
            <input
              ref={fileInputRef}
              type="file"
              accept=".xlsx,.xls,.csv"
              onChange={(e) => void handleFileSelected(e.target.files?.[0])}
              className="hidden"
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                void handleFileSelected(e.dataTransfer.files?.[0]);
              }}
              className="w-full border border-dashed border-slate-300 rounded-xl p-8 text-center hover:border-blue-500 hover:bg-blue-50/30 transition-colors"
            >
              <Upload className="w-6 h-6 text-slate-400 mx-auto" />
              <div className="mt-2.5 text-sm font-medium text-slate-900">
                {fileName ||
                  (importTarget === 'master'
                    ? 'Pilih atau seret file Excel Master (.xlsx) / CSV ke sini'
                    : 'Pilih atau seret file Excel (.xlsx) / CSV ke sini')}
              </div>
              <div className="mt-1 text-xs text-slate-500">
                {importTarget === 'master'
                  ? 'No · Product Name · Product Code · Category · Sub Category · Unit'
                  : 'No · Product Name · Product Code · Category · Sub Category · Unit · Opname Qty'}
              </div>
            </button>
          </div>

          {error && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-xs font-medium text-red-800">
              {error}
            </div>
          )}

          {parsedRows.length > 0 && (
            <div className="space-y-3 pt-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs text-slate-700 font-medium">
                  Pratinjau Import:{' '}
                  <span className="font-mono text-emerald-700">{validRowCount} valid</span>
                  {invalidRowCount > 0 && (
                    <>
                      {' · '}
                      <span className="font-mono text-red-700">{invalidRowCount} bermasalah</span>
                    </>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setParsedRows([]);
                      setFileName('');
                    }}
                    className="px-3 py-1.5 text-xs font-medium text-slate-600 hover:text-slate-900"
                  >
                    Bersihkan
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleRunImport()}
                    disabled={importing || validRowCount === 0}
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-50"
                  >
                    <FileSpreadsheet className="w-3.5 h-3.5" />
                    {importing
                      ? 'Mengimpor...'
                      : importTarget === 'master'
                        ? `Impor ${validRowCount} Barang ke Master`
                        : `Impor ${validRowCount} Baris Valid`}
                  </button>
                </div>
              </div>

              {invalidRowCount > 0 && (
                <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-2.5 text-xs text-amber-900">
                  <strong>Proteksi Anti-Dobel:</strong> Ditemukan{' '}
                  <span className="font-mono font-semibold">{invalidRowCount}</span> baris
                  bermasalah atau memiliki <strong>Kode Stok duplikat</strong> dalam file ini. Baris
                  bertanda merah otomatis diblokir agar tidak menambah stok secara ganda.
                </div>
              )}

              <div className="border border-slate-200 rounded-lg overflow-x-auto max-h-80">
                <table className="w-full text-left border-collapse text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 sticky top-0">
                    <tr className="text-slate-700 font-semibold">
                      <th className="py-2 px-2.5 text-center">No</th>
                      <th className="py-2 px-3">Product Name</th>
                      <th className="py-2 px-3">Product Code</th>
                      <th className="py-2 px-3">Category</th>
                      <th className="py-2 px-3">Sub Category</th>
                      <th className="py-2 px-2.5">Unit</th>
                      <th className="py-2 px-3 text-right">Opname Qty</th>
                      <th className="py-2 px-3">Validasi</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {parsedRows.map((row) => (
                      <tr key={row.rowNumber} className={row.error ? 'bg-red-50/50' : ''}>
                        <td className="py-2 px-2.5 text-center font-mono text-slate-500">
                          {row.no}
                        </td>
                        <td className="py-2 px-3 text-slate-900">{row.productName || '—'}</td>
                        <td className="py-2 px-3 font-mono font-semibold text-blue-700">
                          {row.productCode || '—'}
                        </td>
                        <td className="py-2 px-3 text-slate-700">{row.category}</td>
                        <td className="py-2 px-3 text-slate-700">{row.subCategory}</td>
                        <td className="py-2 px-2.5 font-mono text-slate-700">{row.unit}</td>
                        <td className="py-2 px-3 text-right font-mono tabular-nums font-semibold text-slate-900">
                          {row.opnameQty}
                        </td>
                        <td className="py-2 px-3 whitespace-nowrap">
                          {row.error ? (
                            <span className="inline-flex items-center gap-1 text-red-700">
                              <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                              {row.error}
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-emerald-700">
                              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                              {existingCodes.has(row.productCode) ? 'Perbarui Kode Stok' : 'Kode Baru'}
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </section>

        {/* Export Center Section */}
        <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
          <div>
            <h2 className="text-base font-semibold text-slate-900">Eksport Laporan &amp; Data</h2>
            <p className="text-xs text-slate-500 mt-1">
              Unduh data stok sesuai template Opname atau laporan Daftar Inventory lengkap.
            </p>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1.5">
              Cakupan Lokasi Eksport
            </label>
            <select
              value={exportLocationId}
              onChange={(e) => setExportLocationId(e.target.value)}
              className="w-full px-3 py-2 text-xs bg-white border border-slate-200 rounded-lg text-slate-800"
            >
              <option value="all">Semua Lokasi (Gabungan)</option>
              {locations
                .filter((l) => l.active)
                .map((loc) => (
                  <option key={loc.id} value={loc.id}>
                    {loc.code} — {loc.name}
                  </option>
                ))}
            </select>
          </div>

          <div className="divide-y divide-slate-100 border-t border-slate-100">
            <div className="py-4 flex items-center justify-between gap-4">
              <div>
                <div className="text-sm font-semibold text-slate-900">
                  Format Opname (Product Code)
                </div>
                <div className="text-xs text-slate-500 mt-0.5">
                  No · Product Name · Product Code · Category · Sub Category · Unit · Opname Qty
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() =>
                    exportOpnameTemplateFormat(items, ledgerByKey, exportLocationId, locations, 'xlsx')
                  }
                  disabled={items.length === 0}
                  className="px-3 py-1.5 text-xs font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-50"
                >
                  .xlsx
                </button>
                <button
                  type="button"
                  onClick={() =>
                    exportOpnameTemplateFormat(items, ledgerByKey, exportLocationId, locations, 'csv')
                  }
                  disabled={items.length === 0}
                  className="px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-200 rounded-lg hover:bg-slate-50 disabled:opacity-50"
                >
                  .csv
                </button>
              </div>
            </div>

            <div className="py-4 flex items-center justify-between gap-4">
              <div>
                <div className="text-sm font-semibold text-slate-900">
                  Laporan Daftar Inventory (Sebelum &amp; Sesudah)
                </div>
                <div className="text-xs text-slate-500 mt-0.5">
                  No · Kode Stok · Nama Item · Fisik Awal · Fisik Setelah Pengecekan · Selisih
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() =>
                    exportDaftarInventoryReport(items, ledgerByKey, exportLocationId, locations, 'xlsx')
                  }
                  disabled={items.length === 0}
                  className="px-3 py-1.5 text-xs font-medium text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50"
                >
                  .xlsx
                </button>
                <button
                  type="button"
                  onClick={() =>
                    exportDaftarInventoryReport(items, ledgerByKey, exportLocationId, locations, 'csv')
                  }
                  disabled={items.length === 0}
                  className="px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-200 rounded-lg hover:bg-slate-50 disabled:opacity-50"
                >
                  .csv
                </button>
              </div>
            </div>

            <div className="py-4 flex items-center justify-between gap-4">
              <div>
                <div className="text-sm font-semibold text-slate-900">Laporan Mutasi Stok</div>
                <div className="text-xs text-slate-500 mt-0.5">{mutations.length} entri audit</div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => exportMutationsReport(mutations, locationById, 'xlsx')}
                  disabled={mutations.length === 0}
                  className="px-3 py-1.5 text-xs font-medium text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50"
                >
                  .xlsx
                </button>
                <button
                  type="button"
                  onClick={() => exportMutationsReport(mutations, locationById, 'csv')}
                  disabled={mutations.length === 0}
                  className="px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-200 rounded-lg hover:bg-slate-50 disabled:opacity-50"
                >
                  .csv
                </button>
              </div>
            </div>

            <div className="py-4 flex items-center justify-between gap-4">
              <div>
                <div className="text-sm font-semibold text-slate-900">
                  Riwayat Transfer Antar Lokasi
                </div>
                <div className="text-xs text-slate-500 mt-0.5">{transfers.length} catatan</div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => exportTransfersReport(transfers, locationById, 'xlsx')}
                  disabled={transfers.length === 0}
                  className="px-3 py-1.5 text-xs font-medium text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50"
                >
                  .xlsx
                </button>
                <button
                  type="button"
                  onClick={() => exportTransfersReport(transfers, locationById, 'csv')}
                  disabled={transfers.length === 0}
                  className="px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-200 rounded-lg hover:bg-slate-50 disabled:opacity-50"
                >
                  .csv
                </button>
              </div>
            </div>

            {profile.role !== 'branch_staff' && (
              <div className="pt-5 flex items-center justify-between gap-4">
                <div>
                  <div className="text-sm font-semibold text-red-700">
                    Hapus Data Inventory per Lokasi
                  </div>
                  <div className="text-xs text-slate-500 mt-0.5">
                    Pilih lokasi tertentu atau reset seluruh data &amp; Master
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    onOpenDeleteData(exportLocationId !== 'all' ? exportLocationId : undefined)
                  }
                  disabled={items.length === 0}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-red-700 bg-red-50 border border-red-200 rounded-lg hover:bg-red-100 disabled:opacity-50 shrink-0"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  Hapus Data
                </button>
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
};
