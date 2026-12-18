import React, { useMemo, useState } from 'react';
import {
  ArrowLeft,
  Calendar,
  Eye,
  Layers,
  Lock,
  MapPin,
  Radio,
  Search,
  Users,
  X,
} from 'lucide-react';
import {
  canUserAccessLocation,
  type InventoryItem,
  type LocationDoc,
  type OpnameLiveEntry,
  type OpnameSession,
  type StockLedger,
  type UserProfile,
} from '../types';
import { ItemPhoto } from './ItemPhoto';
import { DateRangePicker } from './DateRangePicker';
import { buildPriorOpnameCarryForwardMap, resolveOpeningStock } from '../lib/opnameCarryForward';

interface OpnameLiveResultsPanelProps {
  items: InventoryItem[];
  locations: LocationDoc[];
  ledgerByKey: Map<string, StockLedger>;
  opnameLiveEntries: OpnameLiveEntry[];
  opnameSessions: OpnameSession[];
  profile: UserProfile;
  selectedLocationId: string;
  checkDate: string;
  lockedOpnameLocationId?: string;
  onChangeLocation: (locationId: string) => void;
  onChangeDate: (date: string) => void;
  onBackToInput?: () => void;
}

interface AggregatedLiveItem {
  kodeStok: string;
  item: InventoryItem | null;
  itemName: string;
  unit: string;
  fisikAwal: number;
  totalLive: number;
  selisih: number;
  lastUpdatedAt: string;
  hasOtherContributor: boolean;
  hasSelfContributor: boolean;
  sections: { section: string; qty: number; count: number }[];
  contributors: {
    actorId: string;
    actorName: string;
    isSelf: boolean;
    totalDelta: number;
    bySection: { section: string; qty: number }[];
    lastAt: string;
  }[];
  entries: OpnameLiveEntry[];
}

export const OpnameLiveResultsPanel: React.FC<OpnameLiveResultsPanelProps> = ({
  items,
  locations,
  ledgerByKey,
  opnameLiveEntries,
  opnameSessions,
  profile,
  selectedLocationId,
  checkDate,
  lockedOpnameLocationId,
  onChangeLocation,
  onChangeDate,
  onBackToInput,
}) => {
  const activeLocations = useMemo(() => locations.filter((l) => l.active), [locations]);

  const effectiveLocId = useMemo(() => {
    if (selectedLocationId && activeLocations.some((l) => l.id === selectedLocationId)) {
      return selectedLocationId;
    }
    return lockedOpnameLocationId || activeLocations[0]?.id || '';
  }, [selectedLocationId, activeLocations, lockedOpnameLocationId]);

  const selectedLocation = useMemo(
    () => activeLocations.find((l) => l.id === effectiveLocId) || null,
    [activeLocations, effectiveLocId]
  );

  const lockedLocation = useMemo(
    () =>
      lockedOpnameLocationId
        ? activeLocations.find((l) => l.id === lockedOpnameLocationId) || null
        : null,
    [activeLocations, lockedOpnameLocationId]
  );

  const hasRoleInputAccess = canUserAccessLocation(profile, effectiveLocId);
  const isLockedByOtherLocation = Boolean(
    lockedOpnameLocationId && effectiveLocId && effectiveLocId !== lockedOpnameLocationId
  );
  const isViewOnly = !hasRoleInputAccess || isLockedByOtherLocation;

  const [sectionFilter, setSectionFilter] = useState<string>('all');
  const [contributorFilter, setContributorFilter] = useState<'all' | 'others' | 'self' | string>(
    'all'
  );
  const [searchQuery, setSearchQuery] = useState('');

  const itemByCode = useMemo(() => new Map(items.map((i) => [i.kodeStok, i])), [items]);

  const highlightedDates = useMemo(() => {
    const dates = new Set<string>();
    for (const s of opnameSessions) {
      if (s.locationId === effectiveLocId) dates.add(s.checkDate);
    }
    for (const e of opnameLiveEntries) {
      if (e.locationId === effectiveLocId) dates.add(e.checkDate);
    }
    return dates;
  }, [opnameSessions, opnameLiveEntries, effectiveLocId]);

  // All live entries for the selected location & date
  const scopedEntries = useMemo(
    () =>
      opnameLiveEntries.filter(
        (e) => e.locationId === effectiveLocId && e.checkDate === checkDate
      ),
    [opnameLiveEntries, effectiveLocId, checkDate]
  );

  const savedSessionForDate = useMemo(
    () =>
      opnameSessions.find(
        (s) => s.locationId === effectiveLocId && s.checkDate === checkDate
      ) || null,
    [opnameSessions, effectiveLocId, checkDate]
  );

  const savedAwalByCode = useMemo(() => {
    const map = new Map<string, number>();
    if (savedSessionForDate) {
      for (const entry of savedSessionForDate.entries) {
        map.set(entry.kodeStok, entry.fisikAwal);
      }
    }
    return map;
  }, [savedSessionForDate]);

  const priorCarryForwardMap = useMemo(
    () =>
      buildPriorOpnameCarryForwardMap({
        opnameSessions,
        opnameLiveEntries,
        locationId: effectiveLocId,
        beforeDate: checkDate,
      }),
    [opnameSessions, opnameLiveEntries, effectiveLocId, checkDate]
  );

  // Unique contributors active in this location & date
  const activeContributors = useMemo(() => {
    const map = new Map<
      string,
      { actorId: string; actorName: string; isSelf: boolean; entryCount: number; netQty: number }
    >();
    for (const e of scopedEntries) {
      const existing = map.get(e.actorId) || {
        actorId: e.actorId,
        actorName: e.actorName || 'Petugas',
        isSelf: e.actorId === profile.id,
        entryCount: 0,
        netQty: 0,
      };
      existing.entryCount += 1;
      existing.netQty += e.delta;
      map.set(e.actorId, existing);
    }
    return Array.from(map.values()).sort((a, b) => b.entryCount - a.entryCount);
  }, [scopedEntries, profile.id]);

  // Section summary cards (configured location sections + any ad-hoc sections present in entries)
  const sectionSummaries = useMemo(() => {
    const configured = selectedLocation?.sections || [];
    const order: string[] = [...configured];
    const map = new Map<
      string,
      {
        section: string;
        itemCodes: Set<string>;
        totalQty: number;
        entryCount: number;
        contributors: Map<string, { actorName: string; isSelf: boolean; qty: number }>;
      }
    >();

    const ensureSec = (name: string) => {
      if (!map.has(name)) {
        map.set(name, {
          section: name,
          itemCodes: new Set<string>(),
          totalQty: 0,
          entryCount: 0,
          contributors: new Map(),
        });
      }
      return map.get(name)!;
    };

    for (const sec of configured) ensureSec(sec);

    for (const e of scopedEntries) {
      const secName = (e.section || '').trim() || 'Umum / Tanpa Bagian';
      if (!order.includes(secName)) order.push(secName);
      const bucket = ensureSec(secName);
      bucket.itemCodes.add(e.kodeStok);
      bucket.totalQty += e.delta;
      bucket.entryCount += 1;
      const actor = bucket.contributors.get(e.actorId) || {
        actorName: e.actorName || 'Petugas',
        isSelf: e.actorId === profile.id,
        qty: 0,
      };
      actor.qty += e.delta;
      bucket.contributors.set(e.actorId, actor);
    }

    return order.map((secName) => {
      const b = map.get(secName)!;
      return {
        section: b.section,
        itemCount: b.itemCodes.size,
        totalQty: Math.max(0, b.totalQty),
        entryCount: b.entryCount,
        contributors: Array.from(b.contributors.entries()).map(([actorId, info]) => ({
          actorId,
          ...info,
        })),
      };
    });
  }, [selectedLocation, scopedEntries, profile.id]);

  // Per-item aggregated live results
  const aggregatedItems = useMemo<AggregatedLiveItem[]>(() => {
    const byCode = new Map<string, OpnameLiveEntry[]>();
    for (const e of scopedEntries) {
      const list = byCode.get(e.kodeStok) || [];
      list.push(e);
      byCode.set(e.kodeStok, list);
    }

    const result: AggregatedLiveItem[] = [];
    for (const [kodeStok, entries] of byCode.entries()) {
      const item = itemByCode.get(kodeStok) || null;
      const ledger = ledgerByKey.get(`${kodeStok}__${effectiveLocId}`);
      const fisikAwal = resolveOpeningStock({
        kodeStok,
        savedFisikAwal: savedAwalByCode.get(kodeStok),
        priorCarryForwardMap,
        ledger,
      });

      const secMap = new Map<string, { qty: number; count: number }>();
      const contribMap = new Map<
        string,
        {
          actorId: string;
          actorName: string;
          isSelf: boolean;
          totalDelta: number;
          secTotals: Map<string, number>;
          lastAt: string;
        }
      >();

      let rawSum = 0;
      let lastUpdatedAt = '';
      let hasOtherContributor = false;
      let hasSelfContributor = false;

      for (const e of entries) {
        rawSum += e.delta;
        if (!lastUpdatedAt || e.createdAt > lastUpdatedAt) {
          lastUpdatedAt = e.createdAt;
        }
        const isSelf = e.actorId === profile.id;
        if (isSelf) hasSelfContributor = true;
        else hasOtherContributor = true;

        const secName = (e.section || '').trim() || 'Umum / Tanpa Bagian';
        const secPrev = secMap.get(secName) || { qty: 0, count: 0 };
        secPrev.qty += e.delta;
        secPrev.count += 1;
        secMap.set(secName, secPrev);

        const cPrev = contribMap.get(e.actorId) || {
          actorId: e.actorId,
          actorName: e.actorName || 'Petugas',
          isSelf,
          totalDelta: 0,
          secTotals: new Map<string, number>(),
          lastAt: e.createdAt,
        };
        cPrev.totalDelta += e.delta;
        cPrev.secTotals.set(secName, (cPrev.secTotals.get(secName) ?? 0) + e.delta);
        if (e.createdAt > cPrev.lastAt) cPrev.lastAt = e.createdAt;
        contribMap.set(e.actorId, cPrev);
      }

      const totalLive = Math.max(0, rawSum);
      result.push({
        kodeStok,
        item,
        itemName: item?.name || entries[0]?.itemName || kodeStok,
        unit: item?.unit || 'PCS',
        fisikAwal,
        totalLive,
        selisih: totalLive - fisikAwal,
        lastUpdatedAt,
        hasOtherContributor,
        hasSelfContributor,
        sections: Array.from(secMap.entries()).map(([section, data]) => ({
          section,
          qty: data.qty,
          count: data.count,
        })),
        contributors: Array.from(contribMap.values())
          .map((c) => ({
            actorId: c.actorId,
            actorName: c.actorName,
            isSelf: c.isSelf,
            totalDelta: c.totalDelta,
            bySection: Array.from(c.secTotals.entries()).map(([section, qty]) => ({
              section,
              qty,
            })),
            lastAt: c.lastAt,
          }))
          .sort((a, b) => (a.isSelf === b.isSelf ? b.lastAt.localeCompare(a.lastAt) : a.isSelf ? 1 : -1)),
        entries,
      });
    }

    return result.sort((a, b) => b.lastUpdatedAt.localeCompare(a.lastUpdatedAt));
  }, [
    scopedEntries,
    itemByCode,
    ledgerByKey,
    effectiveLocId,
    profile.id,
    savedAwalByCode,
    priorCarryForwardMap,
  ]);

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return aggregatedItems.filter((row) => {
      if (sectionFilter !== 'all') {
        if (!row.sections.some((s) => s.section === sectionFilter)) return false;
      }
      if (contributorFilter === 'others') {
        if (!row.hasOtherContributor) return false;
      } else if (contributorFilter === 'self') {
        if (!row.hasSelfContributor) return false;
      } else if (contributorFilter !== 'all') {
        if (!row.contributors.some((c) => c.actorId === contributorFilter)) return false;
      }
      if (q) {
        const matchCode = row.kodeStok.toLowerCase().includes(q);
        const matchName = row.itemName.toLowerCase().includes(q);
        const matchSec = row.sections.some((s) => s.section.toLowerCase().includes(q));
        const matchActor = row.contributors.some((c) => c.actorName.toLowerCase().includes(q));
        if (!matchCode && !matchName && !matchSec && !matchActor) return false;
      }
      return true;
    });
  }, [aggregatedItems, sectionFilter, contributorFilter, searchQuery]);

  const totalLiveQtyAll = useMemo(
    () => aggregatedItems.reduce((sum, r) => sum + r.totalLive, 0),
    [aggregatedItems]
  );

  const othersItemsCount = useMemo(
    () => aggregatedItems.filter((r) => r.hasOtherContributor).length,
    [aggregatedItems]
  );

  const activeSectionsCount = useMemo(
    () => sectionSummaries.filter((s) => s.entryCount > 0).length,
    [sectionSummaries]
  );

  return (
    <div className="space-y-4">
      {/* Top Controls: Location Switcher (showing View-Only badges), Date & Search */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-slate-100">
          <div className="flex items-center gap-2.5">
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-emerald-50 border border-emerald-200 text-xs font-semibold text-emerald-700">
              <span className="relative flex h-2 w-2">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-500 opacity-75" />
                <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-600" />
              </span>
              LIVE
            </span>
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                Hasil Sementara Opname (Real-Time)
              </h3>
              <p className="text-xs text-slate-500">
                Memperbarui otomatis setiap kali Anda atau petugas lain menambah/mengurangi stok per
                bagian.
              </p>
            </div>
          </div>

          {onBackToInput && lockedLocation && (
            <button
              type="button"
              onClick={() => {
                onChangeLocation(lockedLocation.id);
                onBackToInput();
              }}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              Kembali Input ({lockedLocation.code})
            </button>
          )}
        </div>

        {/* View-Only Status Banner for Closed / Inaccessible Locations */}
        {isViewOnly && selectedLocation && (
          <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs text-amber-900">
            <div className="flex items-start gap-2">
              <Eye className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
              <div>
                <span className="font-semibold">
                  Mode Hanya Lihat (View Only) — {selectedLocation.code} ({selectedLocation.name})
                </span>
                <p className="text-amber-800 mt-0.5">
                  {!hasRoleInputAccess
                    ? 'Akun Anda tidak memiliki izin input di lokasi ini, sehingga lokasi ini ditutup untuk input dan hanya menampilkan hasil sementara secara live.'
                    : `Lokasi ini ditutup sementara untuk input karena Anda sedang menjalankan opname di ${lockedLocation?.code} — ${lockedLocation?.name}.`}
                </p>
              </div>
            </div>
            {lockedLocation && onBackToInput && (
              <button
                type="button"
                onClick={() => {
                  onChangeLocation(lockedLocation.id);
                  onBackToInput();
                }}
                className="px-3 py-1.5 text-xs font-semibold text-amber-900 bg-white border border-amber-300 hover:bg-amber-100 rounded-md whitespace-nowrap shrink-0 cursor-pointer"
              >
                Buka Input {lockedLocation.code}
              </button>
            )}
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-[280px_220px_1fr] gap-3 items-end">
          <div>
            <label className="flex items-center gap-1.5 text-xs font-semibold text-slate-700 mb-1.5">
              <MapPin className="w-3.5 h-3.5 text-blue-600" />
              Lokasi yang Dipantau
            </label>
            <select
              value={effectiveLocId}
              onChange={(e) => {
                onChangeLocation(e.target.value);
                setSectionFilter('all');
                setContributorFilter('all');
              }}
              className="w-full px-3 py-2 text-sm font-medium bg-white border border-slate-200 rounded-lg text-slate-900"
            >
              {activeLocations.map((loc) => {
                const canInput =
                  canUserAccessLocation(profile, loc.id) &&
                  (!lockedOpnameLocationId || loc.id === lockedOpnameLocationId);
                return (
                  <option key={loc.id} value={loc.id}>
                    {loc.code} — {loc.name} {canInput ? '(Aktif Input)' : '(Hanya Lihat / View Only)'}
                  </option>
                );
              })}
            </select>
          </div>

          <div>
            <label className="flex items-center gap-1.5 text-xs font-semibold text-slate-700 mb-1.5">
              <Calendar className="w-3.5 h-3.5 text-blue-600" />
              Tanggal Opname
            </label>
            <DateRangePicker
              value={{ start: checkDate, end: checkDate }}
              onChange={(next) => {
                const chosen = next.end || next.start;
                if (chosen) onChangeDate(chosen);
              }}
              highlightedDates={highlightedDates}
            />
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1.5">
              Cari Barang, Bagian, atau Nama Petugas
            </label>
            <div className="relative flex items-center">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Cari Kode Stok, nama barang, lantai, atau petugas..."
                className="w-full pl-9 pr-9 py-2 text-sm bg-slate-50 border border-slate-200 rounded-lg focus:bg-white focus:outline-none focus:border-blue-600"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  aria-label="Hapus pencarian"
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* 4-Column Live KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 bg-white border border-slate-200 rounded-xl divide-y lg:divide-y-0 lg:divide-x divide-slate-200">
        <div className="p-4">
          <div className="text-xs font-medium text-slate-500">Barang Terhitung (Live)</div>
          <div className="mt-1 text-2xl font-mono tabular-nums font-bold text-slate-900">
            {aggregatedItems.length.toLocaleString('id-ID')}
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500">
            {scopedEntries.length} input tercatat hari ini
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs font-medium text-slate-500">Total Fisik Sementara</div>
          <div className="mt-1 text-2xl font-mono tabular-nums font-bold text-blue-700">
            {totalLiveQtyAll.toLocaleString('id-ID')}
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500">Gabungan semua bagian &amp; petugas</div>
        </div>
        <div className="p-4">
          <div className="text-xs font-medium text-slate-500">Bagian / Lantai Terisi</div>
          <div className="mt-1 text-2xl font-mono tabular-nums font-bold text-slate-900">
            {activeSectionsCount}
            {sectionSummaries.length > 0 && (
              <span className="text-sm font-normal text-slate-400">
                /{sectionSummaries.length}
              </span>
            )}
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500">Bagian yang sudah ada input</div>
        </div>
        <div className="p-4">
          <div className="text-xs font-medium text-slate-500">Petugas Aktif</div>
          <div className="mt-1 text-2xl font-mono tabular-nums font-bold text-emerald-700">
            {activeContributors.length}
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500 truncate">
            {othersItemsCount > 0
              ? `${othersItemsCount} barang sudah diinput orang lain`
              : activeContributors.length > 0
                ? 'Semua input sejauh ini oleh Anda'
                : 'Menunggu input tim...'}
          </div>
        </div>
      </div>

      {/* Ringkasan per Bagian / Lantai */}
      {sectionSummaries.length > 0 && (
        <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-800">
              <Layers className="w-4 h-4 text-blue-600" />
              Ringkasan Hasil Sementara per Bagian / Lantai
            </div>
            {sectionFilter !== 'all' && (
              <button
                type="button"
                onClick={() => setSectionFilter('all')}
                className="text-xs font-medium text-blue-700 hover:underline cursor-pointer"
              >
                Tampilkan Semua Bagian
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {sectionSummaries.map((sec) => {
              const isSelected = sectionFilter === sec.section;
              return (
                <button
                  key={sec.section}
                  type="button"
                  onClick={() => setSectionFilter(isSelected ? 'all' : sec.section)}
                  className={`text-left rounded-xl border p-3.5 transition-colors cursor-pointer space-y-2 ${
                    isSelected
                      ? 'border-blue-600 bg-blue-50/50 ring-1 ring-blue-600'
                      : sec.entryCount > 0
                        ? 'border-slate-200 bg-white hover:border-blue-400'
                        : 'border-dashed border-slate-200 bg-slate-50/60 hover:border-slate-300'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-slate-900 truncate">
                      {sec.section}
                    </span>
                    <span
                      className={`font-mono tabular-nums text-sm font-bold ${
                        sec.entryCount > 0 ? 'text-blue-700' : 'text-slate-400'
                      }`}
                    >
                      {sec.totalQty.toLocaleString('id-ID')}
                    </span>
                  </div>
                  <div className="text-[11px] text-slate-500">
                    {sec.entryCount > 0
                      ? `${sec.itemCount} barang · ${sec.entryCount}× input`
                      : 'Belum ada input di bagian ini'}
                  </div>
                  {sec.contributors.length > 0 && (
                    <div className="flex flex-wrap gap-1 pt-1 border-t border-slate-100">
                      {sec.contributors.map((c) => (
                        <span
                          key={c.actorId}
                          className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium ${
                            c.isSelf
                              ? 'bg-slate-100 text-slate-700'
                              : 'bg-indigo-50 text-indigo-800 border border-indigo-200'
                          }`}
                        >
                          <span>{c.isSelf ? 'Anda' : c.actorName}</span>
                          <span className="font-mono font-semibold">
                            {c.qty > 0 ? `+${c.qty}` : c.qty}
                          </span>
                        </span>
                      ))}
                    </div>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Contributor Filter Bar */}
      <div className="bg-white border border-slate-200 rounded-xl px-4 py-3 flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-700 mr-1">
          <Users className="w-3.5 h-3.5 text-blue-600" />
          Filter Penginput:
        </span>
        <button
          type="button"
          onClick={() => setContributorFilter('all')}
          className={`px-2.5 py-1 text-xs font-medium rounded-md border transition-colors cursor-pointer ${
            contributorFilter === 'all'
              ? 'bg-slate-900 border-slate-900 text-white'
              : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
          }`}
        >
          Semua ({aggregatedItems.length})
        </button>
        <button
          type="button"
          onClick={() => setContributorFilter('others')}
          className={`px-2.5 py-1 text-xs font-medium rounded-md border transition-colors cursor-pointer ${
            contributorFilter === 'others'
              ? 'bg-indigo-600 border-indigo-600 text-white'
              : 'bg-indigo-50/70 border-indigo-200 text-indigo-800 hover:bg-indigo-100'
          }`}
        >
          Sudah Diinput Orang Lain ({othersItemsCount})
        </button>
        <button
          type="button"
          onClick={() => setContributorFilter('self')}
          className={`px-2.5 py-1 text-xs font-medium rounded-md border transition-colors cursor-pointer ${
            contributorFilter === 'self'
              ? 'bg-blue-600 border-blue-600 text-white'
              : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
          }`}
        >
          Input Saya
        </button>
        {activeContributors
          .filter((c) => !c.isSelf)
          .map((c) => (
            <button
              key={c.actorId}
              type="button"
              onClick={() =>
                setContributorFilter(contributorFilter === c.actorId ? 'all' : c.actorId)
              }
              className={`px-2.5 py-1 text-xs font-medium rounded-md border transition-colors cursor-pointer ${
                contributorFilter === c.actorId
                  ? 'bg-indigo-600 border-indigo-600 text-white'
                  : 'bg-white border-slate-200 text-slate-700 hover:border-indigo-300'
              }`}
            >
              {c.actorName} ({c.entryCount}×)
            </button>
          ))}
      </div>

      {/* Live Item Results List */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        {filteredItems.length === 0 ? (
          <div className="p-10 text-center space-y-2">
            <Radio className="w-7 h-7 text-slate-300 mx-auto" />
            <p className="text-sm font-semibold text-slate-900">
              {aggregatedItems.length === 0
                ? 'Belum ada input live sementara untuk lokasi & tanggal ini.'
                : 'Tidak ada barang yang cocok dengan filter bagian/penginput saat ini.'}
            </p>
            <p className="text-xs text-slate-500 max-w-md mx-auto">
              {aggregatedItems.length === 0
                ? savedSessionForDate
                  ? `Catatan: sudah ada sesi opname final tersimpan (${savedSessionForDate.entries.length} barang) oleh ${savedSessionForDate.updatedByName}. Input live baru akan langsung muncul di sini secara real-time.`
                  : 'Begitu ada petugas yang menambah atau mengurangi stok di lokasi ini, hasilnya akan langsung muncul live di halaman ini per bagian dan per petugas.'
                : 'Coba ubah filter bagian, filter penginput, atau kata kunci pencarian.'}
            </p>
          </div>
        ) : (
          <div className="divide-y divide-slate-100">
            {filteredItems.map((row) => (
              <div
                key={row.kodeStok}
                className="p-4 sm:px-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4 hover:bg-slate-50/70 transition-colors"
              >
                {/* Left: Photo + Item Identity + Sections + Contributors */}
                <div className="flex items-start gap-3.5 min-w-0 flex-1">
                  <ItemPhoto
                    photoUrl={row.item?.photoUrl ?? ''}
                    alt={row.itemName}
                    sku={row.kodeStok}
                    className="w-16 h-12 rounded-lg shrink-0"
                  />
                  <div className="min-w-0 flex-1 space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-xs font-semibold text-blue-700">
                        {row.kodeStok}
                      </span>
                      <span className="text-sm font-semibold text-slate-900 truncate">
                        {row.itemName}
                      </span>
                      <span className="text-[11px] text-slate-400">· {row.unit}</span>
                      {row.hasOtherContributor && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-indigo-50 border border-indigo-200 text-[10px] font-semibold text-indigo-800">
                          <Users className="w-2.5 h-2.5" />
                          Diinput Orang Lain
                        </span>
                      )}
                      {row.lastUpdatedAt && (
                        <span className="text-[11px] font-mono text-slate-400 ml-auto">
                          {new Date(row.lastUpdatedAt).toLocaleTimeString('id-ID', {
                            hour: '2-digit',
                            minute: '2-digit',
                            second: '2-digit',
                          })}
                        </span>
                      )}
                    </div>

                    {/* Per-Section Breakdown */}
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[11px] font-medium text-slate-500">Per Bagian:</span>
                      {row.sections.map((s) => (
                        <span
                          key={s.section}
                          className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-slate-100 border border-slate-200 text-xs text-slate-800"
                        >
                          <span className="font-medium">{s.section}</span>
                          <span className="font-mono font-bold text-blue-700">
                            {s.qty.toLocaleString('id-ID')}
                          </span>
                        </span>
                      ))}
                    </div>

                    {/* Per-Contributor Breakdown */}
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[11px] font-medium text-slate-500">Petugas:</span>
                      {row.contributors.map((c) => (
                        <span
                          key={c.actorId}
                          className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border text-[11px] ${
                            c.isSelf
                              ? 'bg-white border-slate-200 text-slate-700'
                              : 'bg-indigo-50/80 border-indigo-200 text-indigo-900'
                          }`}
                        >
                          <span className="font-semibold">
                            {c.isSelf ? 'Anda' : c.actorName}
                          </span>
                          <span className="text-[10px] opacity-80">
                            {c.bySection
                              .map(
                                (bs) =>
                                  `${bs.section}: ${bs.qty > 0 ? `+${bs.qty}` : bs.qty}`
                              )
                              .join(', ')}
                          </span>
                        </span>
                      ))}
                    </div>
                  </div>
                </div>

                {/* Right: Awal / Hasil Sementara Live / Selisih */}
                <div className="grid grid-cols-3 bg-slate-50 border border-slate-200 rounded-lg divide-x divide-slate-200 text-center py-2 px-1 shrink-0 min-w-[240px]">
                  <div className="px-2.5">
                    <div className="text-[10px] text-slate-500">Stok Awal</div>
                    <div className="font-mono tabular-nums text-sm font-semibold text-slate-800">
                      {row.fisikAwal.toLocaleString('id-ID')}
                    </div>
                  </div>
                  <div className="px-2.5">
                    <div className="text-[10px] font-medium text-blue-700">Sementara</div>
                    <div className="font-mono tabular-nums text-sm font-bold text-blue-700">
                      {row.totalLive.toLocaleString('id-ID')}
                    </div>
                  </div>
                  <div className="px-2.5">
                    <div className="text-[10px] text-slate-500">Selisih</div>
                    <div
                      className={`font-mono tabular-nums text-sm font-semibold ${
                        row.selisih < 0
                          ? 'text-red-600'
                          : row.selisih > 0
                            ? 'text-emerald-700'
                            : 'text-slate-600'
                      }`}
                    >
                      {row.selisih > 0
                        ? `+${row.selisih.toLocaleString('id-ID')}`
                        : row.selisih.toLocaleString('id-ID')}
                    </div>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Footer note when viewing locked location */}
      {isViewOnly && (
        <div className="flex items-center justify-center gap-1.5 text-[11px] text-slate-500 py-1">
          <Lock className="w-3 h-3" />
          <span>Mode View Only aktif — perubahan stok pada lokasi ini tidak diizinkan.</span>
        </div>
      )}
    </div>
  );
};
