import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Building2,
  Calendar,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ClipboardCheck,
  Clock,
  CloudOff,
  Filter,
  History,
  Layers,
  LayoutGrid,
  Lock,
  MapPin,
  Minus,
  Plus,
  Save,
  Search,
  X,
} from 'lucide-react';
import {
  SCHEMA_LIMITS,
  canUserAccessLocation,
  formatSyncDelay,
  sanitizeLocationSections,
  type InventoryItem,
  type LocationDoc,
  type OpnameLogAction,
  type OpnameLogEntry,
  type OpnameSession,
  type StockLedger,
  type UserProfile,
} from '../types';
import { formatErrorMessage, mutateOrQueue } from '../lib/apiClient';
import { ItemPhoto } from './ItemPhoto';
import { DateRangePicker, getTodayIso, type DateRangeValue } from './DateRangePicker';

interface OpnameCheckViewProps {
  items: InventoryItem[];
  locations: LocationDoc[];
  ledgerByKey: Map<string, StockLedger>;
  opnameSessions: OpnameSession[];
  opnameLogs: OpnameLogEntry[];
  profile: UserProfile;
  initialLocationId?: string;
  initialDate?: string;
  onOpnameSaved: (message: string) => void;
  onBackToInventory?: () => void;
}

interface TallyStep {
  id: string;
  delta: number; // positive (+) or negative (-)
  spot: string;
  ts: number;
}

interface ItemTallyState {
  fisikAwal: number;
  steps: TallyStep[];
}

interface ActiveItemEdit {
  kodeStok: string;
  prevTally: ItemTallyState | null;
  totalBefore: number;
}

interface StoredOpnameDraft {
  tallies: Record<string, ItemTallyState>;
  sessionNotes: string;
  updatedAt: number;
}

interface CompletedSummary {
  locationName: string;
  locationCode: string;
  checkDate: string;
  checkedCount: number;
  changedCount: number;
  totalCountedQty: number;
  netSelisih: number;
  appliedToLiveStock: boolean;
  queuedOffline: boolean;
  completedAt: string;
}

interface PendingSectionStep {
  kodeStok: string;
  mode: 'add' | 'subtract';
  amount: number;
}

const PAGE_SIZE = 15; // 3 columns x 5 rows = 15 item photo cards per page
const QUICK_SECTION_PRESETS = [
  'Lantai 1',
  'Lantai 2',
  'Lantai 3',
  'Lantai 4',
  'Gudang',
  'Dapur',
  'Bar',
];

function summarizeSectionTotals(
  steps: TallyStep[]
): { section: string; qty: number; stepCount: number }[] {
  const map = new Map<string, { qty: number; stepCount: number }>();
  for (const s of steps) {
    const label = (s.spot || '').trim();
    if (!label || label === 'Tersimpan' || label === 'Fisik awal') continue;
    const prev = map.get(label) || { qty: 0, stepCount: 0 };
    prev.qty += s.delta;
    prev.stepCount += 1;
    map.set(label, prev);
  }
  return Array.from(map.entries()).map(([section, data]) => ({
    section,
    qty: data.qty,
    stepCount: data.stepCount,
  }));
}

function makeStepId(): string {
  return `st_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

function draftStorageKey(locationId: string, checkDate: string): string {
  return `stoklintas_opname_tally_v2_${locationId}_${checkDate}`;
}

function loadDraft(locationId: string, checkDate: string): StoredOpnameDraft | null {
  if (!locationId || !checkDate) return null;
  try {
    const raw = localStorage.getItem(draftStorageKey(locationId, checkDate));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredOpnameDraft;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.tallies !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

function saveDraft(locationId: string, checkDate: string, draft: StoredOpnameDraft): void {
  if (!locationId || !checkDate) return;
  try {
    if (Object.keys(draft.tallies).length === 0 && !draft.sessionNotes.trim()) {
      localStorage.removeItem(draftStorageKey(locationId, checkDate));
      return;
    }
    localStorage.setItem(draftStorageKey(locationId, checkDate), JSON.stringify(draft));
  } catch {
    // Ignore storage quota errors
  }
}

function clearDraft(locationId: string, checkDate: string): void {
  if (!locationId || !checkDate) return;
  try {
    localStorage.removeItem(draftStorageKey(locationId, checkDate));
  } catch {
    // Ignore
  }
}

function sumSteps(steps: TallyStep[]): number {
  const total = steps.reduce((acc, s) => acc + s.delta, 0);
  return Math.max(0, total);
}

function formatBreakdownNotes(steps: TallyStep[]): string {
  if (steps.length === 0) return '';
  const parts = steps.map((s, idx) => {
    const numStr =
      idx === 0
        ? String(s.delta)
        : s.delta >= 0
          ? `+ ${s.delta}`
          : `- ${Math.abs(s.delta)}`;
    return s.spot ? `${numStr} (${s.spot})` : numStr;
  });
  const total = sumSteps(steps);
  if (steps.length === 1) {
    return steps[0].spot
      ? `Cek fisik: ${total} (${steps[0].spot})`
      : `Cek fisik: ${total}`;
  }
  return `Hitungan bertahap: ${parts.join(' ')} = ${total}`.slice(0, 200);
}

const LOG_ACTION_LABELS: Record<OpnameLogAction, string> = {
  add: 'Tambah (+)',
  subtract: 'Kurangi (-)',
  save_opname: 'Opname Selesai',
};

export const OpnameCheckView: React.FC<OpnameCheckViewProps> = ({
  items,
  locations,
  ledgerByKey,
  opnameSessions,
  opnameLogs,
  profile,
  initialLocationId,
  initialDate,
  onOpnameSaved,
  onBackToInventory,
}) => {
  const isAdmin = profile.role === 'central_admin';
  const gridTopRef = useRef<HTMLDivElement | null>(null);
  const lastHydratedKeyRef = useRef<string>('');
  const hasHydratedSessionRef = useRef<boolean>(false);
  const saveItemLockRef = useRef<boolean>(false);
  const finishLockRef = useRef<boolean>(false);

  const activeLocations = useMemo(() => locations.filter((l) => l.active), [locations]);

  const allowedLocations = useMemo(
    () => activeLocations.filter((loc) => canUserAccessLocation(profile, loc.id)),
    [activeLocations, profile]
  );

  // Admin can toggle between Opname Workspace and Admin Opname Log
  const [subView, setSubView] = useState<'grid' | 'logs'>('grid');

  // Step 1: User MUST choose a location first before adding/subtracting stock
  const [selectedLocationId, setSelectedLocationId] = useState<string>(() => {
    if (initialLocationId && allowedLocations.some((l) => l.id === initialLocationId)) {
      return initialLocationId;
    }
    return '';
  });

  const [checkDate, setCheckDate] = useState<string>(() =>
    initialDate && /^\d{4}-\d{2}-\d{2}$/.test(initialDate) ? initialDate : getTodayIso()
  );

  useEffect(() => {
    if (initialLocationId && allowedLocations.some((l) => l.id === initialLocationId)) {
      setSelectedLocationId(initialLocationId);
      setSubView('grid');
      setCompletedSummary(null);
    }
  }, [initialLocationId, allowedLocations]);

  useEffect(() => {
    if (initialDate && /^\d{4}-\d{2}-\d{2}$/.test(initialDate)) {
      setCheckDate(initialDate);
    }
  }, [initialDate]);

  // Ensure selectedLocationId stays valid if locations change
  const effectiveLocationId =
    selectedLocationId && allowedLocations.some((l) => l.id === selectedLocationId)
      ? selectedLocationId
      : '';

  const selectedLocation = useMemo(
    () => allowedLocations.find((l) => l.id === effectiveLocationId) || null,
    [allowedLocations, effectiveLocationId]
  );

  const locationSections = useMemo(
    () => selectedLocation?.sections || [],
    [selectedLocation]
  );

  const locationSessionDates = useMemo(
    () =>
      new Set(
        opnameSessions
          .filter((s) => s.locationId === effectiveLocationId)
          .map((s) => s.checkDate)
      ),
    [opnameSessions, effectiveLocationId]
  );

  const existingSavedSession = useMemo(
    () =>
      effectiveLocationId
        ? opnameSessions.find(
            (s) => s.locationId === effectiveLocationId && s.checkDate === checkDate
          ) || null
        : null,
    [opnameSessions, effectiveLocationId, checkDate]
  );

  // Deduplicate items defensively by Kode Stok
  const uniqueItems = useMemo(() => {
    const byCode = new Map<string, InventoryItem>();
    for (const it of items) {
      const code = it.kodeStok.trim().toUpperCase();
      if (!code || byCode.has(code)) continue;
      byCode.set(code, it);
    }
    return Array.from(byCode.values());
  }, [items]);

  const itemByCode = useMemo(
    () => new Map(uniqueItems.map((i) => [i.kodeStok, i])),
    [uniqueItems]
  );

  // Running incremental tallies keyed by kodeStok
  const [tallies, setTallies] = useState<Record<string, ItemTallyState>>({});
  const [sessionNotes, setSessionNotes] = useState('');
  const [applyToLiveStock, setApplyToLiveStock] = useState(true);
  const [draftRestored, setDraftRestored] = useState(false);

  // Grid filter & pagination state (15 per page = 3 x 5)
  const [scopeFilter, setScopeFilter] = useState<'location' | 'all_master' | 'checked'>('location');
  const [onlyUnchecked, setOnlyUnchecked] = useState(false);
  const [onlyPrevStock, setOnlyPrevStock] = useState(false);
  const [onlySelisih, setOnlySelisih] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [currentPage, setCurrentPage] = useState(1);

  // Per-card custom input & bagian/spot note state
  const [activeSection, setActiveSection] = useState<string>('');
  const [cardQtyInput, setCardQtyInput] = useState<Record<string, string>>({});
  const [cardSpotInput, setCardSpotInput] = useState<Record<string, string>>({});
  const [expandedSpotCard, setExpandedSpotCard] = useState<string | null>(null);
  const [pendingSectionStep, setPendingSectionStep] = useState<PendingSectionStep | null>(null);

  // Inline location section/floor editor in Opname active location bar
  const [editingLocSections, setEditingLocSections] = useState(false);
  const [locSectionList, setLocSectionList] = useState<string[]>([]);
  const [locSectionDraft, setLocSectionDraft] = useState('');
  const [savingLocSections, setSavingLocSections] = useState(false);

  const canEditLocationSections =
    Boolean(selectedLocation) &&
    (isAdmin ||
      (profile.role === 'branch_admin' &&
        Boolean(effectiveLocationId) &&
        canUserAccessLocation(profile, effectiveLocationId)));

  const effectiveActiveSection =
    activeSection && locationSections.includes(activeSection) ? activeSection : '';

  // Per-item staged edit lock: user must Save current item before editing another item
  // and only ONE summary audit log is sent when clicking Save (avoiding log spam)
  const [activeEdit, setActiveEdit] = useState<ActiveItemEdit | null>(null);
  const [savingItem, setSavingItem] = useState(false);

  // Finish confirmation modal & completion state
  const [showFinishModal, setShowFinishModal] = useState(false);
  const [completedSummary, setCompletedSummary] = useState<CompletedSummary | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastActionBanner, setLastActionBanner] = useState<string | null>(null);

  // Admin Log Filters
  const [logSearch, setLogSearch] = useState('');
  const [logLocFilter, setLogLocFilter] = useState('all');
  const [logActionFilter, setLogActionFilter] = useState<'all' | OpnameLogAction>('all');
  const [logSourceFilter, setLogSourceFilter] = useState<'all' | 'offline' | 'online'>('all');
  const [logDateRange, setLogDateRange] = useState<DateRangeValue>({ start: '', end: '' });

  const activeEditRef = useRef<ActiveItemEdit | null>(null);
  activeEditRef.current = activeEdit;

  // Hydrate draft or saved session ONLY when location/date changes (or initial session arrives
  // before any user edits), so background SSE syncs never wipe an in-progress edit or tallies.
  useEffect(() => {
    const scopeKey = effectiveLocationId ? `${effectiveLocationId}__${checkDate}` : '';
    const isScopeChanged = lastHydratedKeyRef.current !== scopeKey;

    if (!isScopeChanged) {
      if (
        !hasHydratedSessionRef.current &&
        effectiveLocationId &&
        existingSavedSession &&
        !activeEditRef.current
      ) {
        const stored = loadDraft(effectiveLocationId, checkDate);
        if (!stored || Object.keys(stored.tallies).length === 0) {
          const hydrated: Record<string, ItemTallyState> = {};
          for (const entry of existingSavedSession.entries) {
            hydrated[entry.kodeStok] = {
              fisikAwal: entry.fisikAwal,
              steps: [
                {
                  id: makeStepId(),
                  delta: entry.fisikSesudah,
                  spot: 'Tersimpan',
                  ts: Date.now(),
                },
              ],
            };
          }
          setTallies(hydrated);
          setSessionNotes(existingSavedSession.notes || '');
          hasHydratedSessionRef.current = true;
        }
      }
      return;
    }

    lastHydratedKeyRef.current = scopeKey;
    hasHydratedSessionRef.current = false;

    setError(null);
    setLastActionBanner(null);
    setShowFinishModal(false);
    setActiveEdit(null);
    setPendingSectionStep(null);
    setEditingLocSections(false);
    setApplyToLiveStock(checkDate >= getTodayIso());

    if (!effectiveLocationId) {
      setTallies({});
      setSessionNotes('');
      setDraftRestored(false);
      return;
    }

    const stored = loadDraft(effectiveLocationId, checkDate);
    if (stored && Object.keys(stored.tallies).length > 0) {
      setTallies(stored.tallies);
      setSessionNotes(stored.sessionNotes || '');
      setDraftRestored(true);
      hasHydratedSessionRef.current = true;
      return;
    }

    setDraftRestored(false);
    if (existingSavedSession) {
      const hydrated: Record<string, ItemTallyState> = {};
      for (const entry of existingSavedSession.entries) {
        hydrated[entry.kodeStok] = {
          fisikAwal: entry.fisikAwal,
          steps: [
            {
              id: makeStepId(),
              delta: entry.fisikSesudah,
              spot: 'Tersimpan',
              ts: Date.now(),
            },
          ],
        };
      }
      setTallies(hydrated);
      setSessionNotes(existingSavedSession.notes || '');
      hasHydratedSessionRef.current = true;
    } else {
      setTallies({});
      setSessionNotes('');
    }
  }, [effectiveLocationId, checkDate, existingSavedSession]);

  // Auto-save draft locally
  useEffect(() => {
    if (!effectiveLocationId || !checkDate) return;
    saveDraft(effectiveLocationId, checkDate, {
      tallies,
      sessionNotes,
      updatedAt: Date.now(),
    });
  }, [tallies, sessionNotes, effectiveLocationId, checkDate]);

  // Reset pagination to page 1 on filter/search/location change
  useEffect(() => {
    setCurrentPage(1);
  }, [scopeFilter, onlyUnchecked, onlyPrevStock, onlySelisih, searchQuery, effectiveLocationId]);

  const getFisikAwal = (kodeStok: string): number => {
    const existing = tallies[kodeStok];
    if (existing) return existing.fisikAwal;
    const saved = existingSavedSession?.entries.find((e) => e.kodeStok === kodeStok);
    if (saved) return saved.fisikAwal;
    const ledger = effectiveLocationId
      ? ledgerByKey.get(`${kodeStok}__${effectiveLocationId}`)
      : undefined;
    return ledger ? ledger.fisik : 0;
  };

  // Guard: prevent editing another item or leaving while current item is unsaved
  const guardActiveEdit = (targetKodeStok?: string): boolean => {
    if (!activeEdit) return true;
    if (targetKodeStok && activeEdit.kodeStok === targetKodeStok) return true;
    const activeItem = itemByCode.get(activeEdit.kodeStok);
    setError(
      `Simpan barang sebelumnya (${activeEdit.kodeStok}${activeItem ? ` — ${activeItem.name}` : ''}) terlebih dahulu sebelum menambah atau mengurangi barang lain.`
    );
    gridTopRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return false;
  };

  // Record ONE consolidated audit log entry when user clicks "Simpan" on the active item
  const recordSavedItemAuditLog = async (params: {
    kodeStok: string;
    action: 'add' | 'subtract';
    delta: number;
    totalBefore: number;
    totalAfter: number;
    spot: string;
    notes: string;
  }): Promise<boolean> => {
    if (!effectiveLocationId) return false;
    try {
      const res = await mutateOrQueue({
        method: 'POST',
        endpoint: '/api/opname/log',
        body: {
          locationId: effectiveLocationId,
          checkDate,
          kodeStok: params.kodeStok,
          action: params.action,
          delta: params.delta,
          totalBefore: params.totalBefore,
          totalAfter: params.totalAfter,
          spot: params.spot,
          notes: params.notes,
        },
        label: `Simpan Cek ${params.kodeStok}`,
      });
      return Boolean(res.queuedOffline);
    } catch {
      // Non-blocking audit log so user can continue counting
      return false;
    }
  };

  const handleSaveInlineSections = async () => {
    if (!selectedLocation || !canEditLocationSections || savingLocSections) return;
    setSavingLocSections(true);
    setError(null);
    try {
      const pendingParts = locSectionDraft
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const finalSections = sanitizeLocationSections([...locSectionList, ...pendingParts]);
      await mutateOrQueue({
        method: 'PATCH',
        endpoint: `/api/locations/${encodeURIComponent(selectedLocation.id)}`,
        body: { sections: finalSections },
        label: `Perbarui bagian lokasi ${selectedLocation.code}`,
      });
      setEditingLocSections(false);
      setLocSectionDraft('');
      setLastActionBanner(
        `Daftar bagian untuk ${selectedLocation.name} berhasil disimpan (${finalSections.length} bagian).`
      );
    } catch (err) {
      setError(formatErrorMessage(err, 'Gagal menyimpan bagian lokasi.'));
    } finally {
      setSavingLocSections(false);
    }
  };

  // Stage + or - adjustment on an item (locked to this item until saved)
  const applyStep = (
    kodeStok: string,
    mode: 'add' | 'subtract',
    amount: number,
    overrideSpot?: string
  ): boolean => {
    if (!effectiveLocationId) {
      setError('Pilih lokasi pengecekan terlebih dahulu sebelum mengubah stok.');
      return false;
    }
    if (!guardActiveEdit(kodeStok)) return false;

    const cleanAmount = Math.round(amount);
    if (!Number.isFinite(cleanAmount) || cleanAmount < 0) return false;

    const rawSpot =
      overrideSpot !== undefined ? overrideSpot : cardSpotInput[kodeStok] ?? effectiveActiveSection;
    const spot = (rawSpot || '').trim().slice(0, 60);
    if (locationSections.length > 0 && !spot) {
      // Instead of blocking with an error, open the inline Bagian / Lantai selector right on this card
      setPendingSectionStep({ kodeStok, mode, amount: cleanAmount });
      setError(null);
      return false;
    }

    const awal = getFisikAwal(kodeStok);
    const existing = tallies[kodeStok];
    const currentTotal = existing ? sumSteps(existing.steps) : null;

    const ensureEditStarted = (baselineTotal: number) => {
      if (!activeEdit) {
        setActiveEdit({
          kodeStok,
          prevTally: existing
            ? { fisikAwal: existing.fisikAwal, steps: [...existing.steps] }
            : null,
          totalBefore: baselineTotal,
        });
      }
    };

    // Explicit 0 input marks an unchecked (null) item as checked with 0,
    // or records a 0 check step for an already-checked item without changing its total.
    if (cleanAmount === 0) {
      const before = currentTotal ?? 0;
      ensureEditStarted(before);
      setTallies((prev) => {
        const cur = prev[kodeStok] || { fisikAwal: awal, steps: [] };
        return {
          ...prev,
          [kodeStok]: {
            fisikAwal: cur.fisikAwal,
            steps: [
              ...cur.steps,
              { id: makeStepId(), delta: 0, spot, ts: Date.now() },
            ],
          },
        };
      });

      setLastActionBanner(null);
      setError(null);
      return true;
    }

    if (mode === 'add') {
      const before = currentTotal ?? 0;
      const clampedAdd = Math.min(SCHEMA_LIMITS.maxQty - before, cleanAmount);
      if (clampedAdd <= 0) return false;

      ensureEditStarted(before);
      setTallies((prev) => {
        const cur = prev[kodeStok] || { fisikAwal: awal, steps: [] };
        return {
          ...prev,
          [kodeStok]: {
            fisikAwal: cur.fisikAwal,
            steps: [
              ...cur.steps,
              { id: makeStepId(), delta: clampedAdd, spot, ts: Date.now() },
            ],
          },
        };
      });

      setLastActionBanner(null);
      setError(null);
      return true;
    }

    // Subtract mode (-)
    if (existing && currentTotal !== null) {
      if (currentTotal <= 0) {
        setError(`Total hitungan ${kodeStok} sudah 0, tidak dapat dikurangi lagi.`);
        return false;
      }
      const effectiveSub = Math.min(currentTotal, cleanAmount);

      ensureEditStarted(currentTotal);
      setTallies((prev) => {
        const cur = prev[kodeStok];
        if (!cur) return prev;
        return {
          ...prev,
          [kodeStok]: {
            fisikAwal: cur.fisikAwal,
            steps: [
              ...cur.steps,
              { id: makeStepId(), delta: -effectiveSub, spot, ts: Date.now() },
            ],
          },
        };
      });

      setLastActionBanner(null);
      setError(null);
      return true;
    } else {
      // First action is subtract: start from Fisik Awal so user can deduct directly
      if (awal <= 0) {
        setError(`Stok awal ${kodeStok} adalah 0, tidak dapat dikurangi lagi.`);
        return false;
      }
      const effectiveSub = Math.min(awal, cleanAmount);

      ensureEditStarted(awal);
      setTallies((prev) => ({
        ...prev,
        [kodeStok]: {
          fisikAwal: awal,
          steps: [
            { id: makeStepId(), delta: awal, spot: 'Fisik awal', ts: Date.now() },
            { id: makeStepId(), delta: -effectiveSub, spot, ts: Date.now() + 1 },
          ],
        },
      }));

      setLastActionBanner(null);
      setError(null);
      return true;
    }
  };

  const handleCardCustomApply = (kodeStok: string, mode: 'add' | 'subtract') => {
    if (!guardActiveEdit(kodeStok)) return;
    const raw = (cardQtyInput[kodeStok] ?? '').trim();
    const parsed = /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : NaN;
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > SCHEMA_LIMITS.maxQty) {
      setError('Masukkan jumlah bilangan bulat minimal 0 terlebih dahulu.');
      return;
    }
    const applied = applyStep(kodeStok, mode, parsed);
    if (applied) {
      setPendingSectionStep(null);
      setCardQtyInput((prev) => ({ ...prev, [kodeStok]: '' }));
    }
  };

  const handleConfirmPendingSectionStep = (sectionName: string) => {
    if (!pendingSectionStep) return;
    const { kodeStok, mode, amount } = pendingSectionStep;
    const applied = applyStep(kodeStok, mode, amount, sectionName);
    setPendingSectionStep(null);
    if (applied) {
      setCardQtyInput((prev) => ({ ...prev, [kodeStok]: '' }));
    }
  };

  const handleSaveActiveItem = async () => {
    if (!activeEdit || savingItem || saveItemLockRef.current) return;
    saveItemLockRef.current = true;
    const { kodeStok, prevTally, totalBefore } = activeEdit;
    const current = tallies[kodeStok] || null;
    const item = itemByCode.get(kodeStok);
    const totalAfter = current ? sumSteps(current.steps) : 0;
    const netDelta = totalAfter - totalBefore;

    const latestSpot =
      [...(current?.steps || [])]
        .reverse()
        .find((s) => s.spot && s.spot !== 'Fisik awal' && s.spot !== 'Tersimpan')?.spot ||
      ((cardSpotInput[kodeStok] ?? effectiveActiveSection) || '').trim().slice(0, 60);

    const notes = current ? formatBreakdownNotes(current.steps) : 'Reset hitungan barang';

    setSavingItem(true);
    try {
      let queuedOffline = false;
      if (netDelta !== 0 || (!prevTally && Boolean(current))) {
        queuedOffline = await recordSavedItemAuditLog({
          kodeStok,
          action: netDelta < 0 ? 'subtract' : 'add',
          delta: netDelta,
          totalBefore,
          totalAfter,
          spot: latestSpot,
          notes,
        });
      }

      setActiveEdit(null);
      setPendingSectionStep(null);
      setError(null);
      setCardQtyInput((prev) => ({ ...prev, [kodeStok]: '' }));

      const deltaText =
        netDelta > 0
          ? `+${netDelta.toLocaleString('id-ID')}`
          : netDelta.toLocaleString('id-ID');
      setLastActionBanner(
        queuedOffline
          ? `Tersimpan lokal (Offline): ${kodeStok} — ${item?.name || ''} · Hasil cek: ${totalAfter.toLocaleString('id-ID')} ${item?.unit || 'PCS'} (${deltaText}) · Log akan dikirim otomatis saat online.`
          : `Tersimpan: ${kodeStok} — ${item?.name || ''} · Hasil cek: ${totalAfter.toLocaleString('id-ID')} ${item?.unit || 'PCS'} (${deltaText}) · Silakan lanjut ke barang berikutnya.`
      );
    } finally {
      saveItemLockRef.current = false;
      setSavingItem(false);
    }
  };

  const handleCancelActiveItem = () => {
    if (!activeEdit || savingItem) return;
    const { kodeStok, prevTally } = activeEdit;
    setTallies((prev) => {
      if (prevTally) {
        return { ...prev, [kodeStok]: prevTally };
      }
      const copy = { ...prev };
      delete copy[kodeStok];
      return copy;
    });
    setCardQtyInput((prev) => ({ ...prev, [kodeStok]: '' }));
    setActiveEdit(null);
    setPendingSectionStep(null);
    setError(null);
  };

  const removeTallyStep = (kodeStok: string, stepId: string) => {
    if (!guardActiveEdit(kodeStok)) return;
    const existing = tallies[kodeStok];
    if (!existing) return;

    const nextSteps = existing.steps.filter((s) => s.id !== stepId);

    if (!activeEdit) {
      if (nextSteps.length > 0) {
        setActiveEdit({
          kodeStok,
          prevTally: { fisikAwal: existing.fisikAwal, steps: [...existing.steps] },
          totalBefore: sumSteps(existing.steps),
        });
      }
    } else if (nextSteps.length === 0 && !activeEdit.prevTally) {
      setActiveEdit(null);
    }

    setTallies((prev) => {
      const cur = prev[kodeStok];
      if (!cur) return prev;
      const updated = cur.steps.filter((s) => s.id !== stepId);
      if (updated.length === 0) {
        const copy = { ...prev };
        delete copy[kodeStok];
        return copy;
      }
      return {
        ...prev,
        [kodeStok]: { ...cur, steps: updated },
      };
    });
  };

  // Build visible item list for the 3x5 photo grid
  const checkedCodes = useMemo(() => Object.keys(tallies), [tallies]);

  const savedEntryByCode = useMemo(() => {
    const map = new Map<string, number>();
    if (existingSavedSession) {
      for (const entry of existingSavedSession.entries) {
        map.set(entry.kodeStok, entry.fisikAwal);
      }
    }
    return map;
  }, [existingSavedSession]);

  const locationItems = useMemo(() => {
    if (!effectiveLocationId) return [];
    const inLoc = uniqueItems.filter((it) => {
      const hasLedger = ledgerByKey.has(`${it.kodeStok}__${effectiveLocationId}`);
      return hasLedger || Boolean(tallies[it.kodeStok]) || savedEntryByCode.has(it.kodeStok);
    });
    return inLoc.length > 0 ? inLoc : uniqueItems;
  }, [uniqueItems, effectiveLocationId, ledgerByKey, tallies, savedEntryByCode]);

  const baseScopeItems = useMemo(() => {
    if (scopeFilter === 'checked') {
      return checkedCodes
        .map((c) => itemByCode.get(c))
        .filter((it): it is InventoryItem => Boolean(it));
    }
    if (scopeFilter === 'all_master') {
      return uniqueItems;
    }
    return locationItems;
  }, [scopeFilter, checkedCodes, itemByCode, uniqueItems, locationItems]);

  const isUncheckedItem = (kodeStok: string): boolean => !tallies[kodeStok];

  // Keep an item visible under "Belum Dicek" while the user is mid-edit before clicking Simpan
  const matchesUncheckedFilter = (kodeStok: string): boolean =>
    !tallies[kodeStok] || Boolean(activeEdit && activeEdit.kodeStok === kodeStok && !activeEdit.prevTally);

  const hasPrevStockForItem = (kodeStok: string): boolean => {
    const existing = tallies[kodeStok];
    if (existing) return existing.fisikAwal > 0;
    const savedAwal = savedEntryByCode.get(kodeStok);
    if (savedAwal !== undefined) return savedAwal > 0;
    const ledger = effectiveLocationId
      ? ledgerByKey.get(`${kodeStok}__${effectiveLocationId}`)
      : undefined;
    return ledger ? ledger.fisik > 0 : false;
  };

  const hasSelisihForItem = (kodeStok: string): boolean => {
    const entry = tallies[kodeStok];
    if (!entry) return false;
    return sumSteps(entry.steps) !== entry.fisikAwal;
  };

  const uncheckedBaseItems = useMemo(
    () => (scopeFilter === 'all_master' ? uniqueItems : locationItems),
    [scopeFilter, uniqueItems, locationItems]
  );

  const uncheckedCount = useMemo(
    () => uncheckedBaseItems.filter((it) => isUncheckedItem(it.kodeStok)).length,
    [uncheckedBaseItems, tallies]
  );

  const prevStockCount = useMemo(
    () => baseScopeItems.filter((it) => hasPrevStockForItem(it.kodeStok)).length,
    [baseScopeItems, tallies, savedEntryByCode, effectiveLocationId, ledgerByKey]
  );

  const selisihCount = useMemo(
    () => baseScopeItems.filter((it) => hasSelisihForItem(it.kodeStok)).length,
    [baseScopeItems, tallies]
  );

  // Search works across ALL master items so searching any item immediately surfaces it,
  // prioritizing exact Kode Stok matches and items already stocked at this location,
  // while respecting active "Belum Dicek", "Ada Stok Sebelumnya", and "Masih Selisih" filters.
  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const applyStockFilters = (list: InventoryItem[]) =>
      list.filter((it) => {
        if (onlyUnchecked && !matchesUncheckedFilter(it.kodeStok)) return false;
        if (onlyPrevStock && !hasPrevStockForItem(it.kodeStok)) return false;
        if (onlySelisih && !hasSelisihForItem(it.kodeStok)) return false;
        return true;
      });

    if (q) {
      const pool =
        scopeFilter === 'checked'
          ? checkedCodes
              .map((c) => itemByCode.get(c))
              .filter((it): it is InventoryItem => Boolean(it))
          : uniqueItems;

      const matches = applyStockFilters(pool).filter(
        (it) =>
          it.kodeStok.toLowerCase().includes(q) ||
          it.name.toLowerCase().includes(q) ||
          it.category.toLowerCase().includes(q)
      );

      return matches.sort((a, b) => {
        const aExact = a.kodeStok.toLowerCase() === q ? 0 : 1;
        const bExact = b.kodeStok.toLowerCase() === q ? 0 : 1;
        if (aExact !== bExact) return aExact - bExact;
        const aPrefix = a.kodeStok.toLowerCase().startsWith(q) ? 0 : 1;
        const bPrefix = b.kodeStok.toLowerCase().startsWith(q) ? 0 : 1;
        if (aPrefix !== bPrefix) return aPrefix - bPrefix;
        const aInLoc =
          effectiveLocationId && ledgerByKey.has(`${a.kodeStok}__${effectiveLocationId}`) ? 0 : 1;
        const bInLoc =
          effectiveLocationId && ledgerByKey.has(`${b.kodeStok}__${effectiveLocationId}`) ? 0 : 1;
        return aInLoc - bInLoc;
      });
    }

    return applyStockFilters(baseScopeItems);
  }, [
    scopeFilter,
    onlyUnchecked,
    onlyPrevStock,
    onlySelisih,
    activeEdit,
    checkedCodes,
    itemByCode,
    uniqueItems,
    baseScopeItems,
    searchQuery,
    effectiveLocationId,
    ledgerByKey,
    tallies,
    savedEntryByCode,
  ]);

  // 15 items per page (3 x 5 photo grid)
  const totalPages = Math.max(1, Math.ceil(filteredItems.length / PAGE_SIZE));
  const safePage = Math.min(currentPage, totalPages);
  const startIndex = (safePage - 1) * PAGE_SIZE;

  const paginatedItems = useMemo(
    () => filteredItems.slice(startIndex, startIndex + PAGE_SIZE),
    [filteredItems, startIndex]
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

  const goToPage = (nextPage: number) => {
    const clamped = Math.max(1, Math.min(totalPages, nextPage));
    setCurrentPage(clamped);
    gridTopRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const kpi = useMemo(() => {
    let totalSteps = 0;
    let totalCountedQty = 0;
    let totalAwalChecked = 0;
    let diffItems = 0;
    for (const code of checkedCodes) {
      const entry = tallies[code];
      if (!entry) continue;
      const total = sumSteps(entry.steps);
      totalSteps += entry.steps.length;
      totalCountedQty += total;
      totalAwalChecked += entry.fisikAwal;
      if (total !== entry.fisikAwal) diffItems++;
    }
    return {
      checkedItems: checkedCodes.length,
      totalSteps,
      totalCountedQty,
      netSelisih: totalCountedQty - totalAwalChecked,
      diffItems,
    };
  }, [checkedCodes, tallies]);

  // Per-location item count & draft indicator for Step 1 Location Picker
  const locationCardMeta = useMemo(() => {
    const map = new Map<
      string,
      { itemCount: number; draftCount: number; hasSavedToday: boolean }
    >();
    for (const loc of allowedLocations) {
      let itemCount = 0;
      for (const it of uniqueItems) {
        if (ledgerByKey.has(`${it.kodeStok}__${loc.id}`)) itemCount++;
      }
      const draft = loadDraft(loc.id, checkDate);
      const draftCount = draft ? Object.keys(draft.tallies).length : 0;
      const hasSavedToday = opnameSessions.some(
        (s) => s.locationId === loc.id && s.checkDate === checkDate
      );
      map.set(loc.id, { itemCount, draftCount, hasSavedToday });
    }
    return map;
  }, [allowedLocations, uniqueItems, ledgerByKey, checkDate, opnameSessions]);

  const offlineLogsCount = useMemo(
    () => opnameLogs.filter((lg) => Boolean(lg.syncedFromOffline)).length,
    [opnameLogs]
  );

  // Filtered Admin Opname Logs
  const filteredLogs = useMemo(() => {
    const q = logSearch.trim().toLowerCase();
    const fromTs = logDateRange.start ? new Date(`${logDateRange.start}T00:00:00`).getTime() : null;
    const toTs = logDateRange.end ? new Date(`${logDateRange.end}T23:59:59.999`).getTime() : null;

    return opnameLogs.filter((lg) => {
      if (logLocFilter !== 'all' && lg.locationId !== logLocFilter) return false;
      if (logActionFilter !== 'all' && lg.action !== logActionFilter) return false;
      if (logSourceFilter === 'offline' && !lg.syncedFromOffline) return false;
      if (logSourceFilter === 'online' && lg.syncedFromOffline) return false;
      if (fromTs || toTs) {
        const ts = new Date(lg.createdAt).getTime();
        if (fromTs && ts < fromTs) return false;
        if (toTs && ts > toTs) return false;
      }
      if (q) {
        return (
          lg.kodeStok.toLowerCase().includes(q) ||
          lg.itemName.toLowerCase().includes(q) ||
          lg.actorName.toLowerCase().includes(q) ||
          lg.actorId.toLowerCase().includes(q) ||
          lg.spot.toLowerCase().includes(q) ||
          lg.notes.toLowerCase().includes(q) ||
          lg.locationName.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [opnameLogs, logLocFilter, logActionFilter, logSourceFilter, logDateRange, logSearch]);

  const handleSelectLocation = (locId: string) => {
    if (effectiveLocationId && locId !== effectiveLocationId && !guardActiveEdit()) return;
    setSelectedLocationId(locId);
    setActiveSection('');
    setCardSpotInput({});
    setCompletedSummary(null);
    setSearchQuery('');
    setScopeFilter('location');
    setOnlyUnchecked(false);
    setOnlyPrevStock(false);
    setOnlySelisih(false);
    setActiveEdit(null);
    setCurrentPage(1);
    setError(null);
  };

  const handleOpenFinishModal = () => {
    if (!effectiveLocationId) {
      setError('Pilih lokasi pengecekan terlebih dahulu.');
      return;
    }
    if (activeEdit) {
      const activeItem = itemByCode.get(activeEdit.kodeStok);
      setError(
        `Simpan perubahan pada ${activeEdit.kodeStok}${activeItem ? ` — ${activeItem.name}` : ''} terlebih dahulu sebelum menyelesaikan opname.`
      );
      gridTopRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    if (checkedCodes.length === 0) {
      setError('Belum ada barang yang dihitung. Tambah atau kurangi stok barang terlebih dahulu.');
      return;
    }
    setError(null);
    setShowFinishModal(true);
  };

  const handleConfirmFinishOpname = async () => {
    if (finishLockRef.current || saving) return;
    if (!effectiveLocationId || !selectedLocation) {
      setError('Pilih lokasi pengecekan terlebih dahulu.');
      return;
    }
    if (activeEdit) {
      setError(`Simpan perubahan pada ${activeEdit.kodeStok} terlebih dahulu sebelum menyelesaikan opname.`);
      return;
    }
    if (checkedCodes.length === 0) {
      setError('Belum ada barang yang dihitung.');
      return;
    }

    finishLockRef.current = true;
    setSaving(true);
    setError(null);
    try {
      const entries = checkedCodes.map((kodeStok) => {
        const t = tallies[kodeStok];
        return {
          kodeStok,
          fisikAwal: t.fisikAwal,
          fisikSesudah: sumSteps(t.steps),
          notes: formatBreakdownNotes(t.steps),
        };
      });

      const changedCount = entries.filter((e) => e.fisikSesudah !== e.fisikAwal).length;
      const totalCountedQty = entries.reduce((sum, e) => sum + e.fisikSesudah, 0);
      const totalAwal = entries.reduce((sum, e) => sum + e.fisikAwal, 0);

      const res = await mutateOrQueue<{ checkedCount: number; changedCount: number }>({
        method: 'POST',
        endpoint: '/api/opname',
        body: {
          locationId: effectiveLocationId,
          checkDate,
          entries,
          notes: sessionNotes.trim(),
          applyToLiveStock,
        },
        label: `Opname Selesai ${selectedLocation.code} (${checkDate})`,
      });

      clearDraft(effectiveLocationId, checkDate);
      setDraftRestored(false);
      setLastActionBanner(null);
      setShowFinishModal(false);

      setCompletedSummary({
        locationName: selectedLocation.name,
        locationCode: selectedLocation.code,
        checkDate,
        checkedCount: entries.length,
        changedCount,
        totalCountedQty,
        netSelisih: totalCountedQty - totalAwal,
        appliedToLiveStock: applyToLiveStock,
        queuedOffline: Boolean(res.queuedOffline),
        completedAt: new Date().toLocaleTimeString('id-ID', {
          hour: '2-digit',
          minute: '2-digit',
        }),
      });

      onOpnameSaved(
        res.queuedOffline
          ? `Opname selesai (${entries.length} barang) disimpan ke antrean offline.`
          : `Opname selesai (${entries.length} barang) untuk ${selectedLocation.name} tanggal ${checkDate}${applyToLiveStock ? ' · stok live diperbarui' : ''}.`
      );
    } catch (err) {
      setError(formatErrorMessage(err, 'Gagal menyelesaikan opname.'));
    } finally {
      finishLockRef.current = false;
      setSaving(false);
    }
  };

  if (allowedLocations.length === 0) {
    return (
      <div className="bg-white border border-slate-200 rounded-xl p-8 text-center text-sm text-slate-600">
        Belum ada lokasi aktif yang dapat diakses oleh akun Anda untuk melakukan opname.
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {/* Top Mode Switcher & Step Header */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            {isAdmin ? (
              <div className="inline-flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
                <button
                  type="button"
                  onClick={() => setSubView('grid')}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    subView === 'grid'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <LayoutGrid className="w-3.5 h-3.5 text-blue-600" />
                  Opname / Cek Stok
                </button>
                <button
                  type="button"
                  onClick={() => setSubView('logs')}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    subView === 'logs'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <History className="w-3.5 h-3.5 text-blue-600" />
                  Log Opname Admin ({opnameLogs.length})
                  {offlineLogsCount > 0 && (
                    <span className="ml-1 inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 text-[10px] font-semibold">
                      <CloudOff className="w-2.5 h-2.5" />
                      {offlineLogsCount}
                    </span>
                  )}
                </button>
              </div>
            ) : (
              <div className="flex items-center gap-2">
                <ClipboardCheck className="w-4 h-4 text-blue-600" />
                <h2 className="text-sm font-semibold text-slate-900">
                  Opname / Cek Stok Lokasi
                </h2>
              </div>
            )}

            {subView === 'grid' && (
              <div className="flex items-center gap-2 text-xs text-slate-500">
                <span className={effectiveLocationId ? 'text-slate-500' : 'font-semibold text-slate-900'}>
                  1. Pilih Lokasi
                </span>
                <span aria-hidden="true">/</span>
                <span
                  className={
                    effectiveLocationId && !completedSummary
                      ? 'font-semibold text-blue-700'
                      : 'text-slate-500'
                  }
                >
                  2. Cek &amp; Sesuaikan Stok (3×5)
                </span>
                <span aria-hidden="true">/</span>
                <span className={completedSummary ? 'font-semibold text-emerald-700' : 'text-slate-500'}>
                  3. Opname Selesai
                </span>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {subView === 'grid' && effectiveLocationId && !completedSummary && (
              <button
                type="button"
                onClick={() => {
                  if (!guardActiveEdit()) return;
                  setSelectedLocationId('');
                  setCompletedSummary(null);
                  setSearchQuery('');
                }}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                Ganti Lokasi
              </button>
            )}
            {onBackToInventory && (
              <button
                type="button"
                onClick={onBackToInventory}
                className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                Daftar Inventory
              </button>
            )}
            {subView === 'grid' && effectiveLocationId && !completedSummary && (
              <button
                type="button"
                disabled={saving || checkedCodes.length === 0}
                onClick={handleOpenFinishModal}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <CheckCircle2 className="w-4 h-4" />
                Selesaikan Opname ({checkedCodes.length} Barang)
              </button>
            )}
          </div>
        </div>
      </div>

      {/* =================================================================== */}
      {/* ADMIN OPNAME AUDIT LOG VIEW                                         */}
      {/* =================================================================== */}
      {subView === 'logs' && isAdmin ? (
        <div className="space-y-4">
          <div className="bg-white border border-slate-200 rounded-xl p-4">
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-[1fr_auto_auto_auto_auto] gap-3">
              <div className="relative">
                <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="search"
                  value={logSearch}
                  onChange={(e) => setLogSearch(e.target.value)}
                  placeholder="Cari petugas, Kode Stok, barang, titik/rak, atau catatan..."
                  className="w-full pl-10 pr-4 py-2 text-sm bg-slate-50 border border-slate-200 rounded-lg focus:bg-white focus:outline-none focus:border-blue-600"
                />
              </div>

              <select
                value={logLocFilter}
                onChange={(e) => setLogLocFilter(e.target.value)}
                aria-label="Filter lokasi log"
                className="px-3 py-2 text-xs font-medium bg-white border border-slate-200 rounded-lg text-slate-700"
              >
                <option value="all">Semua Lokasi</option>
                {locations.map((loc) => (
                  <option key={loc.id} value={loc.id}>
                    {loc.code} — {loc.name}
                  </option>
                ))}
              </select>

              <select
                value={logActionFilter}
                onChange={(e) => setLogActionFilter(e.target.value as 'all' | OpnameLogAction)}
                aria-label="Filter jenis aktivitas log"
                className="px-3 py-2 text-xs font-medium bg-white border border-slate-200 rounded-lg text-slate-700"
              >
                <option value="all">Semua Aksi</option>
                <option value="add">Tambah (+)</option>
                <option value="subtract">Kurangi (-)</option>
                <option value="save_opname">Opname Selesai</option>
              </select>

              <select
                value={logSourceFilter}
                onChange={(e) => setLogSourceFilter(e.target.value as 'all' | 'offline' | 'online')}
                aria-label="Filter sumber input log opname"
                className={`px-3 py-2 text-xs font-medium border rounded-lg ${
                  logSourceFilter === 'offline'
                    ? 'bg-amber-50 border-amber-300 text-amber-900'
                    : 'bg-white border-slate-200 text-slate-700'
                }`}
              >
                <option value="all">Semua Sumber</option>
                <option value="offline">Input Offline / Telat ({offlineLogsCount})</option>
                <option value="online">Input Online Langsung</option>
              </select>

              <DateRangePicker
                value={logDateRange}
                onChange={setLogDateRange}
                allowClear
                placeholder="Semua Tanggal"
                align="right"
                className="min-w-[190px]"
              />
            </div>
          </div>

          <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
            {filteredLogs.length === 0 ? (
              <div className="p-10 text-center space-y-1">
                <p className="text-sm font-medium text-slate-900">
                  Belum ada catatan log opname yang sesuai filter.
                </p>
                <p className="text-xs text-slate-500">
                  Setiap aksi tambah (+), kurangi (-), dan penyelesaian opname oleh petugas otomatis
                  tercatat di sini.
                </p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-sm">
                  <thead>
                    <tr className="bg-slate-50 border-b border-slate-200 text-xs font-semibold text-slate-600">
                      <th className="py-3 px-4 whitespace-nowrap">Waktu</th>
                      <th className="py-3 px-4 whitespace-nowrap">Petugas</th>
                      <th className="py-3 px-4 whitespace-nowrap">Lokasi</th>
                      <th className="py-3 px-4">Kode Stok &amp; Nama Item</th>
                      <th className="py-3 px-4 whitespace-nowrap">Aksi</th>
                      <th className="py-3 px-4 text-right whitespace-nowrap">Perubahan</th>
                      <th className="py-3 px-4 text-right whitespace-nowrap">Sebelum → Sesudah</th>
                      <th className="py-3 px-4">Titik / Catatan</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {filteredLogs.map((lg) => (
                      <tr
                        key={lg.id}
                        className={
                          lg.syncedFromOffline
                            ? 'bg-amber-50/40 hover:bg-amber-50/70 transition-colors'
                            : 'hover:bg-slate-50/70 transition-colors'
                        }
                      >
                        <td className="py-2.5 px-4 text-xs font-mono tabular-nums text-slate-600 whitespace-nowrap">
                          {lg.syncedFromOffline ? (
                            <div className="space-y-0.5">
                              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-sans font-semibold bg-amber-100 text-amber-800 border border-amber-200">
                                <CloudOff className="w-2.5 h-2.5 shrink-0" />
                                {lg.pendingSync
                                  ? 'Menunggu Sinkron'
                                  : `Offline · ${formatSyncDelay(lg.syncDelaySeconds)}`}
                              </span>
                              {lg.offlineRecordedAt && (
                                <div className="text-[11px] text-amber-900">
                                  Input:{' '}
                                  {new Date(lg.offlineRecordedAt).toLocaleString('id-ID', {
                                    dateStyle: 'short',
                                    timeStyle: 'short',
                                  })}
                                </div>
                              )}
                              {!lg.pendingSync && (
                                <div className="text-[10px] text-slate-500">
                                  Online:{' '}
                                  {new Date(lg.createdAt).toLocaleString('id-ID', {
                                    dateStyle: 'short',
                                    timeStyle: 'short',
                                  })}
                                </div>
                              )}
                            </div>
                          ) : (
                            new Date(lg.createdAt).toLocaleString('id-ID', {
                              dateStyle: 'short',
                              timeStyle: 'short',
                            })
                          )}
                        </td>
                        <td className="py-2.5 px-4 whitespace-nowrap">
                          <div className="text-xs font-semibold text-slate-900">{lg.actorName}</div>
                          <div className="text-[11px] font-mono text-slate-400">@{lg.actorId}</div>
                        </td>
                        <td className="py-2.5 px-4 text-xs whitespace-nowrap">
                          <span className="font-mono font-semibold text-slate-800">
                            {lg.locationCode}
                          </span>
                          <div className="text-[11px] text-slate-500">{lg.checkDate}</div>
                        </td>
                        <td className="py-2.5 px-4">
                          <div className="font-mono text-xs font-semibold text-blue-700">
                            {lg.kodeStok}
                          </div>
                          <div className="text-xs font-medium text-slate-900">{lg.itemName}</div>
                        </td>
                        <td className="py-2.5 px-4 text-xs font-semibold whitespace-nowrap">
                          <span
                            className={
                              lg.action === 'add'
                                ? 'text-emerald-700'
                                : lg.action === 'subtract'
                                  ? 'text-red-700'
                                  : 'text-blue-700'
                            }
                          >
                            {LOG_ACTION_LABELS[lg.action]}
                          </span>
                        </td>
                        <td
                          className={`py-2.5 px-4 text-right font-mono tabular-nums font-semibold whitespace-nowrap ${
                            lg.delta > 0
                              ? 'text-emerald-700'
                              : lg.delta < 0
                                ? 'text-red-700'
                                : 'text-slate-500'
                          }`}
                        >
                          {lg.delta > 0
                            ? `+${lg.delta.toLocaleString('id-ID')}`
                            : lg.delta.toLocaleString('id-ID')}
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono tabular-nums text-xs text-slate-700 whitespace-nowrap">
                          {lg.totalBefore.toLocaleString('id-ID')} →{' '}
                          <span className="font-bold text-slate-900">
                            {lg.totalAfter.toLocaleString('id-ID')}
                          </span>
                        </td>
                        <td className="py-2.5 px-4 text-xs text-slate-600 max-w-[240px]">
                          <div className="truncate" title={lg.notes || lg.spot}>
                            {lg.spot ? `[${lg.spot}] ` : ''}
                            {lg.notes || '—'}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      ) : !effectiveLocationId ? (
        /* =================================================================== */
        /* STEP 1: PILIH LOKASI TERLEBIH DAHULU                                */
        /* =================================================================== */
        <div className="bg-white border border-slate-200 rounded-xl p-6 sm:p-8 space-y-6">
          <div className="flex flex-col md:flex-row md:items-end justify-between gap-4 pb-5 border-b border-slate-100">
            <div className="space-y-1 max-w-xl">
              <h2
                className="text-xl font-bold text-slate-900 tracking-tight"
                style={{ textWrap: 'balance' }}
              >
                Pilih Lokasi untuk Mulai Opname / Cek Stok
              </h2>
              <p className="text-sm text-slate-600 leading-relaxed">
                Tentukan lokasi cabang dan tanggal pengecekan terlebih dahulu. Setelah lokasi
                dipilih, Anda dapat mencari barang, melihat katalog 3×5 per halaman, menambah atau
                mengurangi stok jika salah input, lalu menandai opname selesai.
              </p>
            </div>

            <div className="w-full md:w-64 shrink-0">
              <label className="flex items-center gap-1.5 text-xs font-semibold text-slate-700 mb-1.5">
                <Calendar className="w-3.5 h-3.5 text-blue-600" />
                Tanggal Opname
              </label>
              <DateRangePicker
                value={{ start: checkDate, end: checkDate }}
                onChange={(next) => {
                  const chosen = next.end || next.start;
                  if (chosen) setCheckDate(chosen);
                }}
              />
            </div>
          </div>

          {allowedLocations.length === 0 ? (
            <div className="rounded-xl border border-amber-200 bg-amber-50 p-6 text-center space-y-1.5">
              <p className="text-sm font-semibold text-amber-900">
                Belum Ada Lokasi yang Dapat Diakses (0 Lokasi)
              </p>
              <p className="text-xs text-amber-800 max-w-md mx-auto">
                Akun Anda saat ini belum ditetapkan ke lokasi cabang mana pun. Hubungi Admin Pusat
                pada menu Lokasi &amp; Akses untuk menambahkan akses lokasi.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {allowedLocations.map((loc) => {
                const meta = locationCardMeta.get(loc.id);
                const locSections = loc.sections || [];
                return (
                  <button
                    key={loc.id}
                    type="button"
                    onClick={() => handleSelectLocation(loc.id)}
                    className="group text-left bg-white border border-slate-200 hover:border-blue-500 rounded-xl p-5 flex flex-col justify-between gap-4 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
                  >
                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-xs font-semibold text-blue-700">
                          {loc.code}
                        </span>
                        <Building2 className="w-4 h-4 text-slate-400 group-hover:text-blue-600 transition-colors" />
                      </div>
                      <h3 className="text-base font-semibold text-slate-900 leading-snug">
                        {loc.name}
                      </h3>
                      {(loc.city || loc.address) && (
                        <p className="text-xs text-slate-500 line-clamp-2">
                          {[loc.address, loc.city].filter(Boolean).join(' · ')}
                        </p>
                      )}
                      {locSections.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1 pt-1">
                          <span className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-500 mr-0.5">
                            <Layers className="w-3 h-3 text-slate-400" />
                            Bagian:
                          </span>
                          {locSections.slice(0, 4).map((sec) => (
                            <span
                              key={sec}
                              className="px-1.5 py-0.5 text-[11px] font-medium bg-slate-100 text-slate-700 rounded"
                            >
                              {sec}
                            </span>
                          ))}
                          {locSections.length > 4 && (
                            <span className="text-[11px] text-slate-500">
                              +{locSections.length - 4}
                            </span>
                          )}
                        </div>
                      )}
                    </div>

                    <div className="pt-3 border-t border-slate-100 flex items-center justify-between gap-3 text-xs">
                      <div className="text-slate-600">
                        <span className="font-mono tabular-nums font-semibold text-slate-900">
                          {meta?.itemCount ?? 0}
                        </span>{' '}
                        barang
                        {meta && meta.draftCount > 0 && (
                          <>
                            <span className="mx-1.5 text-slate-300">·</span>
                            <span className="font-medium text-amber-700">
                              Draf {meta.draftCount} item
                            </span>
                          </>
                        )}
                        {meta && meta.draftCount === 0 && meta.hasSavedToday && (
                          <>
                            <span className="mx-1.5 text-slate-300">·</span>
                            <span className="font-medium text-emerald-700">Sudah opname</span>
                          </>
                        )}
                      </div>
                      <span className="inline-flex items-center gap-1 font-semibold text-blue-700 group-hover:translate-x-0.5 transition-transform whitespace-nowrap shrink-0">
                        Pilih Lokasi
                        <ArrowRight className="w-3.5 h-3.5" />
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      ) : completedSummary ? (
        /* =================================================================== */
        /* STEP 3: OPNAME SELESAI (COMPLETION CONFIRMATION VIEW)               */
        /* =================================================================== */
        <div className="bg-white border border-slate-200 rounded-xl p-6 sm:p-8 space-y-6">
          <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4 pb-5 border-b border-slate-100">
            <div className="flex items-start gap-3.5">
              <div className="w-10 h-10 rounded-xl bg-emerald-50 border border-emerald-200 flex items-center justify-center shrink-0">
                <CheckCircle2 className="w-5 h-5 text-emerald-600" />
              </div>
              <div>
                <h2 className="text-xl font-bold text-slate-900 tracking-tight">
                  Opname Selesai Disimpan
                </h2>
                <p className="mt-1 text-sm text-slate-600">
                  {completedSummary.locationCode} — {completedSummary.locationName} · Tanggal{' '}
                  <span className="font-mono font-semibold text-slate-900">
                    {completedSummary.checkDate}
                  </span>{' '}
                  · Pukul {completedSummary.completedAt}
                </p>
                <p className="mt-1 text-xs text-slate-500">
                  {completedSummary.queuedOffline
                    ? 'Tersimpan di antrean offline dan akan otomatis disinkronkan saat online.'
                    : completedSummary.appliedToLiveStock
                      ? 'Stok live pada lokasi ini telah diperbarui sesuai hasil opname dan tercatat di Laporan Mutasi.'
                      : 'Disimpan sebagai catatan sesi opname tanpa mengubah stok live.'}
                </p>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 lg:grid-cols-4 bg-slate-50 border border-slate-200 rounded-xl divide-y lg:divide-y-0 lg:divide-x divide-slate-200">
            <div className="p-4">
              <div className="text-xs text-slate-500">Barang Selesai Dicek</div>
              <div className="mt-1 text-2xl font-mono tabular-nums font-bold text-slate-900">
                {completedSummary.checkedCount}
              </div>
            </div>
            <div className="p-4">
              <div className="text-xs text-slate-500">Total Fisik Terhitung</div>
              <div className="mt-1 text-2xl font-mono tabular-nums font-bold text-blue-700">
                {completedSummary.totalCountedQty.toLocaleString('id-ID')}
              </div>
            </div>
            <div className="p-4">
              <div className="text-xs text-slate-500">Item dengan Selisih</div>
              <div className="mt-1 text-2xl font-mono tabular-nums font-bold text-slate-900">
                {completedSummary.changedCount}
              </div>
            </div>
            <div className="p-4">
              <div className="text-xs text-slate-500">Selisih Bersih</div>
              <div
                className={`mt-1 text-2xl font-mono tabular-nums font-bold ${
                  completedSummary.netSelisih < 0
                    ? 'text-red-700'
                    : completedSummary.netSelisih > 0
                      ? 'text-emerald-700'
                      : 'text-slate-900'
                }`}
              >
                {completedSummary.netSelisih > 0
                  ? `+${completedSummary.netSelisih.toLocaleString('id-ID')}`
                  : completedSummary.netSelisih.toLocaleString('id-ID')}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3 pt-2">
            {onBackToInventory && (
              <button
                type="button"
                onClick={onBackToInventory}
                className="inline-flex items-center gap-1.5 px-4 py-2.5 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                Lihat Daftar Inventory
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setCompletedSummary(null);
                setSelectedLocationId('');
                setSearchQuery('');
              }}
              className="inline-flex items-center gap-1.5 px-4 py-2.5 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <MapPin className="w-4 h-4" />
              Opname Lokasi Lain
            </button>
            <button
              type="button"
              onClick={() => setCompletedSummary(null)}
              className="inline-flex items-center gap-1.5 px-4 py-2.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              Lanjutkan / Edit Opname Lokasi Ini
            </button>
          </div>
        </div>
      ) : (
        /* =================================================================== */
        /* STEP 2: 3 x 5 VISUAL PHOTO GRID COUNTING VIEW (15 ITEMS PER PAGE)   */
        /* =================================================================== */
        <>
          {/* Active Location, Date & Prominent Search Bar */}
          <div
            ref={gridTopRef}
            className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-4"
          >
            <div className="grid grid-cols-1 md:grid-cols-[260px_230px_1fr] gap-3 items-end">
              <div>
                <label className="flex items-center gap-1.5 text-xs font-semibold text-slate-700 mb-1.5">
                  <MapPin className="w-3.5 h-3.5 text-blue-600" />
                  Lokasi Aktif
                </label>
                <select
                  value={effectiveLocationId}
                  onChange={(e) => handleSelectLocation(e.target.value)}
                  disabled={allowedLocations.length <= 1}
                  className="w-full px-3 py-2 text-sm font-medium bg-white border border-slate-200 rounded-lg text-slate-900 disabled:bg-slate-50"
                >
                  {allowedLocations.map((loc) => (
                    <option key={loc.id} value={loc.id}>
                      {loc.code} — {loc.name}
                    </option>
                  ))}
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
                    if (chosen && chosen !== checkDate) {
                      if (!guardActiveEdit()) return;
                      setCheckDate(chosen);
                    }
                  }}
                  highlightedDates={locationSessionDates}
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                  Cari Barang (Kode Stok, Nama, atau Kategori)
                </label>
                <div className="relative flex items-center">
                  <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="search"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Ketik Kode Stok atau Nama Barang untuk langsung muncul..."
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

            {/* Location Sections / Floors Bar + Quick Inline Manager */}
            {(locationSections.length > 0 || canEditLocationSections) && (
              <div className="pt-3 border-t border-slate-100 space-y-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-700 mr-1">
                    <Layers className="w-3.5 h-3.5 text-blue-600" />
                    Bagian / Lantai ({locationSections.length}):
                  </span>
                  {locationSections.length > 0 ? (
                    <>
                      <button
                        type="button"
                        onClick={() => setActiveSection('')}
                        className={`px-2.5 py-1 text-xs font-medium rounded-md border transition-colors cursor-pointer ${
                          !effectiveActiveSection
                            ? 'bg-slate-900 border-slate-900 text-white'
                            : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
                        }`}
                      >
                        Pilih saat Input (+/-)
                      </button>
                      {locationSections.map((sec) => {
                        const isDefault = effectiveActiveSection === sec;
                        return (
                          <button
                            key={sec}
                            type="button"
                            onClick={() => setActiveSection(isDefault ? '' : sec)}
                            className={`px-2.5 py-1 text-xs font-medium rounded-md border transition-colors cursor-pointer ${
                              isDefault
                                ? 'bg-blue-600 border-blue-600 text-white'
                                : 'bg-white border-slate-200 text-slate-700 hover:border-blue-400 hover:text-blue-700'
                            }`}
                          >
                            {sec}
                          </button>
                        );
                      })}
                    </>
                  ) : (
                    <span className="text-xs text-slate-500">
                      Belum ada bagian/lantai di lokasi ini.
                    </span>
                  )}

                  {canEditLocationSections && (
                    <button
                      type="button"
                      onClick={() => {
                        if (editingLocSections) {
                          setEditingLocSections(false);
                          setLocSectionDraft('');
                        } else {
                          setLocSectionList([...locationSections]);
                          setLocSectionDraft('');
                          setEditingLocSections(true);
                        }
                      }}
                      className={`inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded-md border transition-colors cursor-pointer ml-auto ${
                        editingLocSections
                          ? 'bg-blue-50 border-blue-300 text-blue-800'
                          : 'bg-white border-slate-200 text-slate-700 hover:border-blue-400 hover:text-blue-700'
                      }`}
                    >
                      <Plus className="w-3.5 h-3.5" />
                      {locationSections.length > 0 ? 'Kelola Bagian' : 'Tambah Bagian / Lantai'}
                    </button>
                  )}
                </div>

                {locationSections.length > 0 && !editingLocSections && (
                  <p className="text-[11px] text-slate-500">
                    {effectiveActiveSection
                      ? `Default aktif: ${effectiveActiveSection} — setiap Tambah/Kurang langsung masuk ke ${effectiveActiveSection} (bisa diganti di tiap barang).`
                      : 'Saat Anda klik Tambah atau Kurang pada barang, pilihan bagian/lantai akan langsung muncul di kartu barang.'}
                  </p>
                )}

                {canEditLocationSections && editingLocSections && selectedLocation && (
                  <div className="rounded-lg border border-blue-200 bg-blue-50/40 p-3.5 space-y-2.5">
                    <div className="text-xs font-semibold text-slate-800">
                      Tambah / Atur Bagian &amp; Lantai untuk {selectedLocation.code} —{' '}
                      {selectedLocation.name}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[11px] text-slate-500">Tambah cepat:</span>
                      {QUICK_SECTION_PRESETS.map((preset) => {
                        const alreadyAdded = locSectionList.some(
                          (s) => s.toLowerCase() === preset.toLowerCase()
                        );
                        return (
                          <button
                            key={preset}
                            type="button"
                            disabled={alreadyAdded}
                            onClick={() =>
                              setLocSectionList((prev) =>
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
                        value={locSectionDraft}
                        onChange={(e) => setLocSectionDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            const parts = locSectionDraft
                              .split(',')
                              .map((s) => s.trim())
                              .filter(Boolean);
                            if (parts.length > 0) {
                              setLocSectionList((prev) =>
                                sanitizeLocationSections([...prev, ...parts])
                              );
                              setLocSectionDraft('');
                            }
                          }
                        }}
                        maxLength={120}
                        placeholder="Ketik nama bagian/lantai (pisahkan koma, mis. Lantai 1, Lantai 2)..."
                        className="flex-1 px-3 py-1.5 text-xs bg-white border border-slate-200 rounded-md focus:outline-none focus:border-blue-600"
                      />
                      <button
                        type="button"
                        disabled={!locSectionDraft.trim()}
                        onClick={() => {
                          const parts = locSectionDraft
                            .split(',')
                            .map((s) => s.trim())
                            .filter(Boolean);
                          if (parts.length > 0) {
                            setLocSectionList((prev) =>
                              sanitizeLocationSections([...prev, ...parts])
                            );
                            setLocSectionDraft('');
                          }
                        }}
                        className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-blue-700 bg-white border border-blue-200 hover:bg-blue-50 rounded-md disabled:opacity-40 whitespace-nowrap cursor-pointer"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        Tambah
                      </button>
                    </div>
                    {locSectionList.length > 0 ? (
                      <div className="flex flex-wrap items-center gap-1.5">
                        {locSectionList.map((sec) => (
                          <span
                            key={sec}
                            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium bg-white text-slate-800 border border-slate-200 rounded-md"
                          >
                            {sec}
                            <button
                              type="button"
                              onClick={() =>
                                setLocSectionList((prev) => prev.filter((item) => item !== sec))
                              }
                              className="text-slate-400 hover:text-red-600 cursor-pointer"
                              aria-label={`Hapus bagian ${sec}`}
                            >
                              <X className="w-3 h-3" />
                            </button>
                          </span>
                        ))}
                      </div>
                    ) : (
                      <p className="text-[11px] text-slate-500">
                        Belum ada bagian terdaftar. Klik tombol cepat di atas atau ketik nama
                        bagian lalu klik Simpan Bagian.
                      </p>
                    )}
                    <div className="flex items-center justify-end gap-2 pt-1">
                      <button
                        type="button"
                        disabled={savingLocSections}
                        onClick={() => {
                          setEditingLocSections(false);
                          setLocSectionDraft('');
                        }}
                        className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-md cursor-pointer"
                      >
                        Batal
                      </button>
                      <button
                        type="button"
                        disabled={savingLocSections}
                        onClick={() => void handleSaveInlineSections()}
                        className="px-3.5 py-1.5 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-md disabled:opacity-50 cursor-pointer"
                      >
                        {savingLocSections ? 'Menyimpan...' : 'Simpan Bagian'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {searchQuery.trim() && (
              <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-slate-100 text-xs text-slate-600">
                <span>
                  Hasil pencarian untuk{' '}
                  <strong className="text-slate-900">&ldquo;{searchQuery.trim()}&rdquo;</strong>:{' '}
                  <span className="font-mono font-semibold text-blue-700">
                    {filteredItems.length}
                  </span>{' '}
                  barang ditemukan di seluruh katalog
                </span>
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  className="font-semibold text-blue-700 hover:text-blue-800 underline underline-offset-2 cursor-pointer"
                >
                  Kembali ke Daftar 3×5 Default
                </button>
              </div>
            )}
          </div>

          {/* 4-Column Flat KPI Strip */}
          <div className="grid grid-cols-2 lg:grid-cols-4 bg-white border border-slate-200 rounded-xl divide-y lg:divide-y-0 lg:divide-x divide-slate-200">
            <div className="p-4">
              <div className="text-xs font-medium text-slate-500">Barang Sudah Dicek</div>
              <div className="mt-1 text-2xl font-mono tabular-nums font-bold text-slate-900">
                {kpi.checkedItems}
              </div>
              <div className="mt-0.5 text-[11px] text-slate-500">
                {draftRestored ? 'Draf otomatis dipulihkan' : `Dari ${locationItems.length} item lokasi`}
              </div>
            </div>
            <div className="p-4">
              <div className="text-xs font-medium text-slate-500">Total Input (+/-)</div>
              <div className="mt-1 text-2xl font-mono tabular-nums font-bold text-slate-900">
                {kpi.totalSteps}
              </div>
              <div className="mt-0.5 text-[11px] text-slate-500">Langkah tambah &amp; koreksi</div>
            </div>
            <div className="p-4">
              <div className="text-xs font-medium text-slate-500">Total Fisik Terhitung</div>
              <div className="mt-1 text-2xl font-mono tabular-nums font-bold text-blue-700">
                {kpi.totalCountedQty.toLocaleString('id-ID')}
              </div>
              <div className="mt-0.5 text-[11px] text-slate-500">
                {selectedLocation?.code} · {checkDate}
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                if (kpi.diffItems > 0 || onlySelisih) {
                  setOnlySelisih((v) => !v);
                }
              }}
              className={`p-4 text-left transition-colors ${
                kpi.diffItems > 0 || onlySelisih
                  ? 'hover:bg-amber-50/50 cursor-pointer'
                  : 'cursor-default'
              } ${onlySelisih ? 'bg-amber-50/70' : ''}`}
            >
              <div className="flex items-center justify-between gap-2 text-xs font-medium text-slate-500">
                <span>Selisih vs Fisik Awal</span>
                {kpi.diffItems > 0 && (
                  <span className="text-[11px] font-semibold text-amber-700">
                    {onlySelisih ? 'Filter aktif' : 'Filter selisih →'}
                  </span>
                )}
              </div>
              <div
                className={`mt-1 text-2xl font-mono tabular-nums font-bold ${
                  kpi.checkedItems === 0
                    ? 'text-slate-400'
                    : kpi.netSelisih < 0
                      ? 'text-red-700'
                      : kpi.netSelisih > 0
                        ? 'text-emerald-700'
                        : 'text-slate-900'
                }`}
              >
                {kpi.checkedItems === 0
                  ? '—'
                  : kpi.netSelisih > 0
                    ? `+${kpi.netSelisih.toLocaleString('id-ID')}`
                    : kpi.netSelisih.toLocaleString('id-ID')}
              </div>
              <div className="mt-0.5 text-[11px] text-slate-500">
                {kpi.diffItems} item masih selisih
              </div>
            </button>
          </div>

          {/* Active Unsaved Item Lock Banner */}
          {activeEdit && (() => {
            const editItem = itemByCode.get(activeEdit.kodeStok);
            const editTally = tallies[activeEdit.kodeStok] || null;
            const editTotal = editTally ? sumSteps(editTally.steps) : 0;
            const editAwal = getFisikAwal(activeEdit.kodeStok);
            const editDiff = editTotal - editAwal;
            const isVisibleOnPage = paginatedItems.some((i) => i.kodeStok === activeEdit.kodeStok);

            return (
              <div className="rounded-xl border border-blue-300 bg-blue-50 px-4 py-3 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                <div className="flex items-start sm:items-center gap-2.5 min-w-0">
                  <Lock className="w-4 h-4 text-blue-700 shrink-0 mt-0.5 sm:mt-0" />
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-blue-950">
                      Sedang menginput{' '}
                      <span className="font-mono">{activeEdit.kodeStok}</span>
                      {editItem ? ` — ${editItem.name}` : ''} (Belum Disimpan)
                    </div>
                    <div className="text-xs text-blue-800 mt-0.5">
                      Hasil cek sementara:{' '}
                      <span className="font-mono font-bold">
                        {editTotal.toLocaleString('id-ID')}
                      </span>{' '}
                      · Selisih:{' '}
                      <span className="font-mono font-semibold">
                        {editDiff > 0
                          ? `+${editDiff.toLocaleString('id-ID')}`
                          : editDiff.toLocaleString('id-ID')}
                      </span>{' '}
                      · Simpan barang ini dulu sebelum menambah atau mengurangi barang lain.
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  {!isVisibleOnPage && (
                    <button
                      type="button"
                      onClick={() => {
                        setOnlyPrevStock(false);
                        setOnlySelisih(false);
                        setScopeFilter('location');
                        setSearchQuery(activeEdit.kodeStok);
                      }}
                      className="px-3 py-1.5 text-xs font-medium text-blue-900 bg-white border border-blue-200 hover:bg-blue-100/70 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
                    >
                      Lihat Barang Ini
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={savingItem}
                    onClick={handleCancelActiveItem}
                    className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg disabled:opacity-50 transition-colors whitespace-nowrap cursor-pointer"
                  >
                    Batal
                  </button>
                  <button
                    type="button"
                    disabled={savingItem}
                    onClick={() => void handleSaveActiveItem()}
                    className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg disabled:opacity-50 transition-colors whitespace-nowrap cursor-pointer"
                  >
                    <Save className="w-3.5 h-3.5" />
                    {savingItem ? 'Menyimpan...' : 'Simpan Barang Ini'}
                  </button>
                </div>
              </div>
            );
          })()}

          {error && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-xs font-medium text-red-800 flex items-center justify-between gap-2">
              <span>{error}</span>
              <button
                type="button"
                onClick={() => setError(null)}
                className="text-red-700 hover:text-red-900 cursor-pointer"
                aria-label="Tutup error"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {lastActionBanner && !activeEdit && (
            <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2.5 flex items-center justify-between gap-3 text-xs font-medium text-emerald-900">
              <div className="flex items-center gap-2 min-w-0">
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                <span className="truncate">{lastActionBanner}</span>
              </div>
              <button
                type="button"
                onClick={() => setLastActionBanner(null)}
                className="text-emerald-700 hover:text-emerald-900 shrink-0 cursor-pointer"
                aria-label="Tutup info"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* Scope Tabs, Stock/Selisih Filters + Top Quick Prev/Next Controls */}
          <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex flex-wrap items-center gap-1 p-1 bg-white border border-slate-200 rounded-lg">
                <button
                  type="button"
                  onClick={() => setScopeFilter('location')}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    scopeFilter === 'location'
                      ? 'bg-slate-900 text-white'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Barang Lokasi Ini ({locationItems.length})
                </button>
                <button
                  type="button"
                  onClick={() => setScopeFilter('all_master')}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    scopeFilter === 'all_master'
                      ? 'bg-slate-900 text-white'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Semua Master ({uniqueItems.length})
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setScopeFilter('checked');
                    setOnlyUnchecked(false);
                  }}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    scopeFilter === 'checked'
                      ? 'bg-blue-600 text-white'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Sudah Dicek ({checkedCodes.length})
                </button>
              </div>

              <button
                type="button"
                onClick={() => {
                  const next = !onlyUnchecked;
                  setOnlyUnchecked(next);
                  if (next) {
                    setOnlySelisih(false);
                    if (scopeFilter === 'checked') setScopeFilter('location');
                  }
                }}
                aria-pressed={onlyUnchecked}
                title="Tampilkan item yang belum diinput sama sekali (kosong/null). Item yang diinput 0 dianggap sudah dicek."
                className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  onlyUnchecked
                    ? 'bg-indigo-50 border-indigo-300 text-indigo-900'
                    : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                }`}
              >
                <Clock
                  className={`w-3.5 h-3.5 ${
                    onlyUnchecked ? 'text-indigo-600' : 'text-slate-400'
                  }`}
                />
                <span>
                  Belum Dicek (<span className="font-mono">{uncheckedCount}</span>)
                </span>
              </button>

              <button
                type="button"
                onClick={() => setOnlyPrevStock((v) => !v)}
                aria-pressed={onlyPrevStock}
                className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  onlyPrevStock
                    ? 'bg-emerald-50 border-emerald-300 text-emerald-800'
                    : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                }`}
              >
                <Filter className="w-3.5 h-3.5" />
                Ada Stok Sebelumnya ({prevStockCount})
              </button>

              <button
                type="button"
                onClick={() => {
                  const next = !onlySelisih;
                  setOnlySelisih(next);
                  if (next) setOnlyUnchecked(false);
                }}
                aria-pressed={onlySelisih}
                className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  onlySelisih
                    ? 'bg-amber-50 border-amber-300 text-amber-900'
                    : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                }`}
              >
                <AlertTriangle
                  className={`w-3.5 h-3.5 ${
                    onlySelisih || selisihCount > 0 ? 'text-amber-600' : 'text-slate-400'
                  }`}
                />
                <span>
                  Masih Selisih (
                  <span
                    className={
                      selisihCount > 0 && !onlySelisih
                        ? 'font-mono font-semibold text-amber-700'
                        : 'font-mono'
                    }
                  >
                    {selisihCount}
                  </span>
                  )
                </span>
              </button>

              {(onlyUnchecked || onlyPrevStock || onlySelisih) && (
                <button
                  type="button"
                  onClick={() => {
                    setOnlyUnchecked(false);
                    setOnlyPrevStock(false);
                    setOnlySelisih(false);
                  }}
                  className="inline-flex items-center gap-1 px-2.5 py-2 text-xs font-medium text-slate-500 hover:text-slate-900 cursor-pointer whitespace-nowrap"
                >
                  <X className="w-3.5 h-3.5" />
                  Reset Filter
                </button>
              )}
            </div>

            {filteredItems.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 sm:gap-3 text-xs text-slate-600 shrink-0">
                <span>
                  Halaman{' '}
                  <span className="font-mono font-semibold text-slate-900">{safePage}</span> /{' '}
                  <span className="font-mono font-semibold text-slate-900">{totalPages}</span> ·
                  Grid 3×5 ({paginatedItems.length} barang)
                </span>
                {totalPages > 1 && (
                  <div className="inline-flex items-center gap-1">
                    <button
                      type="button"
                      disabled={safePage <= 1}
                      onClick={() => goToPage(safePage - 1)}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 disabled:opacity-40 cursor-pointer whitespace-nowrap"
                    >
                      <ChevronLeft className="w-3.5 h-3.5" />
                      Sebelumnya
                    </button>
                    <button
                      type="button"
                      disabled={safePage >= totalPages}
                      onClick={() => goToPage(safePage + 1)}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-40 cursor-pointer whitespace-nowrap"
                    >
                      Berikutnya
                      <ChevronRight className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* 3 x 5 Visual Photo Grid (15 Items Per Page) */}
          {paginatedItems.length === 0 ? (
            <div className="bg-white border border-slate-200 rounded-xl p-10 text-center space-y-2">
              <p className="text-sm font-medium text-slate-900">
                {searchQuery.trim()
                  ? `Barang "${searchQuery.trim()}" tidak ditemukan pada filter aktif.`
                  : onlyUnchecked
                    ? 'Semua barang pada cakupan ini sudah dicek.'
                    : onlySelisih
                      ? 'Tidak ada barang yang masih selisih saat ini.'
                      : onlyPrevStock
                        ? 'Belum ada barang dengan stok sebelumnya (> 0) pada pilihan ini.'
                        : 'Tidak ada barang yang ditampilkan untuk filter ini.'}
              </p>
              <p className="text-xs text-slate-500">
                {onlyUnchecked
                  ? 'Tidak ada lagi item yang belum diinput (null). Item yang diinput 0 tercatat di tab "Sudah Dicek".'
                  : onlySelisih
                    ? 'Semua barang yang sudah dicek sesuai dengan Stok Awal, atau belum ada hasil cek yang memiliki selisih.'
                    : searchQuery.trim()
                      ? 'Periksa kembali Kode Stok/nama barang atau matikan filter aktif untuk mencari di seluruh katalog.'
                      : 'Nonaktifkan filter aktif atau pilih tab "Semua Master" untuk melihat seluruh barang.'}
              </p>
              {(searchQuery.trim() || onlyUnchecked || onlyPrevStock || onlySelisih) && (
                <div className="pt-2 flex flex-wrap items-center justify-center gap-2">
                  {(onlyUnchecked || onlyPrevStock || onlySelisih) && (
                    <button
                      type="button"
                      onClick={() => {
                        setOnlyUnchecked(false);
                        setOnlyPrevStock(false);
                        setOnlySelisih(false);
                      }}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg cursor-pointer"
                    >
                      Matikan Filter Aktif
                    </button>
                  )}
                  {searchQuery.trim() && (
                    <button
                      type="button"
                      onClick={() => setSearchQuery('')}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg cursor-pointer"
                    >
                      Hapus Pencarian
                    </button>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {paginatedItems.map((item) => {
                const tally = tallies[item.kodeStok] || null;
                const fisikAwal = getFisikAwal(item.kodeStok);
                const totalCek = tally ? sumSteps(tally.steps) : null;
                const selisih = totalCek !== null ? totalCek - fisikAwal : null;
                const qtyVal = cardQtyInput[item.kodeStok] ?? '';
                const spotVal = cardSpotInput[item.kodeStok] ?? '';
                const isSpotExpanded = expandedSpotCard === item.kodeStok;
                const isEditingThis = activeEdit?.kodeStok === item.kodeStok;
                const isLockedByOther = Boolean(activeEdit && activeEdit.kodeStok !== item.kodeStok);

                return (
                  <article
                    key={item.kodeStok}
                    className={`bg-white border rounded-xl overflow-hidden flex flex-col transition-colors ${
                      isEditingThis
                        ? 'border-blue-500 ring-2 ring-blue-500/20'
                        : tally
                          ? selisih !== null && selisih !== 0
                            ? 'border-amber-400'
                            : 'border-emerald-400'
                          : 'border-slate-200'
                    }`}
                  >
                    {/* Top Product Photo with Clean Scrim Metadata */}
                    <div className="relative aspect-[4/3] bg-slate-100 border-b border-slate-100 overflow-hidden">
                      <ItemPhoto
                        photoUrl={item.photoUrl}
                        alt={item.name}
                        sku={item.kodeStok}
                        className="w-full h-full"
                      />
                      <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-slate-950/75 via-slate-950/25 to-transparent px-3 pt-6 pb-2 flex items-end justify-between gap-2">
                        <span className="font-mono text-xs font-semibold text-white tracking-tight">
                          {item.kodeStok}
                        </span>
                        {isEditingThis ? (
                          <span className="text-[11px] font-semibold text-blue-200 whitespace-nowrap">
                            Belum Disimpan
                          </span>
                        ) : tally ? (
                          <span
                            className={`text-[11px] font-semibold whitespace-nowrap ${
                              selisih !== null && selisih !== 0
                                ? 'text-amber-200'
                                : 'text-emerald-200'
                            }`}
                          >
                            {selisih !== null && selisih !== 0
                              ? `Selisih ${selisih > 0 ? `+${selisih.toLocaleString('id-ID')}` : selisih.toLocaleString('id-ID')}`
                              : `Sesuai · ${tally.steps.length}×`}
                          </span>
                        ) : (
                          <span className="text-[11px] font-medium text-slate-200/90 whitespace-nowrap">
                            Belum Dicek
                          </span>
                        )}
                      </div>
                    </div>

                    {/* Card Body */}
                    <div className="p-3.5 flex-1 flex flex-col gap-3">
                      <div>
                        <h3
                          className="text-sm font-semibold text-slate-900 line-clamp-2 leading-snug"
                          title={item.name}
                        >
                          {item.name}
                        </h3>
                        <div className="text-xs text-slate-500 mt-0.5 flex items-center gap-1.5">
                          <span className="truncate">{item.category}</span>
                          <span aria-hidden="true">·</span>
                          <span className="shrink-0">{item.unit}</span>
                        </div>
                      </div>

                      {/* Before / After / Diff Strip */}
                      <div className="grid grid-cols-3 bg-slate-50 border border-slate-200/80 rounded-lg divide-x divide-slate-200/80 text-center py-2">
                        <div className="px-1.5">
                          <div className="text-[11px] text-slate-500">Stok Awal</div>
                          <div className="font-mono tabular-nums text-sm font-semibold text-slate-800">
                            {fisikAwal.toLocaleString('id-ID')}
                          </div>
                        </div>
                        <div className="px-1.5">
                          <div className="text-[11px] text-blue-700 font-medium">Hasil Cek</div>
                          <div
                            className={`font-mono tabular-nums text-sm ${
                              totalCek !== null
                                ? 'font-bold text-blue-700'
                                : 'font-normal text-slate-400'
                            }`}
                          >
                            {totalCek !== null ? totalCek.toLocaleString('id-ID') : '—'}
                          </div>
                        </div>
                        <div className="px-1.5">
                          <div className="text-[11px] text-slate-500">Selisih</div>
                          <div
                            className={`font-mono tabular-nums text-sm font-semibold ${
                              selisih === null
                                ? 'text-slate-400'
                                : selisih < 0
                                  ? 'text-red-600'
                                  : selisih > 0
                                    ? 'text-emerald-700'
                                    : 'text-slate-600'
                            }`}
                          >
                            {selisih === null
                              ? '—'
                              : selisih > 0
                                ? `+${selisih.toLocaleString('id-ID')}`
                                : selisih.toLocaleString('id-ID')}
                          </div>
                        </div>
                      </div>

                      {/* Bagian / Lantai Quick Picker (shown on card when location has configured sections) */}
                      {locationSections.length > 0 && (() => {
                        const selectedSection =
                          cardSpotInput[item.kodeStok] !== undefined
                            ? cardSpotInput[item.kodeStok]
                            : effectiveActiveSection;
                        return (
                          <div className={`space-y-1.5 ${isLockedByOther ? 'opacity-50' : ''}`}>
                            <div className="flex items-center justify-between gap-1 text-[11px]">
                              <span className="inline-flex items-center gap-1 font-semibold text-slate-700">
                                <Layers className="w-3 h-3 text-blue-600" />
                                Bagian / Lantai
                              </span>
                              {selectedSection ? (
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (!guardActiveEdit(item.kodeStok)) return;
                                    setCardSpotInput((prev) => ({
                                      ...prev,
                                      [item.kodeStok]: '',
                                    }));
                                  }}
                                  className="font-medium text-blue-700 hover:text-slate-700 truncate cursor-pointer"
                                  title="Klik untuk melepas kunci bagian pada barang ini"
                                >
                                  {selectedSection} ×
                                </button>
                              ) : (
                                <span className="text-slate-500 truncate">
                                  Muncul saat Tambah/Kurang
                                </span>
                              )}
                            </div>
                            <div className="flex flex-wrap gap-1">
                              {locationSections.map((sec) => {
                                const isSelected = selectedSection === sec;
                                const sectionQty = tally
                                  ? tally.steps
                                      .filter((s) => s.spot === sec)
                                      .reduce((acc, s) => acc + s.delta, 0)
                                  : 0;
                                return (
                                  <button
                                    key={sec}
                                    type="button"
                                    onClick={() => {
                                      if (!guardActiveEdit(item.kodeStok)) return;
                                      if (pendingSectionStep?.kodeStok === item.kodeStok) {
                                        handleConfirmPendingSectionStep(sec);
                                        return;
                                      }
                                      setCardSpotInput((prev) => ({
                                        ...prev,
                                        [item.kodeStok]: isSelected ? '' : sec,
                                      }));
                                      setError(null);
                                    }}
                                    className={`inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded-md border transition-colors ${
                                      isSelected
                                        ? 'bg-blue-600 border-blue-600 text-white'
                                        : 'bg-slate-50 border-slate-200 text-slate-700 hover:border-blue-400 hover:bg-blue-50/60'
                                    } ${isLockedByOther ? 'cursor-not-allowed' : 'cursor-pointer'}`}
                                  >
                                    <span>{sec}</span>
                                    {sectionQty !== 0 && (
                                      <span
                                        className={`font-mono text-[10px] px-1 rounded ${
                                          isSelected
                                            ? 'bg-blue-500 text-white'
                                            : 'bg-white border border-slate-200 text-slate-700'
                                        }`}
                                      >
                                        {sectionQty}
                                      </span>
                                    )}
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        );
                      })()}

                      {/* Custom Add / Subtract Input Row */}
                      <div className={`flex items-center gap-1.5 ${isLockedByOther ? 'opacity-50' : ''}`}>
                        <input
                          type="text"
                          inputMode="numeric"
                          pattern="[0-9]*"
                          readOnly={isLockedByOther}
                          value={qtyVal}
                          onFocus={() => {
                            if (isLockedByOther) guardActiveEdit(item.kodeStok);
                          }}
                          onChange={(e) => {
                            if (isLockedByOther) return;
                            const digits = e.target.value.replace(/[^0-9]/g, '').slice(0, 8);
                            setCardQtyInput((prev) => ({
                              ...prev,
                              [item.kodeStok]: digits,
                            }));
                            if (pendingSectionStep?.kodeStok === item.kodeStok) {
                              setPendingSectionStep(null);
                            }
                          }}
                          onWheel={(e) => e.currentTarget.blur()}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              handleCardCustomApply(item.kodeStok, 'add');
                            }
                          }}
                          placeholder={
                            isLockedByOther && activeEdit
                              ? `Simpan ${activeEdit.kodeStok} dulu...`
                              : 'Jumlah (0+)...'
                          }
                          className="flex-1 min-w-0 px-2.5 py-2 text-xs font-mono tabular-nums border border-slate-200 rounded-md focus:outline-none focus:border-blue-600 read-only:bg-slate-50"
                        />
                        <button
                          type="button"
                          onClick={() => handleCardCustomApply(item.kodeStok, 'subtract')}
                          title={
                            isLockedByOther
                              ? 'Simpan barang sebelumnya terlebih dahulu'
                              : 'Kurangi stok pengecekan'
                          }
                          className={`inline-flex items-center gap-1 px-2.5 py-2 text-xs font-semibold text-red-700 bg-white border border-red-200 hover:bg-red-50 rounded-md transition-colors shrink-0 ${
                            isLockedByOther ? 'cursor-not-allowed' : 'cursor-pointer'
                          }`}
                        >
                          <Minus className="w-3.5 h-3.5" />
                          Kurang
                        </button>
                        <button
                          type="button"
                          onClick={() => handleCardCustomApply(item.kodeStok, 'add')}
                          title={
                            isLockedByOther
                              ? 'Simpan barang sebelumnya terlebih dahulu'
                              : 'Tambah stok pengecekan'
                          }
                          className={`inline-flex items-center gap-1 px-2.5 py-2 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-md transition-colors shrink-0 ${
                            isLockedByOther ? 'cursor-not-allowed' : 'cursor-pointer'
                          }`}
                        >
                          <Plus className="w-3.5 h-3.5" />
                          Tambah
                        </button>
                      </div>

                      {/* Inline Section / Floor Selector — pops open immediately when Tambah/Kurang is clicked */}
                      {pendingSectionStep?.kodeStok === item.kodeStok && locationSections.length > 0 && (
                        <div
                          className={`rounded-lg border p-2.5 space-y-2 ${
                            pendingSectionStep.mode === 'subtract'
                              ? 'border-red-300 bg-red-50/70'
                              : 'border-blue-300 bg-blue-50/70'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2 text-[11px]">
                            <span
                              className={`font-semibold ${
                                pendingSectionStep.mode === 'subtract'
                                  ? 'text-red-800'
                                  : 'text-blue-800'
                              }`}
                            >
                              Pilih bagian untuk{' '}
                              <span className="font-mono">
                                {pendingSectionStep.mode === 'subtract' ? '-' : '+'}
                                {pendingSectionStep.amount.toLocaleString('id-ID')}
                              </span>
                              :
                            </span>
                            <button
                              type="button"
                              onClick={() => setPendingSectionStep(null)}
                              className="text-slate-500 hover:text-slate-800 font-medium cursor-pointer"
                            >
                              Batal
                            </button>
                          </div>
                          <div className="flex flex-wrap gap-1.5">
                            {locationSections.map((sec) => {
                              const secQty = tally
                                ? tally.steps
                                    .filter((s) => s.spot === sec)
                                    .reduce((acc, s) => acc + s.delta, 0)
                                : 0;
                              return (
                                <button
                                  key={sec}
                                  type="button"
                                  onClick={() => handleConfirmPendingSectionStep(sec)}
                                  className={`inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold rounded-md border transition-colors cursor-pointer ${
                                    pendingSectionStep.mode === 'subtract'
                                      ? 'bg-white border-red-200 text-red-800 hover:bg-red-600 hover:border-red-600 hover:text-white'
                                      : 'bg-white border-blue-200 text-blue-800 hover:bg-blue-600 hover:border-blue-600 hover:text-white'
                                  }`}
                                >
                                  <span>{sec}</span>
                                  {secQty !== 0 && (
                                    <span className="font-mono text-[10px] opacity-80">
                                      ({secQty})
                                    </span>
                                  )}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}

                      {/* Save / Cancel Bar for the Active Edited Item */}
                      {isEditingThis && (
                        <div className="flex items-center gap-1.5 pt-1">
                          <button
                            type="button"
                            disabled={savingItem}
                            onClick={() => void handleSaveActiveItem()}
                            className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-md disabled:opacity-50 transition-colors cursor-pointer"
                          >
                            <Save className="w-3.5 h-3.5" />
                            {savingItem ? 'Menyimpan...' : 'Simpan Barang Ini'}
                          </button>
                          <button
                            type="button"
                            disabled={savingItem}
                            onClick={handleCancelActiveItem}
                            className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-md disabled:opacity-50 transition-colors cursor-pointer"
                          >
                            Batal
                          </button>
                        </div>
                      )}

                      {/* Optional Spot Note Toggle (only shown when location has no predefined Bagian) */}
                      {locationSections.length === 0 && (
                        <>
                          <div className="flex items-center justify-between text-xs pt-1 border-t border-slate-100">
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedSpotCard(isSpotExpanded ? null : item.kodeStok)
                              }
                              className="text-slate-500 hover:text-blue-700 font-medium cursor-pointer"
                            >
                              {isSpotExpanded
                                ? 'Tutup catatan titik'
                                : spotVal
                                  ? `Titik: ${spotVal}`
                                  : '+ Catatan titik/rak'}
                            </button>
                          </div>

                          {isSpotExpanded && (
                            <input
                              type="text"
                              maxLength={60}
                              value={spotVal}
                              onChange={(e) =>
                                setCardSpotInput((prev) => ({
                                  ...prev,
                                  [item.kodeStok]: e.target.value,
                                }))
                              }
                              placeholder="Titik rak/area (mis. Lantai 1, Rak A)..."
                              className="w-full px-2.5 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-md focus:bg-white focus:outline-none focus:border-blue-600"
                            />
                          )}
                        </>
                      )}

                      {/* Live Per-Section Summary (appears immediately after adding/subtracting stock) */}
                      {tally && (() => {
                        const sectionTotals = summarizeSectionTotals(tally.steps);
                        if (sectionTotals.length === 0) return null;
                        return (
                          <div className="pt-2 border-t border-slate-100 space-y-1.5">
                            <div className="flex items-center justify-between text-[11px]">
                              <span className="inline-flex items-center gap-1 font-semibold text-slate-700">
                                <Layers className="w-3 h-3 text-emerald-600" />
                                Bagian yang Sudah Diinput
                              </span>
                              <span className="text-slate-500">{sectionTotals.length} bagian</span>
                            </div>
                            <div className="flex flex-wrap gap-1.5">
                              {sectionTotals.map((st) => (
                                <span
                                  key={st.section}
                                  className="inline-flex items-center gap-1.5 px-2 py-1 text-[11px] font-medium rounded-md bg-slate-50 border border-slate-200 text-slate-800"
                                >
                                  <span>{st.section}</span>
                                  <span
                                    className={`font-mono tabular-nums font-bold ${
                                      st.qty < 0
                                        ? 'text-red-600'
                                        : st.qty > 0
                                          ? 'text-blue-700'
                                          : 'text-slate-600'
                                    }`}
                                  >
                                    {st.qty.toLocaleString('id-ID')}
                                  </span>
                                </span>
                              ))}
                            </div>
                          </div>
                        );
                      })()}

                      {/* Compact Breakdown Trail (click X to undo wrong input step) */}
                      {tally && tally.steps.length > 0 && (
                        <div className="pt-1.5 border-t border-slate-100 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-slate-600">
                          {tally.steps.map((step, sIdx) => (
                            <span
                              key={step.id}
                              className="inline-flex items-center gap-0.5 font-mono tabular-nums"
                            >
                              <span
                                className={
                                  step.delta < 0
                                    ? 'font-semibold text-red-700'
                                    : 'font-semibold text-blue-700'
                                }
                              >
                                {sIdx === 0
                                  ? step.delta
                                  : step.delta >= 0
                                    ? `+${step.delta}`
                                    : step.delta}
                              </span>
                              {step.spot && (
                                <span
                                  className="font-sans text-slate-500 max-w-[140px] truncate"
                                  title={step.spot}
                                >
                                  ({step.spot})
                                </span>
                              )}
                              <button
                                type="button"
                                onClick={() => removeTallyStep(item.kodeStok, step.id)}
                                className="text-slate-400 hover:text-red-600 cursor-pointer"
                                title="Hapus langkah ini jika salah input"
                                aria-label="Hapus langkah"
                              >
                                <X className="w-3 h-3" />
                              </button>
                              {sIdx < tally.steps.length - 1 && (
                                <span className="text-slate-300 ml-0.5" aria-hidden="true">
                                  ·
                                </span>
                              )}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}

          {/* Pagination Bar (15 per page — 3 x 5) */}
          {filteredItems.length > 0 && (
            <div className="bg-white border border-slate-200 rounded-xl px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="text-xs text-slate-600">
                Menampilkan{' '}
                <span className="font-mono font-semibold text-slate-900">
                  {startIndex + 1}–{Math.min(startIndex + PAGE_SIZE, filteredItems.length)}
                </span>{' '}
                dari{' '}
                <span className="font-mono font-semibold text-slate-900">
                  {filteredItems.length}
                </span>{' '}
                barang · 15 foto per halaman (3×5)
              </div>

              {totalPages > 1 && (
                <div className="flex flex-wrap items-center gap-1.5 self-start sm:self-auto">
                  <button
                    type="button"
                    disabled={safePage <= 1}
                    onClick={() => goToPage(safePage - 1)}
                    className="inline-flex items-center gap-1 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed transition-colors cursor-pointer whitespace-nowrap"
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
                        onClick={() => goToPage(entry)}
                        className={`min-w-[34px] h-8 px-2 text-xs font-mono font-medium rounded-lg border transition-colors cursor-pointer ${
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
                    onClick={() => goToPage(safePage + 1)}
                    className="inline-flex items-center gap-1 px-3.5 py-2 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-40 disabled:cursor-not-allowed transition-colors cursor-pointer whitespace-nowrap"
                  >
                    Berikutnya
                    <ChevronRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Bottom Finish Opname Bar */}
          <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
            <div className="flex flex-col sm:flex-row sm:items-center gap-3 flex-1">
              <input
                type="text"
                value={sessionNotes}
                onChange={(e) => setSessionNotes(e.target.value)}
                maxLength={SCHEMA_LIMITS.notesMax}
                placeholder="Catatan sesi opname (mis. Pengecekan gudang & dapur shift sore)..."
                className="flex-1 max-w-md px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-lg focus:bg-white focus:outline-none focus:border-blue-600"
              />
              <label className="inline-flex items-center gap-2 text-xs text-slate-700 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={applyToLiveStock}
                  onChange={(e) => setApplyToLiveStock(e.target.checked)}
                  className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                />
                Perbarui stok live lokasi sesuai hasil opname
              </label>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <button
                type="button"
                disabled={saving || checkedCodes.length === 0}
                onClick={handleOpenFinishModal}
                className="inline-flex items-center gap-1.5 px-4 py-2.5 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <CheckCircle2 className="w-4 h-4" />
                Selesaikan Opname ({checkedCodes.length} Barang)
              </button>
            </div>
          </div>
        </>
      )}

      {/* =================================================================== */}
      {/* FINISH OPNAME REVIEW & CONFIRMATION MODAL                           */}
      {/* =================================================================== */}
      {showFinishModal && selectedLocation && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-3 sm:p-4"
          onClick={() => {
            if (!saving) setShowFinishModal(false);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Konfirmasi Opname Selesai"
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-2xl bg-white border border-slate-200 rounded-2xl shadow-xl overflow-hidden flex flex-col max-h-[88vh]"
          >
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between gap-4">
              <div>
                <h3 className="text-base font-bold text-slate-900">
                  Konfirmasi Opname Selesai
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  {selectedLocation.code} — {selectedLocation.name} · Tanggal {checkDate}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowFinishModal(false)}
                className="p-1.5 text-slate-400 hover:text-slate-700 rounded-lg cursor-pointer"
                aria-label="Tutup konfirmasi"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-6 overflow-y-auto space-y-4">
              <div className="grid grid-cols-3 bg-slate-50 border border-slate-200 rounded-xl divide-x divide-slate-200 text-center py-3">
                <div className="px-2">
                  <div className="text-[11px] text-slate-500">Total Barang</div>
                  <div className="font-mono tabular-nums text-lg font-bold text-slate-900">
                    {kpi.checkedItems}
                  </div>
                </div>
                <div className="px-2">
                  <div className="text-[11px] text-slate-500">Total Fisik</div>
                  <div className="font-mono tabular-nums text-lg font-bold text-blue-700">
                    {kpi.totalCountedQty.toLocaleString('id-ID')}
                  </div>
                </div>
                <div className="px-2">
                  <div className="text-[11px] text-slate-500">Selisih Bersih</div>
                  <div
                    className={`font-mono tabular-nums text-lg font-bold ${
                      kpi.netSelisih < 0
                        ? 'text-red-700'
                        : kpi.netSelisih > 0
                          ? 'text-emerald-700'
                          : 'text-slate-900'
                    }`}
                  >
                    {kpi.netSelisih > 0
                      ? `+${kpi.netSelisih.toLocaleString('id-ID')}`
                      : kpi.netSelisih.toLocaleString('id-ID')}
                  </div>
                </div>
              </div>

              <div className="border border-slate-200 rounded-xl overflow-hidden">
                <div className="max-h-60 overflow-y-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 sticky top-0">
                      <tr>
                        <th className="py-2.5 px-3 font-semibold">Kode &amp; Nama Barang</th>
                        <th className="py-2.5 px-3 text-right font-semibold whitespace-nowrap">
                          Awal
                        </th>
                        <th className="py-2.5 px-3 text-right font-semibold whitespace-nowrap">
                          Hasil Cek
                        </th>
                        <th className="py-2.5 px-3 text-right font-semibold whitespace-nowrap">
                          Selisih
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {checkedCodes.map((code) => {
                        const t = tallies[code];
                        const it = itemByCode.get(code);
                        if (!t) return null;
                        const total = sumSteps(t.steps);
                        const diff = total - t.fisikAwal;
                        return (
                          <tr key={code}>
                            <td className="py-2 px-3">
                              <div className="font-mono font-semibold text-blue-700">{code}</div>
                              <div className="text-slate-800 truncate max-w-[260px]">
                                {it?.name || code}
                              </div>
                              {t.steps.some(
                                (s) => s.spot && s.spot !== 'Tersimpan' && s.spot !== 'Fisik awal'
                              ) && (
                                <div className="text-[11px] text-slate-500 truncate max-w-[260px] mt-0.5">
                                  {formatBreakdownNotes(t.steps)}
                                </div>
                              )}
                            </td>
                            <td className="py-2 px-3 text-right font-mono tabular-nums text-slate-600">
                              {t.fisikAwal.toLocaleString('id-ID')}
                            </td>
                            <td className="py-2 px-3 text-right font-mono tabular-nums font-bold text-slate-900">
                              {total.toLocaleString('id-ID')}
                            </td>
                            <td
                              className={`py-2 px-3 text-right font-mono tabular-nums font-semibold ${
                                diff < 0
                                  ? 'text-red-700'
                                  : diff > 0
                                    ? 'text-emerald-700'
                                    : 'text-slate-500'
                              }`}
                            >
                              {diff > 0
                                ? `+${diff.toLocaleString('id-ID')}`
                                : diff.toLocaleString('id-ID')}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="space-y-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Catatan Opname (Opsional)
                  </label>
                  <input
                    type="text"
                    value={sessionNotes}
                    onChange={(e) => setSessionNotes(e.target.value)}
                    maxLength={SCHEMA_LIMITS.notesMax}
                    placeholder="Misal: Opname akhir bulan selesai diperiksa..."
                    className="w-full px-3 py-2 text-xs bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
                  />
                </div>
                <label className="inline-flex items-center gap-2 text-xs text-slate-700 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={applyToLiveStock}
                    onChange={(e) => setApplyToLiveStock(e.target.checked)}
                    className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                  />
                  Perbarui stok live di {selectedLocation.name} sesuai hasil opname ini
                </label>
              </div>
            </div>

            <div className="px-6 py-4 bg-slate-50 border-t border-slate-200 flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={saving}
                onClick={() => setShowFinishModal(false)}
                className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg cursor-pointer"
              >
                Kembali Cek Barang
              </button>
              <button
                type="button"
                disabled={saving || checkedCodes.length === 0}
                onClick={() => void handleConfirmFinishOpname()}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg disabled:opacity-50 transition-colors cursor-pointer whitespace-nowrap"
              >
                <CheckCircle2 className="w-4 h-4" />
                {saving ? 'Menyimpan...' : 'Tandai Opname Selesai'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
