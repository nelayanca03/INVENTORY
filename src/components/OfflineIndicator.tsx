import React from 'react';
import { CloudOff, RefreshCw, WifiOff } from 'lucide-react';

interface OfflineIndicatorProps {
  isBrowserOnline: boolean;
  isManualOffline: boolean;
  hasPendingWrites: boolean;
  onReconnect: () => void;
}

export const OfflineIndicator: React.FC<OfflineIndicatorProps> = ({
  isBrowserOnline,
  isManualOffline,
  hasPendingWrites,
  onReconnect,
}) => {
  const isOffline = !isBrowserOnline || isManualOffline;
  if (!isOffline && !hasPendingWrites) return null;

  return (
    <div
      role="status"
      className="fixed bottom-4 right-4 z-40 flex items-center gap-3 rounded-lg border border-amber-300 bg-amber-50 px-4 py-2.5 text-xs font-medium text-amber-950 shadow-sm max-w-md"
    >
      {isOffline ? (
        <WifiOff className="w-4 h-4 text-amber-700 shrink-0" />
      ) : (
        <RefreshCw className="w-4 h-4 text-blue-700 animate-spin shrink-0" />
      )}
      <div className="min-w-0">
        {isOffline ? (
          <span>
            Mode Offline aktif — perubahan disimpan ke cache lokal
            {hasPendingWrites ? ' (menunggu sinkronisasi).' : '.'}
          </span>
        ) : (
          <span>Menyinkronkan perubahan lokal ke server...</span>
        )}
      </div>
      {isManualOffline && isBrowserOnline && (
        <button
          type="button"
          onClick={onReconnect}
          className="inline-flex items-center gap-1.5 rounded-md bg-amber-900 px-2.5 py-1 text-xs font-medium text-white hover:bg-amber-800 transition-colors whitespace-nowrap shrink-0"
        >
          <CloudOff className="w-3 h-3" />
          Sinkronkan
        </button>
      )}
    </div>
  );
};
