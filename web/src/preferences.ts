import { useCallback, useState } from 'react';

const PREFIX = 'microseg.ui.v1.';

const ALLOWED = {
  theme: ['dark', 'light'],
  lang: ['ja', 'en'],
  wheelMode: ['auto', 'mouse', 'trackpad'],
} as const;

type Allowed = typeof ALLOWED;
export type PreferenceKey = keyof Allowed;
export type PreferenceValue<K extends PreferenceKey> = Allowed[K][number];

function isAllowed<K extends PreferenceKey>(key: K, value: unknown): value is PreferenceValue<K> {
  return (ALLOWED[key] as readonly unknown[]).includes(value);
}

function read<K extends PreferenceKey>(key: K): PreferenceValue<K> {
  try {
    const stored: unknown = window.localStorage.getItem(PREFIX + key);
    if (isAllowed(key, stored)) return stored;
  } catch {
    // Storage unavailable: use the default.
  }
  return ALLOWED[key][0];
}

function write<K extends PreferenceKey>(key: K, value: PreferenceValue<K>): void {
  try {
    window.localStorage.setItem(PREFIX + key, value);
  } catch {
    // Storage unavailable or full: keep the in-memory value.
  }
}

export function usePreference<K extends PreferenceKey>(
  key: K,
): readonly [PreferenceValue<K>, (value: PreferenceValue<K>) => void] {
  const [value, setState] = useState<PreferenceValue<K>>(() => read(key));

  const setValue = useCallback(
    (next: PreferenceValue<K>): void => {
      if (!isAllowed(key, next)) return;
      setState(next);
      write(key, next);
    },
    [key],
  );

  return [value, setValue];
}
