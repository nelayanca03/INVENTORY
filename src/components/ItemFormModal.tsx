import React, { useRef, useState } from 'react';
import { Upload, X } from 'lucide-react';
import {
  SCHEMA_LIMITS,
  canUserAccessLocation,
  sanitizeKodeStok,
  type InventoryItem,
  type LocationDoc,
  type UserProfile,
} from '../types';
import { CATALOG_PHOTO_PRESETS, uploadSharedPhoto } from '../lib/photoCache';
import { mutateOrQueue } from '../lib/apiClient';
import { ItemPhoto } from './ItemPhoto';

interface ItemFormModalProps {
  mode: 'create' | 'edit';
  initialItem?: InventoryItem;
  locations: LocationDoc[];
  existingCodes: Set<string>;
  profile: UserProfile;
  onClose: () => void;
  onSaved: (message: string, optimisticItem?: InventoryItem) => void;
}

const DEFAULT_CATEGORIES = ['GUDANG STOCK', 'Keramik', 'Peralatan Dapur', 'Pengemasan', 'Umum'];
const DEFAULT_UNITS = ['PCS', 'UNIT', 'BOX', 'PACK', 'SET', 'ROLL', 'KG'];

export const ItemFormModal: React.FC<ItemFormModalProps> = ({
  mode,
  initialItem,
  locations,
  existingCodes,
  profile,
  onClose,
  onSaved,
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const submitLockRef = useRef(false);
  const isStaffEditOnly = mode === 'edit' && profile.role === 'branch_staff';

  const [kodeStok, setKodeStok] = useState(initialItem?.kodeStok || '');
  const [name, setName] = useState(initialItem?.name || '');
  const [category, setCategory] = useState(initialItem?.category || 'GUDANG STOCK');
  const [subCategory, setSubCategory] = useState(initialItem?.subCategory || 'GUDANG STOCK');
  const [unit, setUnit] = useState(initialItem?.unit || 'PCS');
  const [unitPrice, setUnitPrice] = useState(String(initialItem?.unitPrice ?? 0));
  const [minStock, setMinStock] = useState(String(initialItem?.minStock ?? 5));
  const [description, setDescription] = useState(initialItem?.description || '');
  const [photoUrl, setPhotoUrl] = useState(initialItem?.photoUrl || '');
  const [photoTab, setPhotoTab] = useState<'upload' | 'preset' | 'url'>('upload');

  const manageableLocations = locations.filter(
    (loc) => loc.active && canUserAccessLocation(profile, loc.id)
  );

  const [initialQtys, setInitialQtys] = useState<Record<string, string>>(() => {
    const map: Record<string, string> = {};
    for (const loc of manageableLocations) {
      map[loc.id] = '0';
    }
    return map;
  });
  const [initialSections, setInitialSections] = useState<Record<string, string>>({});

  const [submitting, setSubmitting] = useState(false);
  const [uploadingPhoto, setUploadingPhoto] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      setError('File harus berupa gambar (JPG, PNG, WebP).');
      return;
    }
    setUploadingPhoto(true);
    setError(null);
    try {
      const { photoUrl: uploadedUrl } = await uploadSharedPhoto(file, {
        kodeStok: sanitizeKodeStok(kodeStok) || initialItem?.kodeStok,
        attachToItem: false,
      });
      setPhotoUrl(uploadedUrl);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memproses foto barang.');
    } finally {
      setUploadingPhoto(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitLockRef.current) return;
    setError(null);

    const cleanCode = sanitizeKodeStok(kodeStok);
    const parsedPrice = unitPrice.trim() ? Number.parseInt(unitPrice.trim(), 10) : 0;
    const parsedMinStock = minStock.trim() ? Number.parseInt(minStock.trim(), 10) : 0;

    if (!isStaffEditOnly) {
      if (cleanCode.length < 2 || !SCHEMA_LIMITS.kodeStokPattern.test(cleanCode)) {
        setError('Kode Stok minimal 2 karakter (huruf kapital, angka, -, _, .).');
        return;
      }
      if (mode === 'create' && existingCodes.has(cleanCode)) {
        setError(`Kode Stok "${cleanCode}" sudah terdaftar.`);
        return;
      }
      if (name.trim().length < 2) {
        setError('Nama Item minimal 2 karakter.');
        return;
      }
      if (!Number.isInteger(parsedPrice) || parsedPrice < 0 || parsedPrice > 1_000_000_000_000) {
        setError('Harga satuan harus berupa bilangan bulat >= 0.');
        return;
      }
      if (
        !Number.isInteger(parsedMinStock) ||
        parsedMinStock < 0 ||
        parsedMinStock > SCHEMA_LIMITS.maxQty
      ) {
        setError('Stok minimum harus berupa bilangan bulat >= 0.');
        return;
      }
    }

    const validatedInitialStocks: { locationId: string; qty: number; section?: string }[] = [];
    if (mode === 'create') {
      for (const loc of manageableLocations) {
        const rawQty = (initialQtys[loc.id] ?? '').trim();
        const parsedQty = rawQty === '' ? 0 : Number.parseInt(rawQty, 10);
        if (!Number.isInteger(parsedQty) || parsedQty < 0 || parsedQty > SCHEMA_LIMITS.maxQty) {
          setError(`Stok awal di ${loc.name} harus berupa bilangan bulat valid (>= 0).`);
          return;
        }
        if (parsedQty > 0) {
          const chosenSection = (initialSections[loc.id] || '').trim();
          validatedInitialStocks.push({
            locationId: loc.id,
            qty: parsedQty,
            ...(chosenSection ? { section: chosenSection } : {}),
          });
        }
      }
    }

    submitLockRef.current = true;
    setSubmitting(true);
    try {
      if (mode === 'create') {
        const payload = {
          kodeStok: cleanCode,
          name: name.trim(),
          category: category.trim() || 'GUDANG STOCK',
          subCategory: subCategory.trim() || category.trim() || 'GUDANG STOCK',
          unit: unit.trim() || 'PCS',
          unitPrice: parsedPrice,
          minStock: parsedMinStock,
          description: description.trim(),
          photoUrl: photoUrl.trim(),
          initialStocks: validatedInitialStocks,
        };

        const res = await mutateOrQueue({
          method: 'POST',
          endpoint: '/api/items',
          body: payload,
          label: `Tambah barang ${cleanCode}`,
        });

        const now = new Date().toISOString();
        onSaved(
          res.queuedOffline
            ? `Barang ${cleanCode} disimpan ke antrean offline.`
            : `Barang "${payload.name}" (${cleanCode}) berhasil ditambahkan.`,
          {
            kodeStok: cleanCode,
            name: payload.name,
            category: payload.category,
            subCategory: payload.subCategory,
            unit: payload.unit,
            unitPrice: payload.unitPrice,
            minStock: payload.minStock,
            description: payload.description,
            photoUrl: payload.photoUrl,
            active: true,
            createdBy: profile.id,
            createdAt: now,
            updatedAt: now,
          }
        );
      } else if (initialItem) {
        const payload = isStaffEditOnly
          ? { description: description.trim(), photoUrl: photoUrl.trim() }
          : {
              name: name.trim(),
              category: category.trim() || 'GUDANG STOCK',
              subCategory: subCategory.trim() || category.trim() || 'GUDANG STOCK',
              unit: unit.trim() || 'PCS',
              unitPrice: parsedPrice,
              minStock: parsedMinStock,
              description: description.trim(),
              photoUrl: photoUrl.trim(),
            };

        const res = await mutateOrQueue({
          method: 'PATCH',
          endpoint: `/api/items/${encodeURIComponent(initialItem.kodeStok)}`,
          body: payload,
          label: `Ubah barang ${initialItem.kodeStok}`,
        });

        onSaved(
          res.queuedOffline
            ? `Perubahan ${initialItem.kodeStok} disimpan ke antrean offline.`
            : `Data barang ${initialItem.kodeStok} berhasil diperbarui.`
        );
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menyimpan data barang.');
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
        aria-label={mode === 'create' ? 'Input Barang Baru' : `Ubah Barang ${initialItem?.kodeStok || ''}`}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-2xl max-h-[90vh] bg-white border border-slate-200 rounded-xl shadow-xl flex flex-col overflow-hidden"
      >
        <div className="flex items-center justify-between gap-3 px-5 sm:px-6 py-4 border-b border-slate-200 shrink-0">
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-slate-900 truncate">
              {mode === 'create' ? 'Input Barang Baru' : `Ubah Barang · ${initialItem?.kodeStok}`}
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              {isStaffEditOnly
                ? 'Sebagai Staf Cabang, Anda dapat memperbarui foto dan catatan barang.'
                : 'Kode Stok menjadi acuan unik untuk seluruh pencatatan stok, transfer, dan import.'}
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

          {/* Photo Section */}
          <div className="grid grid-cols-1 sm:grid-cols-[140px_1fr] gap-4 items-start pb-5 border-b border-slate-100">
            <div className="w-full sm:w-[140px]">
              <ItemPhoto
                photoUrl={photoUrl}
                alt={name || 'Pratinjau foto barang'}
                sku={kodeStok || 'FOTO'}
                className="w-full aspect-[4/3] rounded-lg border border-slate-200"
              />
              {photoUrl && (
                <button
                  type="button"
                  onClick={() => setPhotoUrl('')}
                  className="mt-2 text-xs text-slate-500 hover:text-red-600"
                >
                  Hapus foto
                </button>
              )}
            </div>

            <div className="space-y-3 min-w-0">
              <div className="flex items-center justify-between gap-2">
                <label className="text-xs font-medium text-slate-700">Foto Barang</label>
                <div className="inline-flex items-center gap-1 p-0.5 bg-slate-100 rounded-lg">
                  {(['upload', 'preset', 'url'] as const).map((tab) => (
                    <button
                      key={tab}
                      type="button"
                      onClick={() => setPhotoTab(tab)}
                      className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                        photoTab === tab
                          ? 'bg-white text-slate-900 shadow-xs'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      {tab === 'upload' ? 'Unggah' : tab === 'preset' ? 'Galeri' : 'URL'}
                    </button>
                  ))}
                </div>
              </div>

              {photoTab === 'upload' && (
                <div>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/*"
                    onChange={handleFileChange}
                    className="hidden"
                  />
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={uploadingPhoto}
                    className="w-full flex items-center justify-center gap-2 px-4 py-3 border border-dashed border-slate-300 rounded-lg text-xs font-medium text-slate-700 hover:border-blue-500 hover:bg-blue-50/40"
                  >
                    <Upload className="w-4 h-4 text-slate-500" />
                    {uploadingPhoto
                      ? 'Mengunggah foto...'
                      : 'Pilih file foto dari perangkat (otomatis tampil di semua lokasi)'}
                  </button>
                </div>
              )}

              {photoTab === 'preset' && (
                <div className="grid grid-cols-3 gap-2">
                  {CATALOG_PHOTO_PRESETS.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() => setPhotoUrl(preset.url)}
                      className={`text-left rounded-lg border p-1.5 transition-colors ${
                        photoUrl === preset.url
                          ? 'border-blue-600 bg-blue-50/40'
                          : 'border-slate-200 hover:border-slate-300'
                      }`}
                    >
                      <img
                        src={preset.url}
                        alt={preset.label}
                        referrerPolicy="no-referrer"
                        className="w-full aspect-[4/3] object-cover rounded"
                      />
                      <span className="block mt-1 text-[11px] text-slate-700 truncate">
                        {preset.label}
                      </span>
                    </button>
                  ))}
                </div>
              )}

              {photoTab === 'url' && (
                <input
                  type="url"
                  value={photoUrl.startsWith('local://') ? '' : photoUrl}
                  onChange={(e) => setPhotoUrl(e.target.value)}
                  maxLength={SCHEMA_LIMITS.photoUrlMax}
                  placeholder="https://contoh.com/foto-barang.jpg"
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                />
              )}
            </div>
          </div>

          {/* Core Identity Fields */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1.5">
                KODE STOK (Product Code) <span className="text-red-600">*</span>
              </label>
              <input
                type="text"
                required
                disabled={mode === 'edit'}
                value={kodeStok}
                onChange={(e) => setKodeStok(e.target.value.toUpperCase())}
                maxLength={SCHEMA_LIMITS.kodeStokMax}
                placeholder="Misal: STO1901"
                className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg disabled:bg-slate-50 disabled:text-slate-500"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1.5">
                Nama Item (Product Name) <span className="text-red-600">*</span>
              </label>
              <input
                type="text"
                required
                disabled={isStaffEditOnly}
                value={name}
                onChange={(e) => setName(e.target.value)}
                maxLength={SCHEMA_LIMITS.itemNameMax}
                placeholder="Misal: CANGKIR ESPRESSO HITAM 170 ML"
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg disabled:bg-slate-50"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1.5">Category</label>
              <input
                type="text"
                list="kategori-presets"
                disabled={isStaffEditOnly}
                value={category}
                onChange={(e) => setCategory(e.target.value)}
                maxLength={SCHEMA_LIMITS.categoryMax}
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg disabled:bg-slate-50"
              />
              <datalist id="kategori-presets">
                {DEFAULT_CATEGORIES.map((c) => (
                  <option key={c} value={c} />
                ))}
              </datalist>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1.5">
                Sub Category
              </label>
              <input
                type="text"
                disabled={isStaffEditOnly}
                value={subCategory}
                onChange={(e) => setSubCategory(e.target.value)}
                maxLength={SCHEMA_LIMITS.categoryMax}
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg disabled:bg-slate-50"
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1.5">Unit</label>
                <input
                  type="text"
                  list="satuan-presets"
                  disabled={isStaffEditOnly}
                  value={unit}
                  onChange={(e) => setUnit(e.target.value.toUpperCase())}
                  maxLength={SCHEMA_LIMITS.unitMax}
                  className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg disabled:bg-slate-50"
                />
                <datalist id="satuan-presets">
                  {DEFAULT_UNITS.map((u) => (
                    <option key={u} value={u} />
                  ))}
                </datalist>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1.5">
                  @Harga (Rp)
                </label>
                <input
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  disabled={isStaffEditOnly}
                  value={unitPrice}
                  onChange={(e) => setUnitPrice(e.target.value.replace(/[^0-9]/g, '').slice(0, 12))}
                  onWheel={(e) => e.currentTarget.blur()}
                  className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-200 rounded-lg disabled:bg-slate-50"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1.5">
                Stok Minimum
              </label>
              <input
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                disabled={isStaffEditOnly}
                value={minStock}
                onChange={(e) => setMinStock(e.target.value.replace(/[^0-9]/g, '').slice(0, 8))}
                onWheel={(e) => e.currentTarget.blur()}
                className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-200 rounded-lg disabled:bg-slate-50"
              />
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1.5">
              Catatan / Spesifikasi
            </label>
            <textarea
              rows={2}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              maxLength={SCHEMA_LIMITS.descriptionMax}
              placeholder="Catatan tambahan atau lokasi rak..."
              className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg resize-none"
            />
          </div>

          {mode === 'create' && manageableLocations.length > 0 && (
            <div className="pt-4 border-t border-slate-100">
              <div className="flex items-baseline justify-between mb-3">
                <h3 className="text-xs font-semibold text-slate-900">
                  Stok Awal (Fisik) per Lokasi
                </h3>
                <span className="text-xs text-slate-500">Otomatis mengisi Awal &amp; Fisik</span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {manageableLocations.map((loc) => {
                  const locSections = loc.sections || [];
                  return (
                    <div
                      key={loc.id}
                      className="flex flex-col gap-2 px-3 py-2.5 rounded-lg border border-slate-200 bg-slate-50/70"
                    >
                      <div className="flex items-center justify-between gap-3">
                        <div className="min-w-0">
                          <div className="text-xs font-medium text-slate-900 truncate">
                            {loc.name}
                          </div>
                          <div className="text-[11px] font-mono text-slate-500">{loc.code}</div>
                        </div>
                        <input
                          type="text"
                          inputMode="numeric"
                          pattern="[0-9]*"
                          value={initialQtys[loc.id] ?? '0'}
                          onChange={(e) => {
                            const digits = e.target.value.replace(/[^0-9]/g, '').slice(0, 8);
                            setInitialQtys((prev) => ({ ...prev, [loc.id]: digits }));
                          }}
                          onWheel={(e) => e.currentTarget.blur()}
                          aria-label={`Stok awal ${loc.name}`}
                          className="w-24 px-2.5 py-1.5 text-sm font-mono tabular-nums text-right bg-white border border-slate-200 rounded-md"
                        />
                      </div>
                      {locSections.length > 0 && (
                        <select
                          value={initialSections[loc.id] || ''}
                          onChange={(e) =>
                            setInitialSections((prev) => ({
                              ...prev,
                              [loc.id]: e.target.value,
                            }))
                          }
                          aria-label={`Bagian ${loc.name}`}
                          className="w-full px-2.5 py-1.5 text-xs bg-white border border-slate-200 rounded-md text-slate-700"
                        >
                          <option value="">Bagian (Opsional)</option>
                          {locSections.map((sec) => (
                            <option key={sec} value={sec}>
                              Bagian: {sec}
                            </option>
                          ))}
                        </select>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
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
              disabled={submitting || uploadingPhoto}
              className="px-4 py-2 text-sm font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-50 cursor-pointer whitespace-nowrap"
            >
              {submitting
                ? 'Menyimpan...'
                : mode === 'create'
                  ? 'Simpan Barang Baru'
                  : 'Simpan Perubahan'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
