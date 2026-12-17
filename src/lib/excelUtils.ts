import * as XLSX from 'xlsx';
import {
  MUTATION_TYPE_LABELS,
  SCHEMA_LIMITS,
  formatSyncDelay,
  sanitizeKodeStok,
  type InventoryItem,
  type LocationDoc,
  type ParsedImportRow,
  type StockLedger,
  type StockMutation,
  type StockTransfer,
} from '../types';

function pickField(row: Record<string, unknown>, candidates: string[]): string {
  const normalizedMap = new Map<string, unknown>();
  for (const [k, v] of Object.entries(row)) {
    normalizedMap.set(k.toLowerCase().replace(/[^a-z0-9]/g, ''), v);
  }
  for (const key of candidates) {
    const hit = normalizedMap.get(key.toLowerCase().replace(/[^a-z0-9]/g, ''));
    if (hit !== undefined && hit !== null && String(hit).trim() !== '') {
      return String(hit).trim();
    }
  }
  return '';
}

function parseNumeric(raw: string): number {
  const cleaned = raw.trim();
  if (!cleaned || cleaned === '-') return 0;
  // Handle Indonesian thousand separators like "138.000" or "62.100"
  const normalized = /^\d{1,3}(\.\d{3})+$/.test(cleaned)
    ? cleaned.replace(/\./g, '')
    : cleaned.replace(/,/g, '');
  const n = Number(normalized);
  return Number.isFinite(n) ? n : NaN;
}

/**
 * Parses uploaded Excel (.xlsx/.xls) or CSV files matching Photo 2 template:
 * No | Product Name | Product Code | Category | Sub Category | Unit | Opname Qty
 * (Also accepts Daftar Inventory columns such as KODE STOK, Nama Item, @Harga, Fisik).
 */
export async function parseInventoryFile(file: File): Promise<ParsedImportRow[]> {
  const buffer = await file.arrayBuffer();
  const workbook = XLSX.read(buffer, { type: 'array' });
  const firstSheet = workbook.SheetNames[0];
  if (!firstSheet) {
    throw new Error('File tidak memiliki sheet yang dapat dibaca.');
  }
  const sheet = workbook.Sheets[firstSheet];
  const rawRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, {
    defval: '',
  });

  if (rawRows.length === 0) {
    throw new Error('File kosong atau tidak memiliki baris data.');
  }

  const seenCodeRow = new Map<string, number>();

  return rawRows.map((raw, idx) => {
    const rowNumber = idx + 2;
    const rawNo = pickField(raw, ['no', 'nomor', 'number']);
    const rawCode = pickField(raw, [
      'productcode',
      'kodestok',
      'kodebarang',
      'sku',
      'code',
      'kode',
    ]);
    const rawName = pickField(raw, [
      'productname',
      'namaitem',
      'namabarang',
      'namastok',
      'nama',
      'name',
    ]);
    const rawCategory = pickField(raw, ['category', 'kategori']) || 'GUDANG STOCK';
    const rawSubCategory = pickField(raw, ['subcategory', 'subkategori']) || rawCategory;
    const rawUnit = pickField(raw, ['unit', 'satuan', 'uom']) || 'PCS';
    const rawQty =
      pickField(raw, ['opnameqty', 'qty', 'fisik', 'awalfisik', 'jumlah', 'stok']) || '0';
    const rawPrice = pickField(raw, ['harga', 'price', 'unitprice']);

    const productCode = sanitizeKodeStok(rawCode);
    const productName = rawName.slice(0, SCHEMA_LIMITS.itemNameMax);
    const category = rawCategory.slice(0, SCHEMA_LIMITS.categoryMax);
    const subCategory = rawSubCategory.slice(0, SCHEMA_LIMITS.categoryMax);
    const unit = rawUnit.slice(0, SCHEMA_LIMITS.unitMax);
    const opnameQty = parseNumeric(rawQty);
    const parsedPrice = rawPrice ? parseNumeric(rawPrice) : undefined;

    let error: string | undefined;
    if (!productCode || productCode.length < 2 || !SCHEMA_LIMITS.kodeStokPattern.test(productCode)) {
      error = 'Product Code / Kode Stok tidak valid (min. 2 karakter).';
    } else if (seenCodeRow.has(productCode)) {
      error = `Kode Stok duplikat dengan baris #${seenCodeRow.get(productCode)} — gabungkan atau hapus baris ganda agar stok tidak dobel.`;
    } else if (!productName || productName.length < 2) {
      error = 'Product Name / Nama Item wajib diisi.';
    } else if (
      !Number.isFinite(opnameQty) ||
      !Number.isInteger(opnameQty) ||
      opnameQty < 0 ||
      opnameQty > SCHEMA_LIMITS.maxQty
    ) {
      error = 'Opname Qty harus berupa bilangan bulat >= 0 (tanpa desimal).';
    } else if (parsedPrice !== undefined && (!Number.isFinite(parsedPrice) || parsedPrice < 0)) {
      error = '@Harga harus berupa angka >= 0.';
    }

    if (
      productCode &&
      productCode.length >= 2 &&
      SCHEMA_LIMITS.kodeStokPattern.test(productCode) &&
      !seenCodeRow.has(productCode)
    ) {
      seenCodeRow.set(productCode, rowNumber);
    }

    return {
      rowNumber,
      no: Number(rawNo) || idx + 1,
      productName,
      productCode,
      category,
      subCategory,
      unit,
      opnameQty: Number.isInteger(opnameQty) && opnameQty >= 0 ? opnameQty : 0,
      unitPrice:
        parsedPrice !== undefined && Number.isFinite(parsedPrice) && parsedPrice >= 0
          ? Math.round(parsedPrice)
          : undefined,
      error,
    };
  });
}

/**
 * Generates template strictly matching Photo 2 columns:
 * No | Product Name | Product Code | Category | Sub Category | Unit | Opname Qty
 */
export function downloadImportTemplate(format: 'xlsx' | 'csv'): void {
  const sampleRows = [
    {
      No: 1,
      'Product Name': 'STANDING LOLLIPOP AKRILIK 18*18 CM (16 LUBANG)',
      'Product Code': 'STO1901',
      Category: 'GUDANG STOCK',
      'Sub Category': 'GUDANG STOCK',
      Unit: 'PCS',
      'Opname Qty': 4,
    },
    {
      No: 2,
      'Product Name': 'CANGKIR ESPRESSO HITAM 170 ML + PIRING ALAS',
      'Product Code': 'STO1781',
      Category: 'GUDANG STOCK',
      'Sub Category': 'GUDANG STOCK',
      Unit: 'PCS',
      'Opname Qty': 9,
    },
    {
      No: 3,
      'Product Name': 'CANGKIR ESPRESSO HITAM 60 ML + PIRING ALAS',
      'Product Code': 'STO1782',
      Category: 'GUDANG STOCK',
      'Sub Category': 'GUDANG STOCK',
      Unit: 'PCS',
      'Opname Qty': 12,
    },
    {
      No: 4,
      'Product Name': 'HOT PLATE BESI BULAT D-9 INCI',
      'Product Code': 'STO1785',
      Category: 'GUDANG STOCK',
      'Sub Category': 'GUDANG STOCK',
      Unit: 'PCS',
      'Opname Qty': 14,
    },
  ];
  const ws = XLSX.utils.json_to_sheet(sampleRows);
  ws['!cols'] = [
    { wch: 6 },
    { wch: 46 },
    { wch: 15 },
    { wch: 16 },
    { wch: 16 },
    { wch: 8 },
    { wch: 12 },
  ];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Template Opname');
  if (format === 'csv') {
    XLSX.writeFile(wb, 'template-import-stok.csv', { bookType: 'csv' });
  } else {
    XLSX.writeFile(wb, 'template-import-stok.xlsx');
  }
}

/**
 * Generates Master Barang import template (deduplicated by Product Code across all locations):
 * No | Product Name | Product Code | Category | Sub Category | Unit
 */
export function downloadMasterImportTemplate(format: 'xlsx' | 'csv'): void {
  const sampleRows = [
    {
      No: 1,
      'Product Name': 'STANDING LOLLIPOP AKRILIK 18*18 CM (16 LUBANG)',
      'Product Code': 'STO1901',
      Category: 'GUDANG STOCK',
      'Sub Category': 'GUDANG STOCK',
      Unit: 'PCS',
    },
    {
      No: 2,
      'Product Name': 'CANGKIR ESPRESSO HITAM 170 ML + PIRING ALAS',
      'Product Code': 'STO1781',
      Category: 'GUDANG STOCK',
      'Sub Category': 'GUDANG STOCK',
      Unit: 'PCS',
    },
    {
      No: 3,
      'Product Name': 'BOWL KERAMIK PUTIH 6 INCI',
      'Product Code': 'STO2100',
      Category: 'Keramik',
      'Sub Category': 'GUDANG STOCK',
      Unit: 'PCS',
    },
  ];
  const ws = XLSX.utils.json_to_sheet(sampleRows);
  ws['!cols'] = [
    { wch: 6 },
    { wch: 46 },
    { wch: 15 },
    { wch: 16 },
    { wch: 16 },
    { wch: 8 },
  ];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Template Master');
  if (format === 'csv') {
    XLSX.writeFile(wb, 'template-import-master.csv', { bookType: 'csv' });
  } else {
    XLSX.writeFile(wb, 'template-import-master.xlsx');
  }
}

/**
 * Exports stock strictly in Photo 2 template format:
 * No | Product Name | Product Code | Category | Sub Category | Unit | Opname Qty
 */
export function exportOpnameTemplateFormat(
  items: InventoryItem[],
  ledgerByKey: Map<string, StockLedger>,
  locationId: string,
  locations: LocationDoc[],
  format: 'xlsx' | 'csv'
): void {
  const activeLocs = locations.filter((l) => l.active);
  const rows = items.map((item, idx) => {
    const qty =
      locationId === 'all'
        ? activeLocs.reduce(
            (sum, loc) => sum + (ledgerByKey.get(`${item.kodeStok}__${loc.id}`)?.fisik ?? 0),
            0
          )
        : (ledgerByKey.get(`${item.kodeStok}__${locationId}`)?.fisik ?? 0);

    return {
      No: idx + 1,
      'Product Name': item.name,
      'Product Code': item.kodeStok,
      Category: item.category,
      'Sub Category': item.subCategory || item.category,
      Unit: item.unit,
      'Opname Qty': qty,
    };
  });

  const ws = XLSX.utils.json_to_sheet(rows);
  ws['!cols'] = [
    { wch: 6 },
    { wch: 46 },
    { wch: 15 },
    { wch: 16 },
    { wch: 16 },
    { wch: 8 },
    { wch: 12 },
  ];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Opname Stock');
  const stamp = new Date().toISOString().slice(0, 10);
  if (format === 'csv') {
    XLSX.writeFile(wb, `export-opname-stok-${stamp}.csv`, { bookType: 'csv' });
  } else {
    XLSX.writeFile(wb, `export-opname-stok-${stamp}.xlsx`);
  }
}

/**
 * Exports simplified Daftar Inventory stock check report for a chosen location & date:
 * No | Kode Stok | Nama Item | Fisik Awal | Fisik Setelah Pengecekan | Selisih
 */
export function exportStockCheckReport(
  rows: {
    no: number;
    kodeStok: string;
    name: string;
    fisikAwal: number;
    fisikSesudah: number | null;
  }[],
  locationLabel: string,
  checkDate: string,
  format: 'xlsx' | 'csv'
): void {
  const sheetRows = rows.map((r) => ({
    No: r.no,
    'Kode Stok': r.kodeStok,
    'Nama Item': r.name,
    'Fisik Awal': r.fisikAwal,
    'Fisik Setelah Pengecekan': r.fisikSesudah === null ? '' : r.fisikSesudah,
    Selisih: r.fisikSesudah === null ? '' : r.fisikSesudah - r.fisikAwal,
  }));

  const ws = XLSX.utils.json_to_sheet(sheetRows);
  ws['!cols'] = [
    { wch: 6 },
    { wch: 16 },
    { wch: 44 },
    { wch: 14 },
    { wch: 24 },
    { wch: 12 },
  ];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Pengecekan Stok');
  const safeLoc = locationLabel.replace(/[^a-zA-Z0-9-_]/g, '_').slice(0, 24) || 'lokasi';
  if (format === 'csv') {
    XLSX.writeFile(wb, `daftar-inventory-${safeLoc}-${checkDate}.csv`, { bookType: 'csv' });
  } else {
    XLSX.writeFile(wb, `daftar-inventory-${safeLoc}-${checkDate}.xlsx`);
  }
}

/**
 * Exports full Daftar Inventory report (legacy summary export).
 */
export function exportDaftarInventoryReport(
  items: InventoryItem[],
  ledgerByKey: Map<string, StockLedger>,
  locationId: string,
  locations: LocationDoc[],
  format: 'xlsx' | 'csv'
): void {
  const activeLocs = locations.filter((l) => l.active);
  const rows = items.map((item, idx) => {
    const ledgers =
      locationId === 'all'
        ? activeLocs
            .map((l) => ledgerByKey.get(`${item.kodeStok}__${l.id}`))
            .filter((x): x is StockLedger => Boolean(x))
        : [ledgerByKey.get(`${item.kodeStok}__${locationId}`)].filter(
            (x): x is StockLedger => Boolean(x)
          );

    const awal = ledgers.reduce((s, l) => s + l.awal, 0);
    const fisik = ledgers.reduce((s, l) => s + l.fisik, 0);
    const selisih = fisik - awal;

    return {
      No: idx + 1,
      'Kode Stok': item.kodeStok,
      'Nama Item': item.name,
      'Fisik Awal': awal,
      'Fisik Setelah Pengecekan': fisik,
      Selisih: selisih,
    };
  });

  const ws = XLSX.utils.json_to_sheet(rows);
  ws['!cols'] = [
    { wch: 6 },
    { wch: 16 },
    { wch: 44 },
    { wch: 14 },
    { wch: 24 },
    { wch: 12 },
  ];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Daftar Inventory');
  const stamp = new Date().toISOString().slice(0, 10);
  if (format === 'csv') {
    XLSX.writeFile(wb, `daftar-inventory-${stamp}.csv`, { bookType: 'csv' });
  } else {
    XLSX.writeFile(wb, `daftar-inventory-${stamp}.xlsx`);
  }
}

export function exportMutationsReport(
  mutations: StockMutation[],
  locationById: Map<string, LocationDoc>,
  format: 'xlsx' | 'csv'
): void {
  const rows = mutations.map((m) => {
    const loc = locationById.get(m.locationId);
    return {
      Waktu: m.pendingSync ? 'Menunggu Sinkron' : new Date(m.createdAt).toLocaleString('id-ID'),
      'Kode Stok': m.kodeStok,
      'Nama Item': m.itemName,
      Lokasi: loc ? `${loc.code} - ${loc.name}` : m.locationId,
      'Jenis Mutasi': MUTATION_TYPE_LABELS[m.type],
      'Stok Awal': m.qtyBefore,
      Perubahan: m.delta,
      'Stok Akhir': m.qtyAfter,
      Referensi: m.referenceCode,
      Petugas: m.actorName,
      'Sumber Input': m.syncedFromOffline
        ? m.pendingSync
          ? 'Offline (Menunggu Sinkron)'
          : 'Input Offline (Telat Sinkron)'
        : 'Online',
      'Waktu Input Offline': m.offlineRecordedAt
        ? new Date(m.offlineRecordedAt).toLocaleString('id-ID')
        : '-',
      'Keterlambatan Sinkron': m.syncedFromOffline
        ? m.pendingSync
          ? 'Menunggu Sinkron'
          : formatSyncDelay(m.syncDelaySeconds)
        : '-',
      Catatan: m.notes,
    };
  });

  const ws = XLSX.utils.json_to_sheet(rows);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Laporan Mutasi');
  const stamp = new Date().toISOString().slice(0, 10);
  if (format === 'csv') {
    XLSX.writeFile(wb, `laporan-mutasi-stok-${stamp}.csv`, { bookType: 'csv' });
  } else {
    XLSX.writeFile(wb, `laporan-mutasi-stok-${stamp}.xlsx`);
  }
}

export function exportTransfersReport(
  transfers: StockTransfer[],
  locationById: Map<string, LocationDoc>,
  format: 'xlsx' | 'csv'
): void {
  const rows = transfers.map((t) => {
    const fromLoc = locationById.get(t.fromLocationId);
    const toLoc = locationById.get(t.toLocationId);
    return {
      'Kode Transfer': t.transferCode,
      Waktu: t.pendingSync ? 'Menunggu Sinkron' : new Date(t.createdAt).toLocaleString('id-ID'),
      'Kode Stok': t.kodeStok,
      'Nama Item': t.itemName,
      'Lokasi Asal': fromLoc ? `${fromLoc.code} - ${fromLoc.name}` : t.fromLocationId,
      'Lokasi Tujuan': toLoc ? `${toLoc.code} - ${toLoc.name}` : t.toLocationId,
      Qty: t.qty,
      Petugas: t.createdByName,
      'Sumber Input': t.syncedFromOffline
        ? t.pendingSync
          ? 'Offline (Menunggu Sinkron)'
          : 'Input Offline (Telat Sinkron)'
        : 'Online',
      'Waktu Input Offline': t.offlineRecordedAt
        ? new Date(t.offlineRecordedAt).toLocaleString('id-ID')
        : '-',
      'Keterlambatan Sinkron': t.syncedFromOffline
        ? t.pendingSync
          ? 'Menunggu Sinkron'
          : formatSyncDelay(t.syncDelaySeconds)
        : '-',
      Catatan: t.notes,
    };
  });

  const ws = XLSX.utils.json_to_sheet(rows);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Riwayat Transfer');
  const stamp = new Date().toISOString().slice(0, 10);
  if (format === 'csv') {
    XLSX.writeFile(wb, `riwayat-transfer-stok-${stamp}.csv`, { bookType: 'csv' });
  } else {
    XLSX.writeFile(wb, `riwayat-transfer-stok-${stamp}.xlsx`);
  }
}
