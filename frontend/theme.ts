export type ThemePreference = 'system' | 'light' | 'dark';

const STORAGE_KEY = 'personal-agent:color-scheme';
let preference: ThemePreference;
const listeners = new Set<(pref: ThemePreference) => void>();

function readStored(): ThemePreference {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw === 'light' || raw === 'dark' ? raw : 'system';
  } catch {
    return 'system';
  }
}

export function resolveTheme(pref: ThemePreference): 'light' | 'dark' {
  if (pref === 'light' || pref === 'dark') return pref;
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function applyThemeMeta(pref: ThemePreference) {
  const schemeMeta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
  if (schemeMeta) schemeMeta.content = pref === 'system' ? 'light dark' : pref;
  const themeColorMeta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  const themeColor = themeColorMeta?.dataset[resolveTheme(pref)];
  if (themeColor && themeColorMeta) themeColorMeta.content = themeColor;
}

export function getThemePreference(): ThemePreference {
  return preference ??= readStored();
}

export function setThemePreference(pref: ThemePreference) {
  try {
    if (pref === 'system') localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, pref);
  } catch {
    // Storage may be blocked; still apply in-memory.
  }
  preference = pref;
  applyThemeMeta(pref);
  for (const listener of listeners) listener(pref);
}

let initialized = false;
function ensureSync() {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;
  applyThemeMeta(getThemePreference());
  window.addEventListener('storage', (event) => {
    if (event.key !== STORAGE_KEY && event.key !== null) return;
    const next = preference = readStored();
    applyThemeMeta(next);
    for (const listener of listeners) listener(next);
  });
  window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener('change', () => {
    const current = getThemePreference();
    if (current === 'system') applyThemeMeta(current);
  });
}

export function subscribeTheme(listener: (pref: ThemePreference) => void): () => void {
  ensureSync();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function initTheme() {
  ensureSync();
}
