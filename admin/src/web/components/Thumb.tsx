import { useEffect, useState } from 'react';
import type { Photo } from '../../shared/api';
import { cfImage } from '../lib/images';

/** Photo thumbnail on its placeholder colour. If the image host 404s (just uploaded, CDN not caught up) the colour block stays. */
export function Thumb({ photo, aspect = 'aspect-[4/3]', big = false, className = '' }: { photo: Pick<Photo, 'key' | 'alt' | 'title' | 'color' | 'id' | 'width' | 'height'>; aspect?: string; big?: boolean; className?: string }) {
  const [failed, setFailed] = useState(false);
  // One quiet retry a few seconds after a failure (a fresh upload may not be on the CDN yet), then the colour block stays.
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    setFailed(false);
    setAttempt(0);
  }, [photo.key]);
  useEffect(() => {
    if (!failed || attempt > 0) return;
    const t = setTimeout(() => {
      setAttempt(1);
      setFailed(false);
    }, 4000);
    return () => clearTimeout(t);
  }, [failed, attempt]);
  const label = photo.alt || photo.title || photo.id;
  const sizes = big ? '(min-width: 1024px) 800px, 100vw' : '(min-width: 1024px) 220px, 45vw';
  return (
    <div className={`relative overflow-hidden ${aspect} ${className}`} style={{ backgroundColor: photo.color }}>
      {!failed && (
        <img
          key={attempt}
          src={cfImage(photo.key, big ? 1200 : 400)}
          srcSet={big ? `${cfImage(photo.key, 1200)} 1200w, ${cfImage(photo.key, 2400)} 2400w` : `${cfImage(photo.key, 400)} 400w, ${cfImage(photo.key, 800)} 800w`}
          sizes={sizes}
          alt={label}
          loading="lazy"
          decoding="async"
          draggable={false}
          onError={() => setFailed(true)}
          className={`absolute inset-0 h-full w-full ${big ? 'object-contain' : 'object-cover'}`}
        />
      )}
    </div>
  );
}
