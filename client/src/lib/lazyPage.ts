import { lazy, type ComponentType } from 'react';

const RELOAD_KEY = 'app.chunkReloadAt';

/**
 * A page loaded only when it is first opened (its own file, so the app's first
 * download stays small). After a new version is deployed an open tab still asks
 * for the old file names, which are gone: then the page reloads once to fetch
 * the new version (at most once a minute, so a real outage can't loop).
 */
export function lazyPage<T extends ComponentType<any>>(load: () => Promise<{ default: T }>) {
  return lazy(async () => {
    try {
      return await load();
    } catch (err) {
      let last = 0;
      try { last = Number(sessionStorage.getItem(RELOAD_KEY)) || 0; } catch { /* storage off */ }
      if (Date.now() - last > 60_000) {
        try { sessionStorage.setItem(RELOAD_KEY, String(Date.now())); } catch { /* storage off */ }
        window.location.reload();
        return new Promise<{ default: T }>(() => { /* the page is reloading */ });
      }
      throw err;
    }
  });
}
