import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Calendar, ChevronLeft, ChevronRight, X } from 'lucide-react';

export interface DateRangeValue {
  start: string; // YYYY-MM-DD or ''
  end: string; // YYYY-MM-DD or ''
}

interface DateRangePickerProps {
  value: DateRangeValue;
  onChange: (next: DateRangeValue) => void;
  allowClear?: boolean;
  disabled?: boolean;
  highlightedDates?: Set<string>;
  placeholder?: string;
  align?: 'left' | 'right';
  className?: string;
}

const MONTH_NAMES = [
  'Januari',
  'Februari',
  'Maret',
  'April',
  'Mei',
  'Juni',
  'Juli',
  'Agustus',
  'September',
  'Oktober',
  'November',
  'Desember',
];

const SHORT_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'Mei',
  'Jun',
  'Jul',
  'Agu',
  'Sep',
  'Okt',
  'Nov',
  'Des',
];

const DAY_HEADERS = ['Min', 'Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab'];

export function toIsoDate(dt: Date): string {
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const d = String(dt.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function getTodayIso(): string {
  return toIsoDate(new Date());
}

export function formatShortDate(iso: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
  const [y, m, d] = iso.split('-').map(Number);
  return `${d} ${SHORT_MONTHS[m - 1]} ${y}`;
}

export function formatRangeDisplay(range: DateRangeValue, emptyLabel = 'Semua Tanggal'): string {
  if (!range.start && !range.end) return emptyLabel;
  const s = range.start || range.end;
  const e = range.end || range.start;
  if (s === e) return formatShortDate(s);
  const [sy, sm, sd] = s.split('-').map(Number);
  const [ey, em, ed] = e.split('-').map(Number);
  if (sy === ey && sm === em) {
    return `${sd}–${ed} ${SHORT_MONTHS[sm - 1]} ${sy}`;
  }
  if (sy === ey) {
    return `${sd} ${SHORT_MONTHS[sm - 1]} – ${ed} ${SHORT_MONTHS[em - 1]} ${sy}`;
  }
  return `${formatShortDate(s)} – ${formatShortDate(e)}`;
}

export const DateRangePicker: React.FC<DateRangePickerProps> = ({
  value,
  onChange,
  allowClear = false,
  disabled = false,
  highlightedDates,
  placeholder = 'Pilih Rentang Tanggal',
  align = 'left',
  className = '',
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);

  const initialAnchor = value.start || getTodayIso();
  const [viewYear, setViewYear] = useState(() => Number(initialAnchor.slice(0, 4)));
  const [viewMonth, setViewMonth] = useState(() => Number(initialAnchor.slice(5, 7)) - 1);

  // When pendingStart is set, user has clicked their first date and is picking the second click:
  // - clicking the SAME date again selects that 1 single date (start = end)
  // - clicking ANOTHER date selects the range [min, max]
  const [pendingStart, setPendingStart] = useState<string | null>(null);
  const [hoverDate, setHoverDate] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    const handleOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
        setPendingStart(null);
        setHoverDate(null);
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        setPendingStart(null);
        setHoverDate(null);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleKey);
    };
  }, [open]);

  const handleToggleOpen = () => {
    if (disabled) return;
    if (!open) {
      const anchor = value.start || getTodayIso();
      setViewYear(Number(anchor.slice(0, 4)));
      setViewMonth(Number(anchor.slice(5, 7)) - 1);
      setPendingStart(null);
      setHoverDate(null);
    }
    setOpen((prev) => !prev);
  };

  const handlePrevMonth = () => {
    if (viewMonth === 0) {
      setViewYear((y) => y - 1);
      setViewMonth(11);
    } else {
      setViewMonth((m) => m - 1);
    }
  };

  const handleNextMonth = () => {
    if (viewMonth === 11) {
      setViewYear((y) => y + 1);
      setViewMonth(0);
    } else {
      setViewMonth((m) => m + 1);
    }
  };

  const handleDateClick = (iso: string) => {
    if (pendingStart === null) {
      // First click: start range selection
      setPendingStart(iso);
      setHoverDate(iso);
      return;
    }

    // Second click:
    // - Same date clicked twice => single date
    // - Different date clicked => range from min to max
    const start = iso < pendingStart ? iso : pendingStart;
    const end = iso < pendingStart ? pendingStart : iso;
    onChange({ start, end });
    setPendingStart(null);
    setHoverDate(null);
    setOpen(false);
  };

  const applyShortcut = (start: string, end: string) => {
    onChange({ start, end });
    setPendingStart(null);
    setHoverDate(null);
    setOpen(false);
  };

  const calendarCells = useMemo(() => {
    const firstOfMonth = new Date(viewYear, viewMonth, 1);
    const startWeekday = firstOfMonth.getDay();
    const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();

    const cells: { iso: string; day: number; inMonth: boolean }[] = [];

    // Leading days from previous month
    const prevMonthDays = new Date(viewYear, viewMonth, 0).getDate();
    for (let i = startWeekday - 1; i >= 0; i--) {
      const d = prevMonthDays - i;
      const dt = new Date(viewYear, viewMonth - 1, d);
      cells.push({ iso: toIsoDate(dt), day: d, inMonth: false });
    }

    // Current month days
    for (let d = 1; d <= daysInMonth; d++) {
      const dt = new Date(viewYear, viewMonth, d);
      cells.push({ iso: toIsoDate(dt), day: d, inMonth: true });
    }

    // Trailing days to complete 6 rows (or 5 if exact)
    const remainder = cells.length % 7;
    if (remainder !== 0) {
      const need = 7 - remainder;
      for (let d = 1; d <= need; d++) {
        const dt = new Date(viewYear, viewMonth + 1, d);
        cells.push({ iso: toIsoDate(dt), day: d, inMonth: false });
      }
    }

    return cells;
  }, [viewYear, viewMonth]);

  // Active preview bounds (either in-progress selection or committed range)
  const [activeStart, activeEnd] = useMemo(() => {
    if (pendingStart !== null) {
      const target = hoverDate || pendingStart;
      return target < pendingStart ? [target, pendingStart] : [pendingStart, target];
    }
    if (value.start && value.end) {
      return value.start <= value.end ? [value.start, value.end] : [value.end, value.start];
    }
    return ['', ''];
  }, [pendingStart, hoverDate, value.start, value.end]);

  const todayIso = getTodayIso();
  const hasValue = Boolean(value.start || value.end);

  return (
    <div ref={containerRef} className={`relative ${className}`}>
      <div className="flex items-center">
        <button
          type="button"
          disabled={disabled}
          onClick={handleToggleOpen}
          className={`w-full inline-flex items-center justify-between gap-2 px-3 py-2 text-xs sm:text-sm font-medium bg-white border rounded-lg transition-colors text-left disabled:bg-slate-50 disabled:text-slate-500 ${
            open
              ? 'border-blue-600 ring-2 ring-blue-600/20 text-slate-900'
              : 'border-slate-300 hover:border-slate-400 text-slate-900'
          }`}
        >
          <span className="inline-flex items-center gap-2 min-w-0 truncate">
            <Calendar className="w-4 h-4 text-blue-600 shrink-0" />
            <span className={`font-mono truncate ${hasValue ? 'text-slate-900' : 'text-slate-500 font-sans'}`}>
              {formatRangeDisplay(value, placeholder)}
            </span>
          </span>
          {allowClear && hasValue && !disabled && (
            <span
              role="button"
              tabIndex={0}
              aria-label="Hapus filter tanggal"
              onClick={(e) => {
                e.stopPropagation();
                onChange({ start: '', end: '' });
                setPendingStart(null);
                setOpen(false);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  e.stopPropagation();
                  onChange({ start: '', end: '' });
                  setPendingStart(null);
                  setOpen(false);
                }
              }}
              className="p-0.5 rounded text-slate-400 hover:text-slate-700 hover:bg-slate-100 shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </span>
          )}
        </button>
      </div>

      {open && (
        <div
          className={`absolute z-50 mt-2 w-[304px] max-w-[calc(100vw-2rem)] bg-white border border-slate-200 rounded-xl shadow-lg p-3.5 select-none ${
            align === 'right' ? 'right-0' : 'left-0'
          }`}
        >
          {/* Month Header */}
          <div className="flex items-center justify-between mb-3">
            <button
              type="button"
              onClick={handlePrevMonth}
              aria-label="Bulan sebelumnya"
              className="p-1.5 rounded-lg text-slate-600 hover:bg-slate-100 hover:text-slate-900"
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
            <div className="text-sm font-semibold text-slate-900">
              {MONTH_NAMES[viewMonth]} {viewYear}
            </div>
            <button
              type="button"
              onClick={handleNextMonth}
              aria-label="Bulan berikutnya"
              className="p-1.5 rounded-lg text-slate-600 hover:bg-slate-100 hover:text-slate-900"
            >
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>

          {/* Weekday Headers */}
          <div className="grid grid-cols-7 mb-1">
            {DAY_HEADERS.map((d) => (
              <div
                key={d}
                className="text-center text-[11px] font-semibold text-slate-400 py-1"
              >
                {d}
              </div>
            ))}
          </div>

          {/* Calendar Grid */}
          <div className="grid grid-cols-7 gap-y-0.5">
            {calendarCells.map((cell) => {
              const isStart = Boolean(activeStart && cell.iso === activeStart);
              const isEnd = Boolean(activeEnd && cell.iso === activeEnd);
              const isInRange = Boolean(
                activeStart && activeEnd && cell.iso > activeStart && cell.iso < activeEnd
              );
              const isToday = cell.iso === todayIso;
              const hasDot = Boolean(highlightedDates?.has(cell.iso));

              return (
                <button
                  key={cell.iso}
                  type="button"
                  onClick={() => handleDateClick(cell.iso)}
                  onMouseEnter={() => {
                    if (pendingStart !== null) setHoverDate(cell.iso);
                  }}
                  className={`relative h-9 flex flex-col items-center justify-center text-xs font-mono transition-colors ${
                    isStart || isEnd
                      ? 'bg-blue-600 text-white font-semibold rounded-lg z-10'
                      : isInRange
                        ? 'bg-blue-50 text-blue-900 font-medium rounded-none'
                        : cell.inMonth
                          ? 'text-slate-800 hover:bg-slate-100 rounded-lg'
                          : 'text-slate-300 hover:bg-slate-50 rounded-lg'
                  } ${isToday && !isStart && !isEnd ? 'ring-1 ring-inset ring-blue-400' : ''}`}
                >
                  <span>{cell.day}</span>
                  {hasDot && (
                    <span
                      className={`w-1 h-1 rounded-full mt-0.5 ${
                        isStart || isEnd ? 'bg-white' : 'bg-blue-600'
                      }`}
                    />
                  )}
                </button>
              );
            })}
          </div>

          {/* Helper Prompt */}
          <div className="mt-3 pt-2.5 border-t border-slate-100 text-[11px] text-slate-600">
            {pendingStart ? (
              <span className="text-blue-700 font-medium">
                Mulai: {formatShortDate(pendingStart)} — klik tanggal sama lagi untuk 1 hari, atau
                klik tanggal akhir untuk rentang.
              </span>
            ) : (
              <span>
                Klik 2× pada tanggal yang sama untuk pilih 1 hari, atau klik 2 tanggal berbeda untuk
                rentang.
              </span>
            )}
          </div>

          {/* Quick Shortcuts */}
          <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => applyShortcut(todayIso, todayIso)}
              className="px-2 py-1 text-[11px] font-medium bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-md"
            >
              Hari Ini
            </button>
            <button
              type="button"
              onClick={() => {
                const now = new Date();
                const past = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6);
                applyShortcut(toIsoDate(past), todayIso);
              }}
              className="px-2 py-1 text-[11px] font-medium bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-md"
            >
              7 Hari
            </button>
            <button
              type="button"
              onClick={() => {
                const now = new Date();
                const first = new Date(now.getFullYear(), now.getMonth(), 1);
                const last = new Date(now.getFullYear(), now.getMonth() + 1, 0);
                applyShortcut(toIsoDate(first), toIsoDate(last));
              }}
              className="px-2 py-1 text-[11px] font-medium bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-md"
            >
              Bulan Ini
            </button>
            {allowClear && (
              <button
                type="button"
                onClick={() => applyShortcut('', '')}
                className="px-2 py-1 text-[11px] font-medium bg-white border border-slate-200 hover:bg-slate-50 text-slate-600 rounded-md ml-auto"
              >
                Semua
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
