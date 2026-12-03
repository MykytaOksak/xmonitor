// Moves an open tab onto a new deploy. The quote engine runs in this tab, so a
// tab left open across a deploy keeps quoting with the old code: that is how
// reUSD/USDC kept showing a crossed Ethereum row as LIVE after the prop-AMM
// fix shipped. The build id baked in at build time is checked against
// /version.json every few minutes and whenever the tab comes back into view.
// A hidden tab reloads at once; a visible one shows a banner and reloads when
// it's hidden or the button is pressed, so nobody loses what they're typing.
// Everything worth keeping (pairs, settings, wallets) is in localStorage.
import { setBackgroundInterval } from './engine/timers';

const CHECK_MS = 5 * 60_000;

let stale = false;
const listeners = new Set<() => void>();

export const subscribeUpdate = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
export const isStale = (): boolean => stale;

export const reloadNow = () => location.reload();

async function check() {
  if (stale) return;
  try {
    const r = await fetch('/version.json', { cache: 'no-store' });
    if (!r.ok) {
      await r.body?.cancel();
      return;
    }
    const j = await r.json();
    if (typeof j?.build === 'string' && j.build !== __BUILD_ID__) {
      stale = true;
      if (document.hidden) reloadNow();
      else listeners.forEach((l) => l());
    }
  } catch {
    /* offline or mid-deploy: try again next time */
  }
}

let installed = false;
export function installUpdateCheck() {
  // The dev server serves no version.json and reloads on its own.
  if (installed || !import.meta.env.PROD) return;
  installed = true;
  // Worker-backed: a hidden tab is exactly the one that should still notice.
  setBackgroundInterval(() => void check(), CHECK_MS);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void check();
    else if (stale) reloadNow();
  });
}
