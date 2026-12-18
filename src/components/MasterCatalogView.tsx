import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeftRight,
  Camera,
  ChevronLeft,
  ChevronRight,
  Database,
  Edit3,
  Filter,
  Image,
  ImageOff,
  LayoutGrid,
  Loader2,
  Lock,
  Plus,
  Search,
  Table2,
  Trash2,
  Upload,
} from 'lucide-react';
import {
  computeSaldoAkhir,
  type InventoryItem,
  type LocationDoc,
  type StockLedger,
  type UserProfile,
} from '../types';
import { getDefaultCatalogPhotoUrl } from '../lib/catalogPhotos';
import { uploadSharedPhoto } from '../lib/photoCache';
import { ItemPhoto } from './ItemPhoto';

interface MasterCatalogViewProps {
  items: InventoryItem[];
  locations: LocationDoc[];
  ledgerByKey: Map<string, StockLedger>;
  profile: UserProfile;
  loading: boolean;
  seeding: boolean;
  onSeedDemo: () => void;
  onOpenNewItem: () => void;
  onOpenEditItem: (item: InventoryItem) => void;
  onOpenDetail: (item: InventoryItem) => void;
  onOpenTransfer: (item: InventoryItem) => void;
  onPhotoUpdated: (message: string) => void;
  onOpenDeleteData: () => void;
  onOpenDeleteItem: (item: InventoryItem) => void;
  onOpenImportMaster: () => void;
}

export const MasterCatalogView: React.FC<MasterCatalogViewProps> = ({
  items,
  locations,
  ledgerByKey,
  profile,
  loading,
  seeding,
  onSeedDemo,
  onOpenNewItem,
  onOpenEditItem,
  onOpenDetail,
  onOpenTransfer,
  onPhotoUpdated,
  onOpenDeleteData,
  onOpenDeleteItem,
  onOpenImportMaster,
}) => {
  const activeLocations = useMemo(() => locations.filter((l) => l.active), [locations]);

  const PAGE_SIZE = 20;

  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [inStockOnly, setInStockOnly] = useState(false);
  const [photoFilter, setPhotoFilter] = useState<'all' | 'missing' | 'has_photo'>('all');
  const [viewMode, setViewMode] = useState<'table' | 'gallery'>('table');
  const [currentPage, setCurrentPage] = useState(1);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const [uploadTargetCode, setUploadTargetCode] = useState<string | null>(null);
  const [uploadingCode, setUploadingCode] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);

  // Strict 1-to-1 Kode Stok deduplication safeguard
  const uniqueItems = useMemo(() => {
    const byCode = new Map<string, InventoryItem>();
    for (const item of items) {
      const code = item.kodeStok.trim().toUpperCase();
      if (!code || byCode.has(code)) continue;
      byCode.set(code, item);
    }
    return Array.from(byCode.values());
  }, [items]);

  const categories = useMemo(() => {
    const set = new Set<string>();
    uniqueItems.forEach((i) => set.add(i.category));
    return Array.from(set).sort();
  }, [uniqueItems]);

  const rows = useMemo(() => {
    return uniqueItems.map((item) => {
      const perLocation: Record<string, number> = {};
      let totalStock = 0;
      for (const loc of activeLocations) {
        const ledger = ledgerByKey.get(`${item.kodeStok}__${loc.id}`);
        const qty = ledger ? ledger.fisik : computeSaldoAkhir(ledger);
        perLocation[loc.id] = qty;
        totalStock += qty;
      }
      const hasPhoto = Boolean(item.photoUrl?.trim() || getDefaultCatalogPhotoUrl(item.kodeStok));
      return {
        item,
        perLocation,
        totalStock,
        hasPhoto,
      };
    });
  }, [uniqueItems, activeLocations, ledgerByKey]);

  const stats = useMemo(() => {
    let totalUnits = 0;
    let itemsInStock = 0;
    let itemsWithPhoto = 0;
    for (const r of rows) {
      totalUnits += r.totalStock;
      if (r.totalStock > 0) itemsInStock++;
      if (r.hasPhoto) itemsWithPhoto++;
    }
    return {
      totalUnits,
      itemsInStock,
      itemsWithPhoto,
      itemsMissingPhoto: rows.length - itemsWithPhoto,
    };
  }, [rows]);

  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rows.filter((r) => {
      if (categoryFilter !== 'all' && r.item.category !== categoryFilter) return false;
      if (inStockOnly && r.totalStock <= 0) return false;
      if (photoFilter === 'missing' && r.hasPhoto) return false;
      if (photoFilter === 'has_photo' && !r.hasPhoto) return false;
      if (q) {
        const hit =
          r.item.kodeStok.toLowerCase().includes(q) ||
          r.item.name.toLowerCase().includes(q) ||
          r.item.category.toLowerCase().includes(q);
        if (!hit) return false;
      }
      return true;
    });
  }, [rows, categoryFilter, inStockOnly, photoFilter, search]);

  useEffect(() => {
    setCurrentPage(1);
  }, [search, categoryFilter, inStockOnly, photoFilter, viewMode]);

  const totalPages = Math.max(1, Math.ceil(filteredRows.length / PAGE_SIZE));
  const safePage = Math.min(currentPage, totalPages);
  const startIndex = (safePage - 1) * PAGE_SIZE;

  const paginatedRows = useMemo(
    () => filteredRows.slice(startIndex, startIndex + PAGE_SIZE),
    [filteredRows, startIndex]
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

  const triggerPhotoUpload = (kodeStok: string) => {
    setUploadError(null);
    setUploadTargetCode(kodeStok);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
      fileInputRef.current.click();
    }
  };

  const handleFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    const targetCode = uploadTargetCode;
    if (!file || !targetCode) return;

    if (!file.type.startsWith('image/')) {
      setUploadError('File harus berupa gambar (JPG, PNG, atau WebP).');
      return;
    }

    setUploadingCode(targetCode);
    setUploadError(null);
    try {
      const { queuedOffline, engine } = await uploadSharedPhoto(file, {
        kodeStok: targetCode,
        attachToItem: true,
      });
      const targetItem = items.find((i) => i.kodeStok === targetCode);
      onPhotoUpdated(
        queuedOffline
          ? `Foto ${targetCode} disimpan lokal & akan otomatis tersinkron ke semua lokasi saat online.`
          : engine === 'cloudinary'
            ? `Foto master "${targetItem?.name || targetCode}" (${targetCode}) tersimpan di Cloudinary CDN dan langsung tampil di semua lokasi.`
            : `Foto master "${targetItem?.name || targetCode}" (${targetCode}) diperbarui dan langsung tampil di semua lokasi.`
      );
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : 'Gagal mengunggah foto barang.');
    } finally {
      setUploadingCode(null);
      setUploadTargetCode(null);
    }
  };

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
      {/* Shared hidden file input for 1-click Master Photo upload */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/jpeg,image/png,image/webp,image/*"
        onChange={(e) => void handleFileSelected(e)}
        className="hidden"
      />

      {/* Intro Banner */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-slate-900">
            Master Barang — Gabungan Semua Lokasi ({activeLocations.length} Lokasi)
          </h2>
          <p className="text-xs text-slate-600 mt-1">
            Seluruh barang dari lokasi berbeda otomatis tergabung di sini, dan{' '}
            <strong>Kode Stok yang sama di beberapa lokasi dihitung 1 item</strong>. Foto yang
            diunggah di Master langsung muncul di semua lokasi.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0 self-start sm:self-auto">
          {profile.role === 'central_admin' && (
            <button
              type="button"
              onClick={onOpenImportMaster}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
            >
              <Upload className="w-3.5 h-3.5 text-blue-600" />
              Import Master
            </button>
          )}
          {profile.role !== 'branch_staff' && items.length > 0 && (
            <button
              type="button"
              onClick={onOpenDeleteData}
              title="Hapus data massal per lokasi atau seluruh Master (wajib password)"
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-red-700 bg-white border border-red-200 hover:bg-red-50 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
            >
              <Lock className="w-3.5 h-3.5" />
              Hapus Massal
            </button>
          )}
        </div>
      </div>

      {/* 4-Column Flat KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 bg-white border border-slate-200 rounded-xl divide-y lg:divide-y-0 lg:divide-x divide-slate-200">
        <div className="p-4">
          <div className="text-xs font-medium text-slate-500">Total Master Barang (Unik)</div>
          <div className="mt-1 text-2xl font-mono tabular-nums font-bold text-slate-900">
            {rows.length}
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500">
            Kode Stok sama antar lokasi dihitung 1
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs font-medium text-slate-500">Total Stok Semua Lokasi</div>
          <div className="mt-1 text-2xl font-mono tabular-nums font-bold text-blue-700">
            {stats.totalUnits.toLocaleString('id-ID')}
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500">
            Gabungan {activeLocations.length} lokasi aktif
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs font-medium text-slate-500">Barang Ada Stok (&gt; 0)</div>
          <div className="mt-1 text-2xl font-mono tabular-nums font-bold text-emerald-700">
            {stats.itemsInStock}
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500">
            {rows.length - stats.itemsInStock} item stok 0
          </div>
        </div>
        <button
          type="button"
          onClick={() =>
            setPhotoFilter((prev) => (prev === 'missing' ? 'all' : 'missing'))
          }
          className={`p-4 text-left transition-colors cursor-pointer ${
            photoFilter === 'missing'
              ? 'bg-amber-50/80'
              : stats.itemsMissingPhoto > 0
                ? 'hover:bg-amber-50/40'
                : 'hover:bg-slate-50/70'
          }`}
        >
          <div className="flex items-center justify-between gap-2 text-xs font-medium text-slate-500">
            <span>Foto Master Terpasang</span>
            {stats.itemsMissingPhoto > 0 && (
              <span className="text-[11px] font-semibold text-amber-700">
                {photoFilter === 'missing' ? 'Filter aktif' : 'Filter tanpa foto →'}
              </span>
            )}
          </div>
          <div className="mt-1 text-2xl font-mono tabular-nums font-bold text-slate-900">
            {stats.itemsWithPhoto}{' '}
            <span className="text-sm font-normal text-slate-400">/ {rows.length}</span>
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500">
            {stats.itemsMissingPhoto > 0 ? (
              <span className="font-medium text-amber-700">
                {stats.itemsMissingPhoto} barang belum ada foto
              </span>
            ) : (
              'Semua barang sudah memiliki foto'
            )}
          </div>
        </button>
      </div>

      {uploadError && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-xs font-medium text-red-800">
          {uploadError}
        </div>
      )}

      {items.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-xl p-10 text-center max-w-2xl mx-auto">
          <h3 className="text-base font-semibold text-slate-900">Master Barang masih kosong</h3>
          <p className="mt-2 text-sm text-slate-600 max-w-md mx-auto">
            Tambahkan barang baru beserta fotonya, impor file Excel, atau muat data contoh untuk
            melihat stok gabungan semua lokasi.
          </p>
          <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
            {profile.role === 'central_admin' && (
              <button
                type="button"
                onClick={onSeedDemo}
                disabled={seeding}
                className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-50"
              >
                <Database className="w-4 h-4" />
                {seeding ? 'Memuat Data Contoh...' : 'Muat Data Contoh Inventory'}
              </button>
            )}
            <button
              type="button"
              onClick={onOpenNewItem}
              className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium text-slate-800 bg-white border border-slate-200 rounded-lg hover:bg-slate-50"
            >
              <Plus className="w-4 h-4" />
              Input Barang Baru
            </button>
          </div>
        </div>
      ) : (
        <>
          {/* Filters Toolbar */}
          <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-col xl:flex-row gap-3 xl:items-center justify-between">
            <div className="relative flex-1 max-w-lg">
              <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Cari Kode Stok atau Nama Item di semua lokasi..."
                className="w-full pl-10 pr-4 py-2 text-sm bg-slate-50 border border-slate-200 rounded-lg focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <select
                value={categoryFilter}
                onChange={(e) => setCategoryFilter(e.target.value)}
                aria-label="Filter kategori"
                className="px-3 py-2 text-xs font-medium bg-white border border-slate-200 rounded-lg text-slate-800"
              >
                <option value="all">Semua Kategori</option>
                {categories.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>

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
                Hanya Ada Stok ({stats.itemsInStock})
              </button>

              <button
                type="button"
                aria-pressed={photoFilter === 'missing'}
                onClick={() =>
                  setPhotoFilter((prev) => (prev === 'missing' ? 'all' : 'missing'))
                }
                className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap cursor-pointer ${
                  photoFilter === 'missing'
                    ? 'bg-amber-50 border-amber-300 text-amber-900'
                    : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                }`}
              >
                <ImageOff
                  className={`w-3.5 h-3.5 ${
                    photoFilter === 'missing' || stats.itemsMissingPhoto > 0
                      ? 'text-amber-600'
                      : 'text-slate-400'
                  }`}
                />
                <span>
                  Belum Ada Foto (
                  <span
                    className={
                      stats.itemsMissingPhoto > 0 && photoFilter !== 'missing'
                        ? 'font-mono font-semibold text-amber-700'
                        : 'font-mono'
                    }
                  >
                    {stats.itemsMissingPhoto}
                  </span>
                  )
                </span>
              </button>

              <button
                type="button"
                aria-pressed={photoFilter === 'has_photo'}
                onClick={() =>
                  setPhotoFilter((prev) => (prev === 'has_photo' ? 'all' : 'has_photo'))
                }
                className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap cursor-pointer ${
                  photoFilter === 'has_photo'
                    ? 'bg-blue-50 border-blue-300 text-blue-800'
                    : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                }`}
              >
                <Image className="w-3.5 h-3.5" />
                Sudah Ada Foto ({stats.itemsWithPhoto})
              </button>

              <div className="inline-flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
                <button
                  type="button"
                  onClick={() => setViewMode('table')}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                    viewMode === 'table'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <Table2 className="w-3.5 h-3.5" />
                  Tabel Semua Lokasi
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode('gallery')}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                    viewMode === 'gallery'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <LayoutGrid className="w-3.5 h-3.5" />
                  Galeri Foto
                </button>
              </div>
            </div>
          </div>

          {filteredRows.length === 0 ? (
            <div className="bg-white border border-slate-200 rounded-xl p-10 text-center">
              <p className="text-sm font-medium text-slate-900">
                Tidak ada barang yang cocok dengan filter saat ini.
              </p>
              <button
                type="button"
                onClick={() => {
                  setSearch('');
                  setCategoryFilter('all');
                  setInStockOnly(false);
                  setPhotoFilter('all');
                }}
                className="mt-2 text-xs font-medium text-blue-600 hover:text-blue-700"
              >
                Reset semua filter
              </button>
            </div>
          ) : viewMode === 'table' ? (
            <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-sm">
                  <thead>
                    <tr className="bg-slate-50 border-b border-slate-200 text-xs font-semibold text-slate-600">
                      <th className="py-3 px-4 text-center w-12">No</th>
                      <th className="py-3 px-4 w-28 whitespace-nowrap">Foto Master</th>
                      <th className="py-3 px-4 whitespace-nowrap w-36">Kode Stok</th>
                      <th className="py-3 px-4 min-w-[240px]">Nama Item</th>
                      {activeLocations.map((loc) => (
                        <th
                          key={loc.id}
                          className="py-3 px-4 text-right whitespace-nowrap min-w-[115px]"
                        >
                          <div className="text-slate-900">{loc.code}</div>
                          <div className="text-[10px] font-normal text-slate-500 truncate max-w-[130px] ml-auto">
                            {loc.name}
                          </div>
                        </th>
                      ))}
                      <th className="py-3 px-4 text-right whitespace-nowrap bg-blue-50/50 text-blue-900 w-32">
                        Total Semua
                      </th>
                      <th className="py-3 px-4 text-right whitespace-nowrap w-40">Aksi</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {paginatedRows.map((row, index) => {
                      const isUploading = uploadingCode === row.item.kodeStok;
                      return (
                        <tr key={row.item.kodeStok} className="hover:bg-slate-50/70 transition-colors">
                          <td className="py-3 px-4 text-center font-mono tabular-nums text-xs text-slate-500">
                            {startIndex + index + 1}
                          </td>

                          <td className="py-3 px-4">
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => onOpenDetail(row.item)}
                                className="shrink-0 focus:outline-none"
                                title="Lihat detail barang"
                              >
                                <ItemPhoto
                                  photoUrl={row.item.photoUrl}
                                  alt={row.item.name}
                                  sku={row.item.kodeStok}
                                  className="w-12 h-10 rounded-lg border border-slate-200"
                                />
                              </button>
                              <button
                                type="button"
                                disabled={isUploading}
                                onClick={() => triggerPhotoUpload(row.item.kodeStok)}
                                title={
                                  row.hasPhoto
                                    ? 'Ganti foto master (langsung tampil di semua lokasi)'
                                    : 'Tambah foto master (langsung tampil di semua lokasi)'
                                }
                                className="inline-flex items-center justify-center p-1.5 text-slate-600 hover:text-blue-700 hover:bg-blue-50 border border-slate-200 rounded-md transition-colors disabled:opacity-50"
                              >
                                {isUploading ? (
                                  <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-600" />
                                ) : (
                                  <Camera className="w-3.5 h-3.5" />
                                )}
                              </button>
                            </div>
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
                              className="text-left group"
                            >
                              <div className="font-medium text-slate-900 group-hover:text-blue-700 leading-snug">
                                {row.item.name}
                              </div>
                              <div className="text-[11px] text-slate-500 mt-0.5">
                                {row.item.category} · {row.item.unit}
                              </div>
                            </button>
                          </td>

                          {activeLocations.map((loc) => {
                            const qty = row.perLocation[loc.id] ?? 0;
                            return (
                              <td
                                key={loc.id}
                                className={`py-3 px-4 text-right font-mono tabular-nums text-sm ${
                                  qty > 0 ? 'font-semibold text-slate-900' : 'text-slate-300'
                                }`}
                              >
                                {qty.toLocaleString('id-ID')}
                              </td>
                            );
                          })}

                          <td className="py-3 px-4 text-right font-mono tabular-nums font-bold text-blue-800 bg-blue-50/40 whitespace-nowrap">
                            {row.totalStock.toLocaleString('id-ID')}{' '}
                            <span className="text-[11px] font-sans font-normal text-slate-500">
                              {row.item.unit}
                            </span>
                          </td>

                          <td className="py-3 px-4 text-right whitespace-nowrap">
                            <div className="inline-flex items-center gap-1">
                              <button
                                type="button"
                                onClick={() => onOpenEditItem(row.item)}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:text-slate-900 hover:bg-slate-100 rounded-md transition-colors cursor-pointer"
                                title="Ubah data barang"
                              >
                                <Edit3 className="w-3.5 h-3.5" />
                                Ubah
                              </button>
                              <button
                                type="button"
                                onClick={() => onOpenTransfer(row.item)}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-blue-700 hover:bg-blue-50 rounded-md transition-colors cursor-pointer"
                                title="Transfer antar lokasi"
                              >
                                <ArrowLeftRight className="w-3.5 h-3.5" />
                                Transfer
                              </button>
                              {profile.role !== 'branch_staff' && (
                                <button
                                  type="button"
                                  onClick={() => onOpenDeleteItem(row.item)}
                                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-red-700 hover:bg-red-50 rounded-md transition-colors cursor-pointer"
                                  title="Hapus barang ini dari Master atau lokasi tertentu (wajib password)"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                  Hapus
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          ) : (
            /* Master Photo Gallery View */
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-5">
              {paginatedRows.map((row) => {
                const isUploading = uploadingCode === row.item.kodeStok;
                return (
                  <article
                    key={row.item.kodeStok}
                    className="bg-white border border-slate-200 rounded-xl overflow-hidden flex flex-col hover:border-slate-300 transition-colors"
                  >
                    <div className="relative aspect-[4/3] bg-slate-100 border-b border-slate-100 overflow-hidden group">
                      <button
                        type="button"
                        onClick={() => onOpenDetail(row.item)}
                        className="w-full h-full block focus:outline-none"
                      >
                        <ItemPhoto
                          photoUrl={row.item.photoUrl}
                          alt={row.item.name}
                          sku={row.item.kodeStok}
                          className="w-full h-full group-hover:scale-[1.02] transition-transform duration-200"
                        />
                      </button>
                      <button
                        type="button"
                        disabled={isUploading}
                        onClick={() => triggerPhotoUpload(row.item.kodeStok)}
                        className="absolute bottom-3 right-3 inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-slate-900/85 hover:bg-slate-900 rounded-lg backdrop-blur-xs transition-colors"
                      >
                        {isUploading ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Camera className="w-3.5 h-3.5" />
                        )}
                        {row.hasPhoto ? 'Ganti Foto' : 'Tambah Foto'}
                      </button>
                    </div>

                    <div className="p-4 flex-1 flex flex-col">
                      <div className="flex items-baseline justify-between gap-2 text-xs">
                        <span className="font-mono font-semibold text-blue-700">
                          {row.item.kodeStok}
                        </span>
                        <span className="text-slate-500">
                          {row.item.category} · {row.item.unit}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => onOpenDetail(row.item)}
                        className="mt-1 text-left text-sm font-semibold text-slate-900 hover:text-blue-700 line-clamp-2"
                      >
                        {row.item.name}
                      </button>

                      <div className="mt-3 pt-3 border-t border-slate-100 space-y-1.5 flex-1">
                        {activeLocations.map((loc) => (
                          <div
                            key={loc.id}
                            className="flex items-center justify-between text-xs gap-2"
                          >
                            <span className="text-slate-600 truncate">
                              <span className="font-mono text-slate-500">{loc.code}</span> · {loc.name}
                            </span>
                            <span
                              className={`font-mono tabular-nums font-semibold shrink-0 ${
                                (row.perLocation[loc.id] ?? 0) > 0
                                  ? 'text-slate-900'
                                  : 'text-slate-300'
                              }`}
                            >
                              {row.perLocation[loc.id] ?? 0}
                            </span>
                          </div>
                        ))}
                      </div>

                      <div className="mt-3 pt-3 border-t border-slate-100 flex items-center justify-between gap-2">
                        <span className="text-xs font-medium text-slate-500">Total Semua Lokasi</span>
                        <span className="font-mono tabular-nums text-base font-bold text-blue-700">
                          {row.totalStock.toLocaleString('id-ID')} {row.item.unit}
                        </span>
                      </div>
                    </div>

                    <div className="px-4 py-2.5 bg-slate-50/70 border-t border-slate-100 flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => onOpenEditItem(row.item)}
                        className="flex-1 inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
                      >
                        <Edit3 className="w-3.5 h-3.5" />
                        Ubah
                      </button>
                      <button
                        type="button"
                        onClick={() => onOpenTransfer(row.item)}
                        className="flex-1 inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-blue-700 bg-blue-50 hover:bg-blue-100 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
                      >
                        <ArrowLeftRight className="w-3.5 h-3.5" />
                        Transfer
                      </button>
                      {profile.role !== 'branch_staff' && (
                        <button
                          type="button"
                          onClick={() => onOpenDeleteItem(row.item)}
                          title="Hapus barang ini dari Master atau lokasi tertentu (wajib password)"
                          className="inline-flex items-center justify-center gap-1 px-2.5 py-1.5 text-xs font-medium text-red-700 bg-white border border-red-200 hover:bg-red-50 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          Hapus
                        </button>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}

          {filteredRows.length > 0 && (
            <div className="bg-white border border-slate-200 rounded-xl px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="text-xs text-slate-600">
                Menampilkan{' '}
                <span className="font-mono font-semibold text-slate-900">
                  {startIndex + 1}–{Math.min(startIndex + PAGE_SIZE, filteredRows.length)}
                </span>{' '}
                dari{' '}
                <span className="font-mono font-semibold text-slate-900">
                  {filteredRows.length}
                </span>{' '}
                barang master (20 data per halaman)
              </div>

              {totalPages > 1 && (
                <div className="flex flex-wrap items-center gap-1 self-start sm:self-auto">
                  <button
                    type="button"
                    disabled={safePage <= 1}
                    onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed transition-colors cursor-pointer whitespace-nowrap"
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
        </>
      )}
    </div>
  );
};
