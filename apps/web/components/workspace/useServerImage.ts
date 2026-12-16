'use client';

import { useState } from 'react';

export function useServerImage(src: string | null) {
  const [failed, setFailed] = useState<string | null>(null);
  if (!src || failed === src) return null;

  return {
    src,
    decoding: 'async' as const,
    referrerPolicy: 'no-referrer' as const,
    ref: (image: HTMLImageElement | null) => {
      // A cached CDN error can precede hydration and the React error listener.
      if (image?.complete && image.naturalWidth === 0 && image.currentSrc) setFailed(src);
    },
    onError: () => setFailed(src),
  };
}
