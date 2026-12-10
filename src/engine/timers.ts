// Background-safe timers.
//
// A hidden tab has its setTimeout/setInterval clamped (~1s, then ~1/minute once
// Chrome's intensive throttling kicks in). The quotes engine sleeps *inside*
// every quote (provider rate-limit throttling + Oku's Create/Update/poll loop),
// so a full scan performs hundreds of short sleeps — at ~60s each it never
// finishes in the background, which is why quotes froze while the portfolio
// monitor (only a handful of sleeps per scan) kept working.
//
// Timers inside a dedicated Worker are not subject to that clamping, so we run
// the timing there and only resolve promises on the main thread. Falls back to
// plain setTimeout when Workers aren't available.

type Pending = { resolve: () => void };

const WORKER_SRC = `
self.onmessage = (e) => {
  const { id, ms } = e.data;
  setTimeout(() => self.postMessage(id), ms);
};
`;

let worker: Worker | null = null;
const pending = new Map<number, Pending>();
let nextId = 1;

function getWorker(): Worker | null {
  if (worker !== null) return worker;
  try {
    if (typeof Worker === 'undefined') return null;
    const url = URL.createObjectURL(new Blob([WORKER_SRC], { type: 'text/javascript' }));
    worker = new Worker(url);
    URL.revokeObjectURL(url);
    worker.onmessage = (e: MessageEvent<number>) => {
      const p = pending.get(e.data);
      if (p) {
        pending.delete(e.data);
        p.resolve();
      }
    };
    worker.onerror = () => {
      worker = null; // fall back to main-thread timers from here on
      for (const [id, p] of pending) {
        pending.delete(id);
        p.resolve();
      }
    };
    return worker;
  } catch {
    return null;
  }
}

/** Main-thread backstop: how much later than the worker it may fire. */
const BACKSTOP_GRACE_MS = 2_000;

/**
 * Sleep that keeps its real duration in a background tab. A main-thread timer
 * backs up the worker's: if the worker stops answering without an error
 * (frozen or dropped with the page), every sleep, and every scan waiting on
 * one, would otherwise hang for good. In a background tab the backstop is
 * throttled, so it only decides when the worker has gone quiet.
 */
export function sleep(ms: number): Promise<void> {
  const w = getWorker();
  if (!w) return new Promise((resolve) => setTimeout(resolve, ms));
  return new Promise((resolve) => {
    const id = nextId++;
    const backstop = setTimeout(() => {
      if (pending.delete(id)) resolve();
    }, ms + BACKSTOP_GRACE_MS);
    pending.set(id, {
      resolve: () => {
        clearTimeout(backstop);
        resolve();
      },
    });
    w.postMessage({ id, ms });
  });
}

/** setTimeout equivalent that keeps firing on time in a background tab. */
export function setBackgroundTimeout(fn: () => void, ms: number): () => void {
  let cancelled = false;
  void sleep(ms).then(() => {
    if (!cancelled) fn();
  });
  return () => {
    cancelled = true;
  };
}

/** setInterval equivalent that keeps firing on time in a background tab. */
export function setBackgroundInterval(fn: () => void, ms: number): () => void {
  let cancelled = false;
  const loop = async () => {
    while (!cancelled) {
      await sleep(ms);
      if (cancelled) return;
      fn();
    }
  };
  void loop();
  return () => {
    cancelled = true;
  };
}

/**
 * Settle within `ms` no matter what: rejects with `${label}: timed out` if
 * `p` hasn't settled by then. `p` itself keeps running; this only stops the
 * caller waiting on it. For work that can wait forever without a fetch to
 * time out — a websocket that never becomes ready, a subscription that died.
 */
export function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let done = false;
  return Promise.race([
    p.finally(() => {
      done = true;
    }),
    sleep(ms).then(() => {
      if (!done) throw new Error(`${label}: timed out after ${Math.round(ms / 1000)}s`);
      return p;
    }),
  ]);
}
