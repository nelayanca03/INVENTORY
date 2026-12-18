import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowLeftRight,
  Building2,
  ClipboardCheck,
  ClipboardList,
  Cloud,
  CloudOff,
  FileSpreadsheet,
  Layers,
  LayoutGrid,
  Lock,
  LogOut,
  Menu,
  Package,
  Plus,
  Radio,
  X,
} from 'lucide-react';
import {
  ROLE_LABELS,
  canUserAccessLocation,
  getUserAllowedLocationIds,
  type AppSnapshot,
  type InventoryItem,
  type StockLedger,
  type UserProfile,
  type ViewTab,
} from './types';
import {
  fetchSnapshot,
  flushOfflineQueue,
  formatErrorMessage,
  isOfflineNow,
  mutateOrQueue,
  setActiveProfile,
  setManualOfflineState,
} from './lib/apiClient';
import {
  ensureUserProfile,
  signOutFirebase,
  subscribeAuthChanges,
  subscribeFirebaseLiveSnapshot,
} from './lib/firebaseBackend';
import {
  listOfflineOps,
  loadCachedSnapshot,
  saveCachedSnapshot,
  subscribeOfflineQueue,
  type OfflineQueuedOp,
} from './lib/offlineStore';
import { applyPendingOpsToSnapshot } from './lib/offlineOptimistic';
import { setActiveCloudinaryConfig } from './lib/photoCache';
import { useOnlineStatus } from './hooks/useOnlineStatus';
import { LoginScreen } from './components/LoginScreen';
import { InventoryView } from './components/InventoryView';
import {
  OpnameCheckView,
  type ActiveOpnameFocus,
  type OpnameSubView,
} from './components/OpnameCheckView';
import { MasterCatalogView } from './components/MasterCatalogView';
import { TransfersView } from './components/TransfersView';
import { MutationsView } from './components/MutationsView';
import { ImportExportView } from './components/ImportExportView';
import { BranchesAccessView } from './components/BranchesAccessView';
import { ItemFormModal } from './components/ItemFormModal';
import { StockAdjustModal } from './components/StockAdjustModal';
import { TransferModal } from './components/TransferModal';
import { ItemDetailDrawer } from './components/ItemDetailDrawer';
import { DeleteDataModal } from './components/DeleteDataModal';
import { PWAInstallButton } from './components/PWAInstallButton';
import { OfflineIndicator } from './components/OfflineIndicator';

const NAV_ITEMS: {
  id: ViewTab;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  adminOnly?: boolean;
}[] = [
  { id: 'inventory', label: 'Daftar Inventory', icon: Package },
  { id: 'opname', label: 'Opname / Cek Stok', icon: ClipboardCheck },
  { id: 'master', label: 'Master Barang', icon: Layers },
  { id: 'transfers', label: 'Transfer Lokasi', icon: ArrowLeftRight },
  { id: 'mutations', label: 'Laporan Mutasi', icon: ClipboardList, adminOnly: true },
  { id: 'import_export', label: 'Import & Eksport', icon: FileSpreadsheet, adminOnly: true },
  { id: 'branches', label: 'Cabang & Akun', icon: Building2 },
];

const EMPTY_SNAPSHOT: AppSnapshot = {
  seeded: false,
  periodLabel: "19 NOV - 11 DES '26",
  allowInsufficientStockTransfer: false,
  hasCustomMasterDeletePassword: false,
  cloudinaryCloudName: '',
  cloudinaryUploadPreset: '',
  cloudinaryFolder: 'stoklintas-master',
  locations: [],
  items: [],
  stockLevels: [],
  opnameSessions: [],
  opnameLogs: [],
  opnameLiveEntries: [],
  transfers: [],
  mutations: [],
  users: [],
};

const OPNAME_FOCUS_STORAGE_KEY = 'stoklintas_active_opname_focus_v1';

function loadStoredOpnameFocus(): ActiveOpnameFocus | null {
  try {
    const raw = sessionStorage.getItem(OPNAME_FOCUS_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as ActiveOpnameFocus;
    if (
      parsed &&
      typeof parsed.locationId === 'string' &&
      parsed.locationId &&
      typeof parsed.checkDate === 'string' &&
      /^\d{4}-\d{2}-\d{2}$/.test(parsed.checkDate)
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function saveStoredOpnameFocus(focus: ActiveOpnameFocus | null): void {
  try {
    if (!focus) {
      sessionStorage.removeItem(OPNAME_FOCUS_STORAGE_KEY);
    } else {
      sessionStorage.setItem(OPNAME_FOCUS_STORAGE_KEY, JSON.stringify(focus));
    }
  } catch {
    // Ignore storage errors
  }
}

export default function App() {
  const isBrowserOnline = useOnlineStatus();
  const [isManualOffline, setIsManualOffline] = useState(false);

  const [authReady, setAuthReady] = useState(false);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [fatalError, setFatalError] = useState<Error | null>(null);
  const [snapshot, setSnapshot] = useState<AppSnapshot>(EMPTY_SNAPSHOT);
  const [dataLoading, setDataLoading] = useState(false);
  const [pendingOps, setPendingOps] = useState<OfflineQueuedOp[]>([]);

  const [activeTab, setActiveTab] = useState<ViewTab>(() =>
    loadStoredOpnameFocus() ? 'opname' : 'inventory'
  );
  const [activeOpnameFocus, setActiveOpnameFocus] = useState<ActiveOpnameFocus | null>(() =>
    loadStoredOpnameFocus()
  );
  const [opnameSubView, setOpnameSubView] = useState<OpnameSubView>('grid');
  const [importTargetPreset, setImportTargetPreset] = useState<'location' | 'master'>('location');
  const [opnamePreset, setOpnamePreset] = useState<{ locationId?: string; checkDate?: string }>({});
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [seeding, setSeeding] = useState(false);

  const [itemModal, setItemModal] = useState<{
    mode: 'create' | 'edit';
    item?: InventoryItem;
  } | null>(null);
  const [adjustModal, setAdjustModal] = useState<{
    item: InventoryItem;
    locationId?: string;
  } | null>(null);
  const [transferModalCode, setTransferModalCode] = useState<string | null | undefined>(undefined);
  const [detailKodeStok, setDetailKodeStok] = useState<string | null>(null);
  const [deleteModal, setDeleteModal] = useState<{
    targetItem?: InventoryItem | null;
    defaultLocationId?: string;
    defaultScope?: 'locations' | 'all';
  } | null>(null);

  if (fatalError) {
    throw fatalError;
  }

  const showToast = useCallback((msg: string) => {
    setToast(msg);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 4500);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const refreshPendingOps = useCallback(async () => {
    const ops = await listOfflineOps();
    setPendingOps(ops);
  }, []);

  useEffect(() => {
    void refreshPendingOps();
    return subscribeOfflineQueue(() => {
      void refreshPendingOps();
    });
  }, [refreshPendingOps]);

  // Firebase Auth Readiness Gate
  useEffect(() => {
    let mounted = true;
    const unsubscribe = subscribeAuthChanges((fbUser) => {
      if (!fbUser) {
        if (!mounted) return;
        setActiveProfile(null);
        setProfile(null);
        setSnapshot(EMPTY_SNAPSHOT);
        setAuthReady(true);
        return;
      }

      setAuthReady(false);
      ensureUserProfile(fbUser)
        .then((userProfile) => {
          if (!mounted) return;
          setActiveProfile(userProfile);
          setProfile(userProfile);
          setAuthReady(true);
        })
        .catch((err) => {
          if (!mounted) return;
          setAuthReady(true);
          setFatalError(err instanceof Error ? err : new Error(String(err)));
        });
    });

    return () => {
      mounted = false;
      unsubscribe();
    };
  }, []);

  const refreshSnapshot = useCallback(
    async (silent = false) => {
      if (!silent) setDataLoading(true);
      try {
        if (isOfflineNow()) {
          const cached = await loadCachedSnapshot();
          if (cached) setSnapshot(cached);
          await refreshPendingOps();
          return;
        }
        const data = await fetchSnapshot();
        setSnapshot(data);
        await saveCachedSnapshot(data);
        await refreshPendingOps();
      } catch (err) {
        const cached = await loadCachedSnapshot();
        if (cached) {
          setSnapshot(cached);
        } else {
          showToast(formatErrorMessage(err, 'Gagal memuat data dari Firebase.'));
        }
      } finally {
        if (!silent) setDataLoading(false);
      }
    },
    [refreshPendingOps, showToast]
  );

  const profileId = profile?.id || null;
  const profileRole = profile?.role || null;
  const profileActive = Boolean(profile?.active);

  // Sync queued offline actions automatically whenever connectivity is restored
  useEffect(() => {
    if (!authReady || !profileId || !profileActive || !isBrowserOnline || isManualOffline) return;
    let active = true;
    flushOfflineQueue().then(async ({ syncedCount, failedCount }) => {
      if (!active) return;
      if (syncedCount > 0) {
        showToast(
          `${syncedCount} perubahan offline berhasil disinkronkan ke Firebase.${
            failedCount > 0 ? ` (${failedCount} dilewati)` : ''
          }`
        );
      }
      await refreshPendingOps();
    });
    return () => {
      active = false;
    };
  }, [authReady, profileId, profileActive, isBrowserOnline, isManualOffline, refreshPendingOps, showToast]);

  // Real-Time Firestore Live Subscription (gated strictly on authReady & active profile)
  useEffect(() => {
    if (!authReady || !profile || !profile.active) return;

    let active = true;
    setDataLoading(true);

    // Hydrate immediately from cached IndexedDB snapshot if offline
    if (isOfflineNow()) {
      void loadCachedSnapshot().then((cached) => {
        if (active && cached) setSnapshot(cached);
        if (active) setDataLoading(false);
      });
      return () => {
        active = false;
      };
    }

    const unsubscribe = subscribeFirebaseLiveSnapshot(
      profile,
      (nextSnapshot) => {
        if (!active) return;
        setSnapshot(nextSnapshot);
        setDataLoading(false);
        void saveCachedSnapshot(nextSnapshot);
      },
      (freshUser) => {
        if (!active) return;
        setActiveProfile(freshUser);
        setProfile((prev) => {
          if (!prev) return freshUser;
          const prevLocs = getUserAllowedLocationIds(prev).join(',');
          const nextLocs = getUserAllowedLocationIds(freshUser).join(',');
          if (
            prev.id === freshUser.id &&
            prev.displayName === freshUser.displayName &&
            prev.role === freshUser.role &&
            prev.branchId === freshUser.branchId &&
            prev.active === freshUser.active &&
            prevLocs === nextLocs
          ) {
            return prev;
          }
          return freshUser;
        });
      },
      (err) => {
        if (!active) return;
        setDataLoading(false);
        showToast(formatErrorMessage(err, 'Terjadi kendala sinkronisasi Firebase.'));
      }
    );

    return () => {
      active = false;
      unsubscribe();
    };
    // Depend only on primitive identity/role/active fields so profile displayName/location edits don't tear down listeners
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authReady, profileId, profileRole, profileActive, isManualOffline, isBrowserOnline]);

  // Project any pending offline operations optimistically onto the UI snapshot
  const displaySnapshot = useMemo(
    () => applyPendingOpsToSnapshot(snapshot, pendingOps, profile),
    [snapshot, pendingOps, profile]
  );

  useEffect(() => {
    setActiveCloudinaryConfig({
      cloudName: displaySnapshot.cloudinaryCloudName ?? '',
      uploadPreset: displaySnapshot.cloudinaryUploadPreset ?? '',
      folder: displaySnapshot.cloudinaryFolder ?? 'stoklintas-master',
    });
  }, [
    displaySnapshot.cloudinaryCloudName,
    displaySnapshot.cloudinaryUploadPreset,
    displaySnapshot.cloudinaryFolder,
  ]);

  const ledgerByKey = useMemo(() => {
    const map = new Map<string, StockLedger>();
    for (const sl of displaySnapshot.stockLevels) {
      map.set(`${sl.kodeStok}__${sl.locationId}`, sl);
    }
    return map;
  }, [displaySnapshot.stockLevels]);

  const existingCodes = useMemo(
    () => new Set(displaySnapshot.items.map((i) => i.kodeStok.toUpperCase())),
    [displaySnapshot.items]
  );

  const detailItem = useMemo(
    () =>
      detailKodeStok
        ? displaySnapshot.items.find((i) => i.kodeStok === detailKodeStok) || null
        : null,
    [detailKodeStok, displaySnapshot.items]
  );

  const assignedBranchName = useMemo(() => {
    if (!profile) return '';
    if (profile.role === 'central_admin') return 'Semua Cabang';
    const allowedIds = getUserAllowedLocationIds(profile).filter((id) =>
      displaySnapshot.locations.some((l) => l.id === id)
    );
    if (allowedIds.length === 0) return '0 Lokasi';
    if (allowedIds.length === 1) {
      const found = displaySnapshot.locations.find((l) => l.id === allowedIds[0]);
      return found ? `${found.code} — ${found.name}` : allowedIds[0];
    }
    const codes = allowedIds
      .map((id) => displaySnapshot.locations.find((l) => l.id === id)?.code || id)
      .slice(0, 3);
    return `${allowedIds.length} Lokasi (${codes.join(', ')}${allowedIds.length > 3 ? '…' : ''})`;
  }, [profile, displaySnapshot.locations]);

  const handleToggleOfflineMode = async () => {
    const nextOffline = !isManualOffline;
    setManualOfflineState(nextOffline);
    setIsManualOffline(nextOffline);
    if (nextOffline) {
      showToast(
        'Mode Offline aktif. Perubahan langsung tampil di UI lokal dan baru dikirim ke Firebase saat online kembali.'
      );
    } else {
      const { syncedCount } = await flushOfflineQueue();
      await refreshPendingOps();
      await refreshSnapshot(true);
      showToast(
        syncedCount > 0
          ? `Online kembali — ${syncedCount} perubahan offline berhasil disinkronkan ke Firebase.`
          : 'Terhubung kembali ke Firebase.'
      );
    }
  };

  const handleSeedDemo = async () => {
    setSeeding(true);
    try {
      const res = await mutateOrQueue<{ message: string }>({
        method: 'POST',
        endpoint: '/api/seed',
        body: {},
        label: 'Muat data contoh',
      });
      showToast(res.data?.message || 'Data contoh berhasil dimuat ke Firebase.');
    } catch (err) {
      showToast(formatErrorMessage(err, 'Gagal memuat data contoh.'));
    } finally {
      setSeeding(false);
    }
  };

  const handleSignOut = async () => {
    setManualOfflineState(false);
    setIsManualOffline(false);
    setActiveOpnameFocus(null);
    saveStoredOpnameFocus(null);
    setOpnameSubView('grid');
    setActiveProfile(null);
    await signOutFirebase();
    setProfile(null);
    setSnapshot(EMPTY_SNAPSHOT);
  };

  const handleMutationDone = async (message: string, _optimisticItem?: InventoryItem) => {
    showToast(message);
    await refreshPendingOps();
  };

  const handleStartOpnameFocus = useCallback((focus: ActiveOpnameFocus) => {
    setActiveOpnameFocus(focus);
    saveStoredOpnameFocus(focus);
    setActiveTab('opname');
    setOpnameSubView('grid');
    setMobileMenuOpen(false);
  }, []);

  const handleExitOpnameFocus = useCallback(() => {
    setActiveOpnameFocus(null);
    saveStoredOpnameFocus(null);
    setOpnameSubView('grid');
    setMobileMenuOpen(false);
  }, []);

  // Validate stored Opname Focus Mode against live locations & user permissions
  useEffect(() => {
    if (!activeOpnameFocus || !profile || displaySnapshot.locations.length === 0) return;
    const loc = displaySnapshot.locations.find(
      (l) => l.id === activeOpnameFocus.locationId && l.active
    );
    if (!loc || !canUserAccessLocation(profile, loc.id)) {
      setActiveOpnameFocus(null);
      saveStoredOpnameFocus(null);
    }
  }, [activeOpnameFocus, profile, displaySnapshot.locations]);

  const isCentralAdmin = profile?.role === 'central_admin';

  useEffect(() => {
    if (profile && !isCentralAdmin && (activeTab === 'mutations' || activeTab === 'import_export')) {
      setActiveTab('inventory');
    }
  }, [profile, isCentralAdmin, activeTab]);

  if (!authReady) {
    return <LoginScreen loadingAuth />;
  }

  if (!profile) {
    return <LoginScreen />;
  }

  if (!profile.active) {
    return <LoginScreen deactivatedProfile={profile} />;
  }

  const visibleNavItems = NAV_ITEMS.filter((item) => !item.adminOnly || isCentralAdmin);
  const isOpnameFocusActive = Boolean(activeOpnameFocus);
  const effectiveActiveTab: ViewTab = isOpnameFocusActive
    ? 'opname'
    : !isCentralAdmin && (activeTab === 'mutations' || activeTab === 'import_export')
      ? 'inventory'
      : activeTab;
  const currentTabMeta =
    visibleNavItems.find((n) => n.id === effectiveActiveTab) || visibleNavItems[0];
  const isEffectivelyOffline = !isBrowserOnline || isManualOffline;

  const sidebarContent = (
    <div className="flex flex-col h-full">
      <div className="h-16 px-5 flex items-center justify-between border-b border-slate-200 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap">
            StokLintas
          </span>
          {isOpnameFocusActive && (
            <span className="px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide rounded bg-emerald-100 text-emerald-800">
              Opname
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={() => setMobileMenuOpen(false)}
          className="lg:hidden p-1.5 text-slate-500 hover:text-slate-900 rounded-md"
          aria-label="Tutup menu"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <nav className="flex-1 px-3 py-4 space-y-1.5 overflow-y-auto">
        {isOpnameFocusActive && activeOpnameFocus ? (
          <>
            <div className="px-3 py-2.5 mb-2 rounded-lg bg-slate-50 border border-slate-200 space-y-1">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-700">
                <Lock className="w-3 h-3 text-blue-600 shrink-0" />
                <span>Mode Fokus Opname</span>
              </div>
              <div className="text-xs font-bold text-slate-900 truncate">
                {activeOpnameFocus.locationCode} — {activeOpnameFocus.locationName}
              </div>
              <div className="text-[11px] font-mono text-slate-500">
                Tanggal: {activeOpnameFocus.checkDate}
              </div>
            </div>

            <button
              type="button"
              onClick={() => {
                setOpnameSubView('grid');
                setMobileMenuOpen(false);
              }}
              className={`w-full flex items-center gap-3 px-3 py-2.5 text-sm font-medium rounded-lg transition-colors whitespace-nowrap ${
                opnameSubView === 'grid'
                  ? 'bg-slate-900 text-white'
                  : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
              }`}
            >
              <LayoutGrid className="w-4 h-4 shrink-0" />
              <span>Input Opname</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setOpnameSubView('live_results');
                setMobileMenuOpen(false);
              }}
              className={`w-full flex items-center justify-between gap-2 px-3 py-2.5 text-sm font-medium rounded-lg transition-colors whitespace-nowrap ${
                opnameSubView === 'live_results'
                  ? 'bg-slate-900 text-white'
                  : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
              }`}
            >
              <span className="inline-flex items-center gap-3">
                <Radio className="w-4 h-4 shrink-0 text-emerald-500" />
                <span>Hasil Sementara</span>
              </span>
              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-600 text-[10px] font-bold">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                LIVE
              </span>
            </button>

            <div className="pt-3 mt-3 border-t border-slate-200">
              <button
                type="button"
                onClick={handleExitOpnameFocus}
                className="w-full flex items-center justify-center gap-2 px-3 py-2 text-xs font-medium text-slate-600 bg-white border border-slate-200 hover:bg-slate-50 hover:text-slate-900 rounded-lg transition-colors cursor-pointer"
              >
                Keluar Mode Opname
              </button>
              <p className="mt-2 px-1 text-[11px] text-slate-500 leading-relaxed">
                Menu lain disembunyikan selama opname berlangsung. Lokasi lain hanya dapat dilihat
                (View Only).
              </p>
            </div>
          </>
        ) : (
          visibleNavItems.map((item) => {
            const Icon = item.icon;
            const active = effectiveActiveTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setActiveTab(item.id);
                  setMobileMenuOpen(false);
                }}
                className={`w-full flex items-center gap-3 px-3 py-2.5 text-sm font-medium rounded-lg transition-colors whitespace-nowrap ${
                  active
                    ? 'bg-slate-900 text-white'
                    : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span>{item.label}</span>
              </button>
            );
          })
        )}
      </nav>

      <div className="p-4 border-t border-slate-200 space-y-3 shrink-0">
        <button
          type="button"
          onClick={() => void handleToggleOfflineMode()}
          className={`w-full flex items-center justify-between gap-2 px-3 py-2 rounded-lg border text-xs font-medium transition-colors whitespace-nowrap ${
            isEffectivelyOffline
              ? 'bg-amber-50 border-amber-300 text-amber-900 hover:bg-amber-100'
              : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
          }`}
        >
          <span className="inline-flex items-center gap-2">
            {isEffectivelyOffline ? (
              <CloudOff className="w-3.5 h-3.5 text-amber-700 shrink-0" />
            ) : (
              <Cloud className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
            )}
            {isEffectivelyOffline ? 'Mode Offline Aktif' : 'Firebase Real-Time'}
          </span>
          <span className="text-[11px] underline">
            {isManualOffline ? 'Sinkron' : 'Uji Offline'}
          </span>
        </button>

        <PWAInstallButton />

        <div className="pt-2 border-t border-slate-100 flex items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="text-xs font-semibold text-slate-900 truncate">
              {profile.displayName}
            </div>
            <div className="text-[11px] text-slate-500 truncate">
              {ROLE_LABELS[profile.role]} · {assignedBranchName}
            </div>
          </div>
          <button
            type="button"
            onClick={() => void handleSignOut()}
            title="Keluar akun"
            aria-label="Keluar akun"
            className="p-2 text-slate-400 hover:text-slate-900 hover:bg-slate-100 rounded-lg shrink-0"
          >
            <LogOut className="w-4 h-4" />
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen bg-slate-50 flex">
      <aside className="hidden lg:block w-64 bg-white border-r border-slate-200 fixed inset-y-0 left-0 z-30">
        {sidebarContent}
      </aside>

      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-slate-900/40"
            onClick={() => setMobileMenuOpen(false)}
          />
          <aside className="relative w-64 max-w-[85vw] bg-white h-full border-r border-slate-200 z-10">
            {sidebarContent}
          </aside>
        </div>
      )}

      <div className="flex-1 lg:pl-64 flex flex-col min-w-0">
        <header className="sticky top-0 z-20 h-16 bg-white border-b border-slate-200 px-4 sm:px-6 lg:px-8 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="lg:hidden p-2 -ml-2 text-slate-600 hover:text-slate-900 rounded-lg"
              aria-label="Buka navigasi"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="flex items-center gap-2 text-sm min-w-0">
              <span className="text-slate-400 hidden sm:inline">StokLintas</span>
              <span className="text-slate-300 hidden sm:inline">/</span>
              <h1 className="font-semibold text-slate-900 truncate">
                {isOpnameFocusActive && activeOpnameFocus
                  ? opnameSubView === 'live_results'
                    ? `Hasil Sementara (Live)`
                    : `Input Opname · ${activeOpnameFocus.locationCode}`
                  : currentTabMeta.label}
              </h1>
            </div>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            {isOpnameFocusActive && activeOpnameFocus ? (
              <>
                <span className="hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-emerald-50 border border-emerald-200 text-xs font-semibold text-emerald-700">
                  <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
                  Opname Aktif · {activeOpnameFocus.locationCode}
                </span>
                <button
                  type="button"
                  onClick={() =>
                    setOpnameSubView(opnameSubView === 'live_results' ? 'grid' : 'live_results')
                  }
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-slate-900 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {opnameSubView === 'live_results' ? (
                    <>
                      <LayoutGrid className="w-3.5 h-3.5 text-blue-600" />
                      Input Opname
                    </>
                  ) : (
                    <>
                      <Radio className="w-3.5 h-3.5 text-emerald-600" />
                      Hasil Sementara (Live)
                    </>
                  )}
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={() => setItemModal({ mode: 'create' })}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg transition-colors whitespace-nowrap shrink-0"
              >
                <Plus className="w-4 h-4" />
                Input Barang Baru
              </button>
            )}
          </div>
        </header>

        {toast && (
          <div className="px-4 sm:px-6 lg:px-8 pt-4">
            <div className="flex items-center justify-between gap-4 px-4 py-3 rounded-lg bg-slate-900 text-white text-xs font-medium">
              <span>{toast}</span>
              <button
                type="button"
                onClick={() => setToast(null)}
                className="text-slate-400 hover:text-white"
                aria-label="Tutup notifikasi"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        )}

        <main className="flex-1 p-4 sm:p-6 lg:p-8 pb-20 sm:pb-12 max-w-[1440px] w-full mx-auto">
          {effectiveActiveTab === 'inventory' && (
            <InventoryView
              items={displaySnapshot.items}
              locations={displaySnapshot.locations}
              ledgerByKey={ledgerByKey}
              opnameSessions={displaySnapshot.opnameSessions || []}
              opnameLiveEntries={displaySnapshot.opnameLiveEntries || []}
              profile={profile}
              loading={dataLoading}
              seeding={seeding}
              onSeedDemo={() => void handleSeedDemo()}
              onOpenNewItem={() => setItemModal({ mode: 'create' })}
              onOpenDetail={(item) => setDetailKodeStok(item.kodeStok)}
              onOpenAdjust={(item, locationId) => setAdjustModal({ item, locationId })}
              onOpenTransfer={(item) => setTransferModalCode(item.kodeStok)}
              onOpnameSaved={(msg) => void handleMutationDone(msg)}
              onOpenDeleteData={(locId) => setDeleteModal({ defaultLocationId: locId })}
              onOpenDeleteItem={(item, locId) =>
                setDeleteModal({
                  targetItem: item,
                  defaultLocationId: locId,
                  defaultScope: 'locations',
                })
              }
              onOpenOpnameView={(locationId, checkDate) => {
                setOpnamePreset({ locationId, checkDate });
                setActiveTab('opname');
              }}
            />
          )}

          {effectiveActiveTab === 'opname' && (
            <OpnameCheckView
              items={displaySnapshot.items}
              locations={displaySnapshot.locations}
              ledgerByKey={ledgerByKey}
              opnameSessions={displaySnapshot.opnameSessions || []}
              opnameLogs={displaySnapshot.opnameLogs || []}
              opnameLiveEntries={displaySnapshot.opnameLiveEntries || []}
              profile={profile}
              initialLocationId={opnamePreset.locationId}
              initialDate={opnamePreset.checkDate}
              activeOpnameFocus={activeOpnameFocus}
              controlledSubView={opnameSubView}
              onChangeSubView={setOpnameSubView}
              onStartOpnameFocus={handleStartOpnameFocus}
              onExitOpnameFocus={handleExitOpnameFocus}
              onOpnameSaved={(msg) => void handleMutationDone(msg)}
              onBackToInventory={
                isOpnameFocusActive ? undefined : () => setActiveTab('inventory')
              }
            />
          )}

          {effectiveActiveTab === 'master' && (
            <MasterCatalogView
              items={displaySnapshot.items}
              locations={displaySnapshot.locations}
              ledgerByKey={ledgerByKey}
              profile={profile}
              loading={dataLoading}
              seeding={seeding}
              onSeedDemo={() => void handleSeedDemo()}
              onOpenNewItem={() => setItemModal({ mode: 'create' })}
              onOpenEditItem={(item) => setItemModal({ mode: 'edit', item })}
              onOpenDetail={(item) => setDetailKodeStok(item.kodeStok)}
              onOpenTransfer={(item) => setTransferModalCode(item.kodeStok)}
              onPhotoUpdated={(msg) => void handleMutationDone(msg)}
              onOpenDeleteData={() => setDeleteModal({})}
              onOpenDeleteItem={(item) =>
                setDeleteModal({ targetItem: item, defaultScope: 'all' })
              }
              onOpenImportMaster={() => {
                if (!isCentralAdmin) return;
                setImportTargetPreset('master');
                setActiveTab('import_export');
              }}
            />
          )}

          {effectiveActiveTab === 'transfers' && (
            <TransfersView
              transfers={displaySnapshot.transfers}
              locations={displaySnapshot.locations}
              profile={profile}
              allowInsufficientStockTransfer={Boolean(displaySnapshot.allowInsufficientStockTransfer)}
              onToggleInsufficientStock={async (next) => {
                const res = await mutateOrQueue({
                  method: 'PATCH',
                  endpoint: '/api/settings/transfer-policy',
                  body: { allowInsufficientStockTransfer: next },
                  label: next
                    ? 'Aktifkan transfer stok kurang'
                    : 'Nonaktifkan transfer stok kurang',
                });
                await handleMutationDone(
                  res.queuedOffline
                    ? 'Perubahan kebijakan transfer tampil lokal & akan tersinkron saat online.'
                    : next
                      ? 'Mode transfer saat stok tidak cukup DIAKTIFKAN.'
                      : 'Mode transfer saat stok tidak cukup DINONAKTIFKAN (wajib stok cukup).'
                );
              }}
              onOpenNewTransfer={() => setTransferModalCode('')}
            />
          )}

          {effectiveActiveTab === 'mutations' && isCentralAdmin && (
            <MutationsView
              mutations={displaySnapshot.mutations}
              locations={displaySnapshot.locations}
              profile={profile}
              onCleared={(msg) => void handleMutationDone(msg)}
            />
          )}

          {effectiveActiveTab === 'import_export' && isCentralAdmin && (
            <ImportExportView
              items={displaySnapshot.items}
              locations={displaySnapshot.locations}
              ledgerByKey={ledgerByKey}
              mutations={displaySnapshot.mutations}
              transfers={displaySnapshot.transfers}
              profile={profile}
              defaultImportTarget={importTargetPreset}
              onImportComplete={(msg) => void handleMutationDone(msg)}
              onOpenDeleteData={(locId) => setDeleteModal({ defaultLocationId: locId })}
            />
          )}

          {effectiveActiveTab === 'branches' && (
            <BranchesAccessView
              locations={displaySnapshot.locations}
              users={displaySnapshot.users}
              stockLevels={displaySnapshot.stockLevels}
              periodLabel={displaySnapshot.periodLabel}
              allowInsufficientStockTransfer={Boolean(displaySnapshot.allowInsufficientStockTransfer)}
              hasCustomMasterDeletePassword={Boolean(displaySnapshot.hasCustomMasterDeletePassword)}
              cloudinaryCloudName={displaySnapshot.cloudinaryCloudName ?? ''}
              cloudinaryUploadPreset={displaySnapshot.cloudinaryUploadPreset ?? ''}
              cloudinaryFolder={displaySnapshot.cloudinaryFolder ?? 'stoklintas-master'}
              profile={profile}
              onToggleInsufficientStock={async (next) => {
                const res = await mutateOrQueue({
                  method: 'PATCH',
                  endpoint: '/api/settings/transfer-policy',
                  body: { allowInsufficientStockTransfer: next },
                  label: next
                    ? 'Aktifkan transfer stok kurang'
                    : 'Nonaktifkan transfer stok kurang',
                });
                await handleMutationDone(
                  res.queuedOffline
                    ? 'Perubahan kebijakan transfer tampil lokal & akan tersinkron saat online.'
                    : next
                      ? 'Mode transfer saat stok tidak cukup DIAKTIFKAN.'
                      : 'Mode transfer saat stok tidak cukup DINONAKTIFKAN (wajib stok cukup).'
                );
              }}
              onNotify={(msg) => void handleMutationDone(msg)}
            />
          )}
        </main>
      </div>

      {itemModal && (
        <ItemFormModal
          mode={itemModal.mode}
          initialItem={itemModal.item}
          locations={displaySnapshot.locations}
          existingCodes={existingCodes}
          profile={profile}
          onClose={() => setItemModal(null)}
          onSaved={(msg, optItem) => void handleMutationDone(msg, optItem)}
        />
      )}

      {adjustModal && (
        <StockAdjustModal
          item={adjustModal.item}
          locations={displaySnapshot.locations}
          defaultLocationId={adjustModal.locationId}
          ledgerByKey={ledgerByKey}
          mutations={displaySnapshot.mutations}
          profile={profile}
          onClose={() => setAdjustModal(null)}
          onSaved={(msg) => void handleMutationDone(msg)}
        />
      )}

      {transferModalCode !== undefined && (
        <TransferModal
          items={displaySnapshot.items}
          locations={displaySnapshot.locations}
          defaultKodeStok={transferModalCode || undefined}
          ledgerByKey={ledgerByKey}
          profile={profile}
          allowInsufficientStockTransfer={Boolean(displaySnapshot.allowInsufficientStockTransfer)}
          onToggleInsufficientStock={async (next) => {
            const res = await mutateOrQueue({
              method: 'PATCH',
              endpoint: '/api/settings/transfer-policy',
              body: { allowInsufficientStockTransfer: next },
              label: next
                ? 'Aktifkan transfer stok kurang'
                : 'Nonaktifkan transfer stok kurang',
            });
            await handleMutationDone(
              res.queuedOffline
                ? 'Perubahan kebijakan transfer tampil lokal & akan tersinkron saat online.'
                : next
                  ? 'Mode transfer saat stok tidak cukup DIAKTIFKAN.'
                  : 'Mode transfer saat stok tidak cukup DINONAKTIFKAN (wajib stok cukup).'
            );
          }}
          onClose={() => setTransferModalCode(undefined)}
          onSaved={(msg) => void handleMutationDone(msg)}
        />
      )}

      {detailItem && (
        <ItemDetailDrawer
          item={detailItem}
          locations={displaySnapshot.locations}
          ledgerByKey={ledgerByKey}
          mutations={displaySnapshot.mutations}
          profile={profile}
          onClose={() => setDetailKodeStok(null)}
          onEditItem={(item) => {
            setDetailKodeStok(null);
            setItemModal({ mode: 'edit', item });
          }}
          onAdjustStock={(item, locId) => setAdjustModal({ item, locationId: locId })}
          onTransferItem={(item) => setTransferModalCode(item.kodeStok)}
          onDeleteItem={(item) => {
            setDetailKodeStok(null);
            setDeleteModal({ targetItem: item, defaultScope: 'all' });
          }}
        />
      )}

      {deleteModal && (
        <DeleteDataModal
          targetItem={deleteModal.targetItem}
          defaultLocationId={deleteModal.defaultLocationId}
          defaultScope={deleteModal.defaultScope}
          locations={displaySnapshot.locations}
          items={displaySnapshot.items}
          stockLevels={displaySnapshot.stockLevels}
          opnameSessions={displaySnapshot.opnameSessions || []}
          hasCustomMasterDeletePassword={Boolean(displaySnapshot.hasCustomMasterDeletePassword)}
          profile={profile}
          onOpenPasswordSettings={() => {
            setDeleteModal(null);
            setActiveTab('branches');
          }}
          onClose={() => setDeleteModal(null)}
          onDeleted={(msg) => void handleMutationDone(msg)}
        />
      )}

      <OfflineIndicator
        isBrowserOnline={isBrowserOnline}
        isManualOffline={isManualOffline}
        pendingOps={pendingOps}
        onReconnect={() => void handleToggleOfflineMode()}
      />
    </div>
  );
}
