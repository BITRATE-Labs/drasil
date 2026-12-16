'use client';

import { useEffect, useRef, useState } from 'react';
import { WorkspaceIcon } from './workspace/WorkspaceIcon';

type Theme = 'light' | 'dark';

const themeStorageKey = 'drasil-theme';

function isTheme(value: string | null): value is Theme {
  return value === 'light' || value === 'dark';
}

function storedTheme(): Theme | null {
  try {
    const value = localStorage.getItem(themeStorageKey);
    return isTheme(value) ? value : null;
  } catch {
    return null;
  }
}

function currentTheme(): Theme {
  const theme = storedTheme();
  if (theme) {
    return theme;
  }

  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function saveTheme(theme: Theme): void {
  try {
    localStorage.setItem(themeStorageKey, theme);
  } catch {
    // The visible theme still changes even if the browser blocks persistence.
  }
}

export function ThemeToggle() {
  const [theme, setTheme] = useState<Theme | null>(null);
  const choice = useRef<Theme | null>(null);
  const cleanup = useRef<(() => void) | null>(null);

  useEffect(() => {
    const current = currentTheme();
    const stored = storedTheme();
    if (stored) {
      document.documentElement.dataset.theme = stored;
    }
    choice.current = current;
    setTheme(current);
    return () => cleanup.current?.();
  }, []);

  const nextTheme = theme === 'dark' ? 'light' : 'dark';

  return (
    <button
      aria-label="Toggle light and dark mode"
      className="icon-button theme-toggle"
      onClick={() => {
        cleanup.current?.();
        const root = document.documentElement;
        // Navigation can start before the browser takes its first transition snapshot.
        const requested = choice.current === 'dark' ? 'light' : 'dark';
        choice.current = requested;
        saveTheme(requested);
        const change = () => {
          if (choice.current !== requested) return;
          root.dataset.theme = requested;
          setTheme(requested);
        };
        if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
          change();
          return;
        }
        // Cross-fade the page once, without persistent transitions on every inbox row.
        if (document.startViewTransition) {
          root.dataset.themeFade = 'page';
          const transition = document.startViewTransition(change);
          const reset = () => {
            if (cleanup.current !== finish) return;
            delete root.dataset.themeFade;
            cleanup.current = null;
          };
          const finish = () => {
            transition.skipTransition();
            reset();
          };
          cleanup.current = finish;
          // A second click can skip the first transition before its first frame.
          void transition.ready.catch(() => undefined);
          void transition.finished.then(reset, reset);
          return;
        }
        root.dataset.themeFade = 'colors';
        const timer = window.setTimeout(resetColors, 380);
        function resetColors() {
          window.clearTimeout(timer);
          delete root.dataset.themeFade;
          cleanup.current = null;
        }
        cleanup.current = resetColors;
        change();
      }}
      disabled={theme === null}
      title={theme === null ? undefined : `Switch to ${nextTheme} mode`}
      type="button"
    >
      <WorkspaceIcon name={theme === 'dark' ? 'sun' : 'moon'} size={16} />
    </button>
  );
}
