// Records main-thread freezes, which nothing on the main thread can record.
//
// A page whose main thread is stuck (a long synchronous computation, or a
// renderer starved of memory) stops updating and stops answering hovers, yet
// runs no handler that could say so. A dedicated Worker keeps running through
// that: the page sends it a beat every second, with what the quote engine is
// working on at that moment, and when the beats stop while the page is visible
// the worker writes the last beat to IndexedDB (a worker can't reach
// localStorage). If the page recovers, the record gets the freeze's length.
// The next load moves every record into Settings → Diagnostics.

import { logCrash } from './crashlog';
import { engineActivity } from './engine/engine';

const DB = 'xmonitor-diag';
const STORE = 'freezes';
const BEAT_MS = 1_000;
/** No beat for this long from a visible page counts as a freeze. */
const FREEZE_MS = 15_000;

export interface Beat {
  at: number;
  visible: boolean;
  heapMB: number | null;
  activity: string;
}
interface FreezeRecord {
  id: number;
  lastBeat: Beat;
  /** Set when beats came back: how long the page was stuck. */
  endedAt?: number;
}

// Runs in the worker. Kept self-contained: it is stringified into a blob.
function workerMain() {
  const DB = 'xmonitor-diag';
  const STORE = 'freezes';
  let last: Beat | null = null;
  let open: { id: number } | null = null;
  const db = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const put = (rec: FreezeRecord) =>
    db.then((d) => d.transaction(STORE, 'readwrite').objectStore(STORE).put(rec)).catch(() => {});
  self.onmessage = (e: MessageEvent<Beat & { freezeMs: number }>) => {
    const beat = e.data;
    if (open && last) void put({ id: open.id, lastBeat: last, endedAt: beat.at });
    open = null;
    last = beat;
  };
  let lastTick = Date.now();
  setInterval(() => {
    const now = Date.now();
    // The worker's own timer ran late: the whole browser was suspended (the
    // computer slept), not just the page. Start counting again from now.
    const suspended = now - lastTick > 5_000;
    lastTick = now;
    if (suspended) {
      if (last) last = { ...last, at: now };
      return;
    }
    if (!last || open || !last.visible) return;
    // Measured on the worker's clock, which keeps running while the page is stuck.
    if (now - last.at > (last as Beat & { freezeMs: number }).freezeMs) {
      open = { id: last.at };
      void put({ id: last.at, lastBeat: last });
    }
  }, 1_000);
}

const heapMB = (): number | null => {
  const m = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
  return m ? Math.round(m.usedJSHeapSize / 1048576) : null;
};

/** Move freezes recorded by earlier page loads into the crash log. */
function collect(): void {
  const req = indexedDB.open(DB, 1);
  req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
  req.onsuccess = () => {
    const store = req.result.transaction(STORE, 'readwrite').objectStore(STORE);
    const all = store.getAll();
    all.onsuccess = () => {
      for (const r of all.result as FreezeRecord[]) {
        const b = r.lastBeat;
        const how = r.endedAt
          ? `Page froze for ${Math.round((r.endedAt - b.at) / 1000)}s`
          : 'Page froze and never recovered (reloaded or closed while stuck)';
        logCrash({
          scope: 'freeze',
          message:
            `${how}, starting ${new Date(b.at).toLocaleTimeString('en-GB')}. ` +
            `JS heap ${b.heapMB ?? '?'} MB. Engine was busy with: ${b.activity || 'nothing'}`,
        });
      }
      store.clear();
    };
  };
}

let installed = false;
export function installFreezeWatch(): void {
  if (installed || typeof Worker === 'undefined' || typeof indexedDB === 'undefined') return;
  installed = true;
  try {
    collect();
    const src = `(${workerMain.toString()})();`;
    const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
    const worker = new Worker(url);
    URL.revokeObjectURL(url);
    // A plain main-thread timer on purpose: it is exactly what stops when the
    // main thread is stuck. Hidden tabs throttle it, so beats say whether the
    // page was visible and the worker ignores gaps that start while hidden.
    const beat = () =>
      worker.postMessage({
        at: Date.now(),
        visible: !document.hidden,
        heapMB: heapMB(),
        activity: engineActivity(),
        freezeMs: FREEZE_MS,
      });
    beat();
    setInterval(beat, BEAT_MS);
    document.addEventListener('visibilitychange', beat);
  } catch {
    /* diagnostics must never break the page */
  }
}
