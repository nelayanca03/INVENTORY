import React from 'react';
import { ArrowLeftRight, Edit3, Lock, PlusCircle, Trash2, X } from 'lucide-react';
import {
  MUTATION_TYPE_LABELS,
  canUserAccessLocation,
  computeSaldoAkhir,
  formatLedgerQty,
  type InventoryItem,
  type LocationDoc,
  type StockLedger,
  type StockMutation,
  type UserProfile,
} from '../types';
import { ItemPhoto } from './ItemPhoto';

interface ItemDetailDrawerProps {
  item: InventoryItem;
  locations: LocationDoc[];
  ledgerByKey: Map<string, StockLedger>;
  mutations: StockMutation[];
  profile: UserProfile;
  onClose: () => void;
  onEditItem: (item: InventoryItem) => void;
  onAdjustStock: (item: InventoryItem, locationId?: string) => void;
  onTransferItem: (item: InventoryItem) => void;
  onDeleteItem?: (item: InventoryItem) => void;
}

export const ItemDetailDrawer: React.FC<ItemDetailDrawerProps> = ({
  item,
  locations,
  ledgerByKey,
  mutations,
  profile,
  onClose,
  onEditItem,
  onAdjustStock,
  onTransferItem,
  onDeleteItem,
}) => {
  const activeLocations = locations.filter((l) => l.active);
  const locationById = new Map(locations.map((l) => [l.id, l]));

  const totalSaldo = activeLocations.reduce(
    (sum, loc) => sum + computeSaldoAkhir(ledgerByKey.get(`${item.kodeStok}__${loc.id}`)),
    0
  );
  const totalFisik = activeLocations.reduce(
    (sum, loc) => sum + (ledgerByKey.get(`${item.kodeStok}__${loc.id}`)?.fisik ?? 0),
    0
  );
  const itemMutations = mutations.filter((m) => m.kodeStok === item.kodeStok).slice(0, 12);

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-slate-900/40"
      onClick={onClose}
    >
      <div
        className="w-full max-w-xl bg-white h-full border-l border-slate-200 flex flex-col overflow-hidden shadow-xl"
        role="dialog"
        aria-modal="true"
        aria-label={`Detail ${item.name}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3 px-5 sm:px-6 py-4 border-b border-slate-200 shrink-0">
          <div className="min-w-0">
            <div className="font-mono text-xs font-semibold text-blue-700">{item.kodeStok}</div>
            <h2 className="text-base font-semibold text-slate-900 truncate">{item.name}</h2>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => onEditItem(item)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-200 rounded-lg hover:bg-slate-50 cursor-pointer whitespace-nowrap"
            >
              <Edit3 className="w-3.5 h-3.5" />
              Ubah
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-2 text-slate-400 hover:text-slate-700 rounded-lg hover:bg-slate-100 cursor-pointer"
              aria-label="Tutup panel"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-5 sm:p-6 space-y-6">
          <div className="grid grid-cols-1 sm:grid-cols-[200px_1fr] gap-5 items-start">
            <ItemPhoto
              photoUrl={item.photoUrl}
              alt={item.name}
              sku={item.kodeStok}
              className="w-full aspect-[4/3] rounded-xl border border-slate-200"
            />
            <div className="space-y-3 min-w-0">
              <div className="text-xs text-slate-500">
                {item.category} · {item.subCategory} · {item.unit}
              </div>
              <div>
                <div className="text-xs text-slate-500">Total Saldo Akhir (Semua Lokasi)</div>
                <div className="text-3xl font-mono tabular-nums font-bold text-slate-900 mt-0.5">
                  {totalSaldo}{' '}
                  <span className="text-sm font-sans font-normal text-slate-500">{item.unit}</span>
                </div>
                <div className="text-xs text-slate-600 mt-1 font-mono tabular-nums">
                  Fisik: {totalFisik} · @Harga: Rp {item.unitPrice.toLocaleString('id-ID')}
                </div>
              </div>
              {item.description && (
                <p className="text-xs text-slate-600 leading-relaxed">{item.description}</p>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <button
              type="button"
              onClick={() => onAdjustStock(item)}
              className="inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 cursor-pointer whitespace-nowrap"
            >
              <PlusCircle className="w-4 h-4 shrink-0" />
              Input / Opname Stok
            </button>
            <button
              type="button"
              onClick={() => onTransferItem(item)}
              className="inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-medium text-slate-900 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 cursor-pointer whitespace-nowrap"
            >
              <ArrowLeftRight className="w-4 h-4 shrink-0" />
              Transfer Langsung
            </button>
          </div>

          <div>
            <h3 className="text-xs font-semibold text-slate-900 mb-3">
              Rincian Stok per Lokasi (Kode Stok: {item.kodeStok})
            </h3>
            <div className="border border-slate-200 rounded-lg divide-y divide-slate-100">
              {activeLocations.map((loc) => {
                const l = ledgerByKey.get(`${item.kodeStok}__${loc.id}`);
                const saldo = computeSaldoAkhir(l);
                const fisik = l?.fisik ?? 0;
                const diff = fisik - saldo;
                const canEditLoc = canUserAccessLocation(profile, loc.id);
                return (
                  <div
                    key={loc.id}
                    className="flex items-center justify-between gap-4 px-4 py-3 hover:bg-slate-50/70"
                  >
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-slate-900 truncate">{loc.name}</div>
                      <div className="text-xs text-slate-500 font-mono">
                        {loc.code} · Awal: {l?.awal ?? 0} · Masuk: {l?.barangMasuk ?? 0} · Fisik:{' '}
                        {fisik}
                        {diff !== 0 ? ` · Selisih: ${formatLedgerQty(diff)}` : ''}
                      </div>
                    </div>
                    <div className="flex items-center gap-3 shrink-0">
                      <span className="font-mono tabular-nums text-base font-semibold text-slate-900">
                        {saldo}
                      </span>
                      {canEditLoc && (
                        <button
                          type="button"
                          onClick={() => onAdjustStock(item, loc.id)}
                          className="px-2.5 py-1 text-xs font-medium text-blue-700 hover:bg-blue-50 rounded-md whitespace-nowrap cursor-pointer"
                        >
                          Input
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {profile.role === 'central_admin' && (
            <div>
              <h3 className="text-xs font-semibold text-slate-900 mb-3">
                Riwayat Mutasi Terbaru ({itemMutations.length})
              </h3>
              {itemMutations.length === 0 ? (
                <p className="text-xs text-slate-500 py-4 text-center border border-slate-200 rounded-lg">
                  Belum ada mutasi tercatat untuk kode stok ini.
                </p>
              ) : (
                <div className="border border-slate-200 rounded-lg divide-y divide-slate-100">
                  {itemMutations.map((m) => {
                    const loc = locationById.get(m.locationId);
                    return (
                      <div key={m.id} className="px-4 py-3 flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <div className="text-xs font-medium text-slate-900">
                            {MUTATION_TYPE_LABELS[m.type]} · {loc?.code || m.locationId}
                          </div>
                          <div className="text-[11px] text-slate-500 mt-0.5 truncate">
                            {m.actorName} ·{' '}
                            {new Date(m.createdAt).toLocaleString('id-ID', {
                              dateStyle: 'medium',
                              timeStyle: 'short',
                            })}
                          </div>
                          {m.notes && (
                            <div className="text-[11px] text-slate-600 mt-1">{m.notes}</div>
                          )}
                        </div>
                        <div className="text-right shrink-0">
                          <div
                            className={`font-mono tabular-nums text-xs font-semibold ${
                              m.delta > 0
                                ? 'text-emerald-700'
                                : m.delta < 0
                                  ? 'text-red-700'
                                  : 'text-slate-600'
                            }`}
                          >
                            {m.delta > 0 ? `+${m.delta}` : m.delta}
                          </div>
                          <div className="font-mono tabular-nums text-[11px] text-slate-500">
                            Akhir: {m.qtyAfter}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        {profile.role !== 'branch_staff' && onDeleteItem && (
          <div className="px-5 sm:px-6 py-3.5 bg-slate-50 border-t border-slate-200 flex items-center justify-between gap-3 shrink-0">
            <div className="flex items-center gap-1.5 text-[11px] text-slate-500 min-w-0">
              <Lock className="w-3.5 h-3.5 text-red-500 shrink-0" />
              <span className="truncate">Penghapusan barang memerlukan verifikasi password</span>
            </div>
            <button
              type="button"
              onClick={() => onDeleteItem(item)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-red-700 bg-white border border-red-200 hover:bg-red-50 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Hapus Barang Ini
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
