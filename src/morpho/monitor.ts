// The site's side of the Morpho watch. Runs app-wide while the site is open:
// follows new blocks every 15s, checks the Binance gap every 30s, and turns
// alerts into browser notifications
// (the bot server sends the same alerts to Telegram), and, while the
// Liquidations tab is in view, keeps each market's state, riskiest borrowers,
// recent liquidations and Binance gap fresh. State is a small external store
// for useSyncExternalStore, like the portfolio monitor.
import { useApp } from '../state/store';
import type { MorphoWatch } from '../engine/types';
import { setBackgroundInterval } from '../engine/timers';
import {
  blockNumber,
  fetchBorrowers,
  loadMarket,
  loadPositions,
  scanEvents,
  stampTimes,
  type Liquidation,
  type MarketInfo,
  type Position,
} from './chain';
import { binanceFor, newWatch, parseMarketInput, parseWatchKey } from './config';
import { MorphoWatcher, priceGap, type MorphoAlert, type PriceGap } from './watch';

const POLL_MS = 15_000;
const REFRESH_MS = 60_000;
const BORROWERS_TTL_MS = 10 * 60_000;
const KEEP_LIQUIDATIONS = 200;
const KEEP_ALERTS = 30;

export interface MarketView {
  info: MarketInfo | null;
  /** Borrowers with debt, riskiest first. */
  positions: Position[] | null;
  /** Newest first. */
  liquidations: Liquidation[];
  historyLoaded: boolean;
  gap: PriceGap | null;
  error: string | null;
  loading: boolean;
}

export interface MorphoMonitorState {
  markets: Record<string, MarketView>;
  alerts: (MorphoAlert & { at: number })[];
}

let state: MorphoMonitorState = { markets: {}, alerts: [] };
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
export const subscribeMorpho = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
export const getMorphoSnapshot = (): MorphoMonitorState => state;

const emptyView = (): MarketView => ({
  info: null, positions: null, liquidations: [], historyLoaded: false, gap: null, error: null, loading: false,
});
function patchMarket(key: string, patch: Partial<MarketView>) {
  state = { ...state, markets: { ...state.markets, [key]: { ...(state.markets[key] ?? emptyView()), ...patch } } };
  emit();
}

const borrowers = new Map<string, { users: Set<string>; at: number }>();
const watcher = new MorphoWatcher({
  onBorrowers: (key, users) => {
    const b = borrowers.get(key);
    if (b) users.forEach((u) => b.users.add(u));
  },
});

const active = (watches: Record<string, MorphoWatch>) =>
  Object.fromEntries(Object.entries(watches).filter(([, w]) => !w.paused && (w.liq.enabled || w.gap.enabled)));

function notifyBrowser(a: MorphoAlert) {
  try {
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      new Notification(a.title, { body: a.text.split('\n').slice(1).join('\n'), tag: `${a.key}:${a.kind}:${Date.now()}` });
    }
  } catch {
    /* best-effort */
  }
}

let polling = false;
async function poll() {
  if (polling) return;
  polling = true;
  try {
    const { alerts, liquidations, gaps } = await watcher.poll(active(useApp.getState().morphoWatches));
    for (const [key, gap] of gaps) patchMarket(key, { gap });
    if (liquidations.length) {
      const byKey = new Map<string, Liquidation[]>();
      for (const l of liquidations) byKey.set(l.key, [...(byKey.get(l.key) ?? []), l]);
      for (const [key, list] of byKey) {
        const chain = parseWatchKey(key)?.chain;
        if (chain) await stampTimes(chain, list).catch(() => {});
        const cur = state.markets[key] ?? emptyView();
        patchMarket(key, { liquidations: [...list.reverse(), ...cur.liquidations].slice(0, KEEP_LIQUIDATIONS) });
      }
    }
    if (alerts.length) {
      alerts.forEach(notifyBrowser);
      state = { ...state, alerts: [...alerts.map((a) => ({ ...a, at: Date.now() })), ...state.alerts].slice(0, KEEP_ALERTS) };
      emit();
    }
  } finally {
    polling = false;
  }
}

/** Reload one market for the tab: state, positions, Binance gap, and history once. */
export async function refreshMarket(key: string): Promise<void> {
  const parsed = parseWatchKey(key);
  if (!parsed) return;
  const { chain, marketId } = parsed;
  if (state.markets[key]?.loading) return;
  patchMarket(key, { loading: true });
  try {
    const info = await loadMarket(chain, marketId, key);
    patchMarket(key, { info, error: null });

    let b = borrowers.get(key);
    if (!b || Date.now() - b.at > BORROWERS_TTL_MS) {
      const users = await fetchBorrowers(chain.chainId, marketId).catch(() => [] as string[]);
      b = { users: new Set([...(b?.users ?? []), ...users]), at: Date.now() };
      borrowers.set(key, b);
    }
    const positions = (await loadPositions(info, [...b.users])).sort((x, y) => x.health - y.health);
    patchMarket(key, { positions });

    if (!state.markets[key]?.historyLoaded) {
      const head = await blockNumber(chain);
      const { liquidations } = await scanEvents(chain, new Map([[marketId, info]]), head - chain.historyBlocks, head);
      await stampTimes(chain, liquidations).catch(() => {});
      const seen = new Set((state.markets[key]?.liquidations ?? []).map((l) => `${l.tx}:${l.logIndex}`));
      const merged = [...(state.markets[key]?.liquidations ?? []), ...liquidations.filter((l) => !seen.has(`${l.tx}:${l.logIndex}`)).reverse()];
      merged.sort((x, y) => y.block - x.block || y.logIndex - x.logIndex);
      patchMarket(key, { liquidations: merged.slice(0, KEEP_LIQUIDATIONS), historyLoaded: true });
    }

    const binance = useApp.getState().morphoWatches[key]?.gap.binance;
    if (binance) patchMarket(key, { gap: await priceGap(info, binance).catch(() => state.markets[key]?.gap ?? null) });
  } catch (e) {
    patchMarket(key, { error: e instanceof Error ? e.message : String(e) });
  } finally {
    patchMarket(key, { loading: false });
  }
}

export function refreshAll(): void {
  for (const key of Object.keys(useApp.getState().morphoWatches)) void refreshMarket(key);
}

/** Add a market from a pasted link; returns an error message, or null once added. */
export async function addMarket(input: string): Promise<string | null> {
  const parsed = parseMarketInput(input);
  if ('error' in parsed) return parsed.error;
  const { key } = parsed;
  if (useApp.getState().morphoWatches[key]) return 'Already watching this market';
  const p = parseWatchKey(key)!;
  try {
    const info = await loadMarket(p.chain, p.marketId, key);
    const label = `${info.collateral.symbol}/${info.loan.symbol}`;
    useApp.getState().setMorphoWatch(key, newWatch(label, binanceFor(info.collateral.symbol, info.loan.symbol)));
    patchMarket(key, { info });
    void refreshMarket(key);
    return null;
  } catch (e) {
    return `Couldn't read that market: ${e instanceof Error ? e.message : String(e)}`;
  }
}

export function removeMarket(key: string) {
  useApp.getState().setMorphoWatch(key, null);
  const { [key]: _gone, ...rest } = state.markets;
  state = { ...state, markets: rest };
  emit();
}

let started = false;
/** Called once at app start. */
export function initMorphoMonitor() {
  if (started) return;
  started = true;
  // Worker-backed so alerts keep coming while the tab is in the background.
  setBackgroundInterval(() => void poll(), POLL_MS);
  setBackgroundInterval(() => {
    const s = useApp.getState();
    if (s.view === 'liquidations' && !document.hidden) refreshAll();
  }, REFRESH_MS);
  void poll();
}
