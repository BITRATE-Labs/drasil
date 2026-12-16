'use client';

import { useSyncExternalStore } from 'react';

const subscribe = () => () => undefined;

// Server HTML can be visible before React can filter or open the menu.
// Use the server snapshot through hydration, then enable the control with its handlers.
export function useServerControlsReady(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => true,
    () => false
  );
}
