import React, { useState } from 'react';
import { ChevronDown, ChevronUp, Clock, CloudOff, RefreshCw, WifiOff } from 'lucide-react';
import type { OfflineQueuedOp } from '../lib/offlineStore';

interface OfflineIndicatorProps {
  isBrowserOnline: boolean;
  isManualOffline: boolean;
  pendingOps: OfflineQueuedOp[];
  onReconnect: () => void;
}

export const OfflineIndicator: React.FC<OfflineIndicatorProps> = ({
  isBrowserOnline,
  isManualOffline,
  pendingOps,
  onReconnect,
}) => {
  const [expanded, setExpanded] = useState(false);
  const isOffline = !isBrowserOnline || isManualOffline;
  const pendingCount = pendingOps.length;

  if (!isOffline && pendingCount === 0) return null;

  return (
    <div
      role="status"
      className="fixed bottom-4 left-4 right-4 sm:left-auto sm:right-4 z-40 rounded-xl border border-amber-300 bg-amber-50 text-xs font-medium text-amber-950 shadow-md sm:max-w-md overflow-hidden"
    >
      <div className="flex items-center gap-3 px-4 py-2.5">
        {isOffline ? (
          <WifiOff className="w-4 h-4 text-amber-700 shrink-0" />
        ) : (
          <RefreshCw className="w-4 h-4 text-blue-700 animate-spin shrink-0" />
        )}
        <div className="min-w-0 flex-1">
          {isOffline ? (
            <span>
              Mode Offline —{' '}
              {pendingCount > 0 ? (
                <>
                  <strong className="font-semibold">{pendingCount} perubahan</strong> tampil di UI
                  lokal &amp; belum masuk online.
                </>
              ) : (
                'perubahan tetap tampil di UI lokal dan otomatis tersinkron saat online.'
              )}
            </span>
          ) : (
            <span>
              Menyinkronkan <strong>{pendingCount} perubahan offline</strong> ke server online...
            </span>
          )}
        </div>

        {pendingCount > 0 && (
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            className="inline-flex items-center gap-0.5 text-[11px] font-semibold text-amber-900 hover:text-amber-700 whitespace-nowrap shrink-0 cursor-pointer"
            aria-label="Lihat antrean offline"
          >
            <span>Antrean</span>
            {expanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronUp className="w-3.5 h-3.5" />}
          </button>
        )}

        {isManualOffline && isBrowserOnline && (
          <button
            type="button"
            onClick={onReconnect}
            className="inline-flex items-center gap-1.5 rounded-md bg-amber-900 px-2.5 py-1 text-xs font-medium text-white hover:bg-amber-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <CloudOff className="w-3 h-3" />
            Sinkronkan
          </button>
        )}
      </div>

      {expanded && pendingCount > 0 && (
        <div className="border-t border-amber-200 bg-white/90 px-4 py-2.5 max-h-48 overflow-y-auto space-y-1.5">
          <div className="text-[11px] font-semibold text-slate-600">
            Menunggu koneksi online ({pendingCount} aksi):
          </div>
          {pendingOps.map((op) => (
            <div
              key={op.id}
              className="flex items-center justify-between gap-3 text-[11px] text-slate-700 py-0.5"
            >
              <span className="truncate">{op.label}</span>
              <span className="inline-flex items-center gap-1 font-mono text-[10px] text-slate-500 whitespace-nowrap shrink-0">
                <Clock className="w-3 h-3" />
                {new Date(op.createdAt).toLocaleTimeString('id-ID', {
                  hour: '2-digit',
                  minute: '2-digit',
                })}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
