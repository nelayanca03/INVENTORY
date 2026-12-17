import React, { useEffect, useState } from 'react';
import { Package } from 'lucide-react';
import { resolvePhotoUrl } from '../lib/photoCache';
import { getDefaultCatalogPhotoUrl } from '../lib/catalogPhotos';

interface ItemPhotoProps {
  photoUrl: string;
  alt: string;
  sku?: string;
  className?: string;
}

export const ItemPhoto: React.FC<ItemPhotoProps> = ({
  photoUrl,
  alt,
  sku,
  className = 'w-12 h-12',
}) => {
  const effectivePhotoUrl = photoUrl || getDefaultCatalogPhotoUrl(sku) || '';
  const [resolvedSrc, setResolvedSrc] = useState<string | null>(
    effectivePhotoUrl && !effectivePhotoUrl.startsWith('local://') ? effectivePhotoUrl : null
  );
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    setFailed(false);
    if (!effectivePhotoUrl) {
      setResolvedSrc(null);
      return;
    }
    if (!effectivePhotoUrl.startsWith('local://')) {
      setResolvedSrc(effectivePhotoUrl);
      return;
    }
    resolvePhotoUrl(effectivePhotoUrl).then((url) => {
      if (active) setResolvedSrc(url);
    });
    return () => {
      active = false;
    };
  }, [effectivePhotoUrl]);

  if (!resolvedSrc || failed) {
    return (
      <div
        className={`${className} flex flex-col items-center justify-center bg-slate-100 border border-slate-200 text-slate-400 select-none overflow-hidden`}
        aria-label={alt}
      >
        <Package className="w-5 h-5 text-slate-400" />
        {sku && (
          <span className="mt-1 font-mono text-[10px] font-medium text-slate-500 px-1 truncate max-w-full">
            {sku}
          </span>
        )}
      </div>
    );
  }

  return (
    <img
      src={resolvedSrc}
      alt={alt}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className={`${className} object-cover bg-slate-100`}
    />
  );
};
