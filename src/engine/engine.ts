import { NET, NETWORKS, type NetworkId } from '../config/networks';
import { allPairs, pairById, type PairConfig } from '../config/pairs';
import { isXStock, tokenOn, type TokenDeployment } from '../config/tokens';
import { nowTime } from './format';
import { quote } from './providers';
import { refreshRates, usdcUsdtRate, vaultRate, xstockUiScale, xstockWrapRate } from './rates';
import { setBackgroundTimeout, withTimeout } from './timers';
import { defaultAlert, useApp } from '../state/store';
import type { NetQuote } from './types';

const CONCURRENCY = 4;
/** X Layer markets whose USDC leg is quoted as USD₮0 (see resolveToken). */
const XLAYER_USDT0_MARKETS = new Set(['USDG', 'USDe']);
/**
 * Longest one network row may take, both legs and any re-ask included. A row
 * holds one of the CONCURRENCY slots while it runs, so a quote that never
 * settles (Hydration's websocket can wait forever) would otherwise stall
 * every pair behind it and, with it, the whole scan loop.
 */
const NET_TIMEOUT_MS = 60_000;
const RATES_TIMEOUT_MS = 30_000;

// ——— token resolution (with per-chain substitutions) ———
// A resolved token carries its on-chain deployment plus converters between the
// pair's nominal token and the token actually quoted, so prices stay expressed
// in the nominal token's terms.
interface ResolvedToken {
  dep: TokenDeployment;
  /** nominal amount -> amount to send to the quote (actual token units). */
  toActual: (nominal: number) => number;
  /** actual amount received -> amount in nominal-token terms. */
  toNominal: (actual: number) => number;
}

/**
 * Ethereum apxUSD/USDC quote, both sides, in USDC per apxUSD: `sell` is what
 * selling apxUSD realises, `buy` is what buying it back costs. Cached as a pair
 * from the same row so the two always belong to one quote, and so a cycle in
 * which Ethereum is mid-refresh doesn't drop the rows that depend on it.
 *
 * The cache expires: when Ethereum keeps failing (as it does when apxUSD
 * liquidity thins out) the last good quote would otherwise be reused for
 * hours. Zero means "cannot price yet", which callers turn into ERR.
 */
const APX_RATE_MAX_AGE_MS = 10 * 60_000; // a couple of missed scan cycles
/**
 * Pairs whose quotes are read while pricing another. A process that scans
 * only some pairs (the bot server watches just the ones with alerts) must
 * scan these too, or the dependent rows error.
 */
export const PAIR_DEPENDS: Record<string, string[]> = { 'apyUSD-apxUSD': ['apxUSD-USDC'] };
const _apxUsdc = { buy: 0, sell: 0, at: 0 };
function apxUsdcRates(): { buy: number; sell: number } {
  const row = useApp.getState().snapshots['apxUSD-USDC']?.rows.ethereum;
  const ok = (v: number | null | undefined): v is number => v != null && isFinite(v) && v > 0;
  if (row?.status === 'live' && ok(row.buy) && ok(row.sell)) {
    _apxUsdc.buy = row.buy;
    _apxUsdc.sell = row.sell;
    _apxUsdc.at = row.at;
  }
  return Date.now() - _apxUsdc.at <= APX_RATE_MAX_AGE_MS ? _apxUsdc : { buy: 0, sell: 0 };
}

function resolveToken(symbol: string, netId: NetworkId, pair: PairConfig): ResolvedToken | null {
  // Hydration lists no apxUSD, so the apyUSD/apxUSD pair trades its USDC market
  // and converts at the rate each direction would really pay on Ethereum:
  //  - funding a buy means SELLING apxUSD for USDC -> Ethereum sell rate;
  //  - proceeds of a sell come back as USDC and must BUY apxUSD -> Ethereum buy
  //    rate. One rate for both would overstate Hydration's sell price by the
  //    whole apxUSD/USDC spread (~0.65% when measured), surfacing opportunities
  //    that vanish once the buy-back is paid for.
  // Without the rates the size would be off by ~1.4%, so the row errors rather
  // than guessing 1:1. Both pairs default to the same notional, so the
  // conversion is priced at the trade's own size.
  if (netId === 'hydration' && symbol === 'apxUSD') {
    const dep = tokenOn('USDC', 'hydration');
    const { buy, sell } = apxUsdcRates();
    if (!dep || buy <= 0 || sell <= 0) return null;
    return {
      dep,
      toActual: (n) => n * sell, // apxUSD sold -> USDC to spend on Hydration
      toNominal: (a) => a / buy, // USDC received -> apxUSD bought back
    };
  }
  // A custom pair carries its own deployments, so take them literally — no
  // registry lookup and none of the substitutions below. The only conversion
  // is the opt-in USDT -> USDC one, for venues that only list against USDT.
  const own = pair.custom?.[netId];
  if (own) {
    const dep = symbol === pair.t0 ? own.t0 : own.t1;
    if (!dep) return null;
    if (dep.cexQuote && own.usdcAdjust) {
      const rate = usdcUsdtRate(); // USDT per USDC
      return { dep, toActual: (n) => n * rate, toNominal: (a) => a / rate };
    }
    // Same shape as the built-in X Layer xStock wrapper: the vault is what
    // trades, so quote it and convert amounts by its redemption rate.
    if (dep.wrappedVault) {
      const rate = vaultRate(netId, dep.address); // underlying per wrapped
      return { dep, toActual: (n) => n / rate, toNominal: (a) => a * rate };
    }
    return { dep, toActual: (n) => n, toNominal: (a) => a };
  }
  // Plasma has no canonical USDC — quote against USDT0 and convert amounts by
  // the live Binance USDC/USDT rate so prices remain in USDC terms.
  if (netId === 'plasma' && symbol === 'USDC') {
    const dep = tokenOn('USDT', 'plasma');
    if (dep) {
      const rate = usdcUsdtRate(); // USDT per USDC
      return { dep, toActual: (n) => n * rate, toNominal: (a) => a / rate };
    }
  }
  // Ink is the same story: its USDC is effectively unquotable on-chain (the
  // USDC/USDG pool holds cents) while the deep market is against USD₮0, so
  // quote that and convert back by the live Binance rate to keep USDC terms.
  if (netId === 'ink' && symbol === 'USDC') {
    const dep = tokenOn('USDT', 'ink');
    if (dep) {
      const rate = usdcUsdtRate(); // USDT per USDC
      return { dep, toActual: (n) => n * rate, toNominal: (a) => a / rate };
    }
  }
  // Binance lists RLUSD against USDT only. Scoped to the RLUSD market because
  // Binance's USDC mapping is real USDC — USD1/USDC trades USD1USDC there, and
  // a venue-wide swap would move it to the wrong book.
  if (netId === 'binanceCex' && symbol === 'USDC' && pair.t0 === 'RLUSD') {
    const dep = tokenOn('USDT', 'binanceCex');
    if (dep) {
      const rate = usdcUsdtRate(); // USDT per USDC
      return { dep, toActual: (n) => n * rate, toNominal: (a) => a / rate };
    }
  }
  // Bybit lists USDe against USDT only, so quote that book and convert the
  // amounts by the live Binance USDC/USDT rate to keep prices in USDC terms —
  // the same substitution the USDT-only chains above make.
  if (netId === 'bybitCex' && symbol === 'USDC') {
    const dep = tokenOn('USDT', 'bybitCex');
    if (dep) {
      const rate = usdcUsdtRate(); // USDT per USDC
      return { dep, toActual: (n) => n * rate, toNominal: (a) => a / rate };
    }
  }
  // X Layer routes USDG and USDe through USD₮0, where their markets are: the
  // USDG/USD₮0 pool is ~5x the USDG/USDC one (3.7M + 1.6M vs 312k + 691k),
  // and USDe has no USDC pool at all, only a Uniswap v4 one against USD₮0.
  // Quote that and convert by the live Binance rate to keep prices in USDC
  // terms. Scoped to these markets on purpose — GOOGLx and QQQx genuinely
  // trade against USDC on X Layer, and substituting their quote leg would
  // move them to the wrong market.
  if (netId === 'xlayer' && symbol === 'USDC' && XLAYER_USDT0_MARKETS.has(pair.t0)) {
    const dep = tokenOn('USDT', 'xlayer');
    if (dep) {
      const rate = usdcUsdtRate(); // USDT per USDC
      return { dep, toActual: (n) => n * rate, toNominal: (a) => a / rate };
    }
  }
  // xStocks trade through a proxy on two of their three venues:
  //  - X Layer: the Uniswap liquidity sits in the wrapped ERC-4626 vault, so
  //    quote w<SYM> and convert by the vault's live convertToAssets() rate.
  //  - Solana: the mint is Token-2022 with the scaled-UI-amount extension and
  //    Jupiter quotes in RAW units, so convert to the displayed balance.
  // Both factors are the same underlying accrual; OKX needs no conversion.
  if (isXStock(symbol)) {
    if (netId === 'xlayer') {
      const dep = tokenOn(`w${symbol}`, 'xlayer');
      if (dep) {
        const rate = xstockWrapRate(symbol); // base per wrapped
        return { dep, toActual: (n) => n / rate, toNominal: (a) => a * rate };
      }
    }
    if (netId === 'solana') {
      const dep = tokenOn(symbol, 'solana');
      if (dep) {
        const scale = xstockUiScale(symbol); // displayed per raw unit
        return { dep, toActual: (n) => n / scale, toNominal: (a) => a * scale };
      }
    }
  }
  const dep = tokenOn(symbol, netId);
  return dep ? { dep, toActual: (n) => n, toNominal: (a) => a } : null;
}

// ——— tiny promise pool ———
function pLimit(max: number) {
  let active = 0;
  const queue: (() => void)[] = [];
  const next = () => {
    active--;
    queue.shift()?.();
  };
  return <T>(fn: () => Promise<T>): Promise<T> =>
    new Promise((resolve, reject) => {
      const run = () => {
        active++;
        fn().then(resolve, reject).finally(next);
      };
      active < max ? run() : queue.push(run);
    });
}

const limit = pLimit(CONCURRENCY);

// ——— per-network quote fetch ———
/** How far SELL may sit above BUY before the row counts as crossed.
 *
 *  A real market can cross a little: the buy and the sell take different
 *  pools, and a gap between pools that pays less than the gas to trade it
 *  stays open. RLUSD/USDC on Ethereum at $100k bought at 1.000156 and sold at
 *  1.000164 (0.08 bp, $0.80), both legs filling exactly as quoted when
 *  simulated on-chain, against ~$19 of gas per leg; USDC/USDT and frxUSD/USDC
 *  cross by 0.3-0.45 bp the same way. So a cross is allowed up to the round
 *  trip's gas as reported by the router (cheap-gas chains get almost none),
 *  capped at CROSSED_MAX. Size alone can't tell these from the 0.45 bp fake
 *  reUSD/USDC once showed (BUY 1.11596 under SELL 1.11601): that one came from
 *  prop AMMs, which providers.ts now leaves out of every Kyber quote. Without
 *  a gas figure only float noise is allowed (fee-free legs like a vault's
 *  stake/unstake give buy == sell exactly). */
const CROSSED_MAX = 1e-4; // 1 bp
const CROSSED_FLOAT = 1e-9;

async function fetchNetQuote(pair: PairConfig, netId: NetworkId, notional: number): Promise<NetQuote> {
  const net = NET(netId);
  const t0 = resolveToken(pair.t0, netId, pair);
  const t1 = resolveToken(pair.t1, netId, pair);
  if (!t0 || !t1) {
    return {
      netId, buy: null, sell: null, router: '—', status: 'error', at: Date.now(),
      err: `no ${t0 ? pair.t1 : pair.t0} quote leg on ${netId}`,
    };
  }
  // One buy-then-sell round trip at the real notional, so BUY/SELL reflect the
  // rate you'd actually get at that size (including price impact) — a small
  // probe would show a marginal rate that differs from a real trade on shallow
  // pools. Genuinely thin/broken pools blow the round-trip apart and get caught
  // by the gate below.
  const roundTrip = async (onchainOnly: boolean) => {
    // BUY t0 with t1: buyPrice = t1 per t0.
    const buyRes = await quote({
      net, tokenIn: t1.dep, tokenOut: t0.dep, amountInHuman: t1.toActual(notional), onchainOnly,
    });
    // outHuman is in the ACTUAL traded token; convert to the nominal token the
    // pair is denominated in (identity unless t0 was substituted, e.g. wSPYx).
    const t0Out = buyRes.outHuman;
    const t0OutNominal = t0.toNominal(t0Out);
    const buyPrice = notional / t0OutNominal;
    // SELL exactly what the buy produced: convert t1 received back to nominal.
    const sellRes = await quote({
      net, tokenIn: t0.dep, tokenOut: t1.dep, amountInHuman: t0Out, onchainOnly,
    });
    const sellPrice = t1.toNominal(sellRes.outHuman) / t0OutNominal;
    // Gas of both legs as a fraction of the trade, when the router gives both.
    const gas = (buyRes.gasUsd ?? NaN) + (sellRes.gasUsd ?? NaN);
    const gasFrac = buyRes.inUsd ? gas / buyRes.inUsd : NaN;
    return { buyPrice, sellPrice, gasFrac, router: buyRes.router };
  };
  type RoundTrip = Awaited<ReturnType<typeof roundTrip>>;
  // Selling for more than the buy cost, after gas, is a round trip that pays,
  // which no real venue offers: the router priced a leg off an indicative or
  // stale source.
  const crossed = (r: RoundTrip) => {
    const tol = isFinite(r.gasFrac) ? Math.min(Math.max(r.gasFrac, CROSSED_FLOAT), CROSSED_MAX) : CROSSED_FLOAT;
    return r.sellPrice > r.buyPrice * (1 + tol);
  };
  const crossBp = (r: RoundTrip) => ((r.sellPrice / r.buyPrice - 1) * 1e4).toFixed(2);

  try {
    let rt = await roundTrip(false);
    // A crossed quote is re-asked against on-chain pools only. If it still
    // crosses, the prices are shown marked CROSSED and kept out of best prices,
    // spreads and alerts, so it never reads as an opportunity.
    if (crossed(rt)) rt = await roundTrip(true);
    const { buyPrice, sellPrice } = rt;

    // Sanity gate: a healthy market round-trips near par (buy ≈ sell). A large
    // gap means the route hit a broken / near-empty pool or a wrong token —
    // surface ERR instead of a nonsense number.
    if (![buyPrice, sellPrice].every((p) => isFinite(p) && p > 0)) {
      throw new Error('non-finite quote');
    }
    if (Math.abs(sellPrice - buyPrice) / buyPrice > 0.15) {
      throw new Error('unreliable quote — thin/broken liquidity');
    }
    if (crossed(rt)) {
      return {
        netId, buy: buyPrice, sell: sellPrice, router: rt.router, status: 'crossed', at: Date.now(),
        err: `Crossed: sell is ${crossBp(rt)} bp above buy, more than the round trip's gas. ` +
          'One leg is likely mispriced, so this row is left out of best prices and alerts.',
      };
    }
    return {
      netId, buy: buyPrice, sell: sellPrice, router: rt.router, status: 'live', at: Date.now(),
    };
  } catch (e) {
    return {
      netId, buy: null, sell: null, router: '—', status: 'error', at: Date.now(),
      err: e instanceof Error ? e.message : String(e),
    };
  }
}

function notionalFor(pairId: string): number {
  const s = useApp.getState();
  return s.amounts[pairId] ?? pairById(pairId).defaultNotional;
}

/**
 * `gen` is the scan this pair belongs to. When a newer scan has replaced it,
 * rows still waiting for a concurrency slot are skipped (keeping their last
 * prices) instead of fetched: the newer scan quotes them again anyway, and
 * running both would queue a second copy of every row behind the first.
 */
/** Rows being quoted right now, as "pair@network", for freeze reports. */
const inFlight = new Set<string>();
export const engineActivity = (): string => [...inFlight].join(', ');

async function scanPair(pair: PairConfig, gen?: number): Promise<boolean> {
  const s = useApp.getState();
  if (s.disabledPairs[pair.id]) return false;
  const nets = pair.networks.filter((n) => !s.disabledNets[`${pair.id}:${n}`]);
  const notional = notionalFor(pair.id);
  // Seed rows that have never produced data as "loading"; keep last prices
  // visible during refresh otherwise (terminal-crisp, no flicker).
  for (const n of nets) {
    const existing = s.snapshots[pair.id]?.rows[n];
    if (!existing || existing.status === 'loading') {
      s.updateRow(pair.id, { netId: n, buy: null, sell: null, router: '—', status: 'loading', at: 0 });
    }
  }
  // Fetch each network independently: mark it "refreshing" when its turn in the
  // concurrency pool comes up, then write its result the moment it lands — so
  // rows update live one-by-one instead of all-at-once at the end.
  const rows = await Promise.all(
    nets.map((n) =>
      limit(async (): Promise<NetQuote | null> => {
        if (gen != null && gen !== scanGen) return null;
        useApp.getState().setRefreshing(pair.id, n, true);
        const key = `${pair.id}@${n}`;
        inFlight.add(key);
        const row = await withTimeout(fetchNetQuote(pair, n, notional), NET_TIMEOUT_MS, 'quote')
          .catch(
            (e): NetQuote => ({
              netId: n, buy: null, sell: null, router: '—', status: 'error', at: Date.now(),
              err: e instanceof Error ? e.message : String(e),
            }),
          )
          .finally(() => inFlight.delete(key));
        useApp.getState().updateRow(pair.id, row);
        if (gen === scanGen) lastProgressAt = Date.now();
        return row;
      }),
    ),
  );
  useApp.getState().finishPair(pair.id);
  return rows.some((r) => r?.status === 'live');
}

// ——— end-of-cycle hook ———
// Alerts are evaluated by the bot server (server/alerts.ts), which runs this
// same engine; the browser only displays quotes. Listeners run after every
// full cycle, once all pairs have settled.
const cycleListeners = new Set<() => void>();
export function onScanCycle(fn: () => void): () => void {
  cycleListeners.add(fn);
  return () => cycleListeners.delete(fn);
}

// ——— engine trouble reports ———
// The browser records these in Settings → Diagnostics, the server logs them,
// so a scan that stops producing quotes leaves a reason behind.
const troubleListeners = new Set<(message: string) => void>();
export function onEngineTrouble(fn: (message: string) => void): () => void {
  troubleListeners.add(fn);
  return () => troubleListeners.delete(fn);
}
function reportTrouble(message: string): void {
  for (const fn of troubleListeners) {
    try {
      fn(message);
    } catch {
      /* reporting must not break the scan loop */
    }
  }
}

/**
 * Rows of the scanned pairs that are live, out of all of them, and the most
 * common errors among the rest, e.g. "80× kyber: HTTP 429".
 */
function scanHealth(pairs: PairConfig[]): { live: number; total: number; errors: string } {
  const s = useApp.getState();
  const counts = new Map<string, number>();
  let live = 0;
  let total = 0;
  for (const pair of pairs) {
    for (const n of pair.networks) {
      if (s.disabledNets[`${pair.id}:${n}`]) continue;
      const row = s.snapshots[pair.id]?.rows[n];
      total++;
      if (row?.status === 'live') live++;
      if (row?.status !== 'error') continue;
      const why = (row.err ?? 'unknown error').slice(0, 80);
      counts.set(why, (counts.get(why) ?? 0) + 1);
    }
  }
  const errors = [...counts]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([why, n]) => `${n}× ${why}`)
    .join('; ');
  return { live, total, errors };
}
/** Below this share of live rows a scan counts as failed and is reported. */
const DEAD_SCAN_LIVE_SHARE = 0.1;

// ——— scan loop ———
let scanning = false;
let scanStartedAt = 0;
/** When the running scan last settled a row (or started). */
let lastProgressAt = 0;
/** Bumped by every scan, so a stuck scan that settles late can't clear a newer one's `scanning`. */
let scanGen = 0;
/** Whether the last finished scan counted as failed, so each outage is reported once. */
let lastScanDead = false;
// A full scan of every pair takes minutes (100+ rows through 4 slots and the
// providers' rate limits), so a scan is judged by progress, not by how long it
// has run: every row settles within NET_TIMEOUT_MS of starting, so while the
// scan is healthy some row settles at least that often. One that has settled
// nothing for this long has fetches or timers that froze with the tab, and a
// new scan is let through. Judging by total time instead replaced healthy scans
// that ran long, and each replacement queued a full second copy of every row
// behind the first, so scans fell further behind until none ever finished.
const STALL_MS = RATES_TIMEOUT_MS + NET_TIMEOUT_MS + 30_000;
const stalled = (): boolean => scanning && Date.now() - lastProgressAt > STALL_MS;
/** Last tick of the 1s watchdog: a long gap means the page itself was frozen or the computer slept. */
let lastTickAt = 0;
let cancelLoop: (() => void) | undefined;
let staleTimer: ReturnType<typeof setInterval> | undefined;
let started = false;

export async function scanAll(): Promise<void> {
  if (scanning) {
    if (!stalled()) return;
    // A scan cut off by sleep or a frozen tab is expected; only a scan that
    // stopped while the page kept running says something is wrong.
    const pageRan = Date.now() - lastTickAt < 10_000;
    if (pageRan) reportTrouble(
      `Quote scan settled nothing for ${Math.round((Date.now() - lastProgressAt) / 1000)}s ` +
        `(started ${Math.round((Date.now() - scanStartedAt) / 1000)}s ago), restarted it`,
    );
  }
  scanning = true;
  scanStartedAt = Date.now();
  lastProgressAt = Date.now();
  const gen = ++scanGen;
  const app = useApp.getState();
  app.set({ engineSync: 'syncing' });
  try {
    // A rate-fetch failure must not abort the scan — Plasma scaling falls back
    // to the last cached USDC/USDT rate.
    try {
      await withTimeout(refreshRates(), RATES_TIMEOUT_MS, 'rates');
    } catch {
      /* keep last cached rate */
    }
    lastProgressAt = Date.now();
    const activePairs = allPairs().filter((p) => !useApp.getState().disabledPairs[p.id]);
    // Never let one rejected pair reject the whole cycle (which would break the
    // reschedule chain and freeze the engine — see scheduleNext).
    const liveFlags = await Promise.all(activePairs.map((p) => scanPair(p, gen).catch(() => false)));
    // A newer scan replaced this one mid-way: its rows were skipped, so its
    // result says nothing. The newer scan reports the state.
    if (gen !== scanGen) return;
    const anyLive = liveFlags.some(Boolean);
    const health = scanHealth(activePairs);
    const dead = health.total > 0 && health.live < health.total * DEAD_SCAN_LIVE_SHARE;
    if (dead && !lastScanDead) {
      const secs = Math.round((Date.now() - scanStartedAt) / 1000);
      reportTrouble(
        `Only ${health.live} of ${health.total} quotes live (scan took ${secs}s): ${health.errors || 'no errors recorded'}`,
      );
    }
    lastScanDead = dead;
    useApp.getState().set({
      engineSync: anyLive || activePairs.length === 0 ? 'synced' : 'error',
      lastSync: nowTime(),
      lastSyncAt: Date.now(),
    });
    for (const fn of cycleListeners) {
      try {
        fn();
      } catch {
        /* a listener must not break the scan loop */
      }
    }
  } catch {
    useApp.getState().set({ engineSync: 'error' });
  } finally {
    if (gen === scanGen) scanning = false;
  }
}

/** Manual refresh (banners' Refresh now / Retry, Settings SYNCING). */
export function refreshNow(): void {
  useApp.getState().set({ simulatedSync: null });
  void scanAll().then(scheduleNext, scheduleNext);
}

function scheduleNext(): void {
  cancelLoop?.();
  const secs = Math.max(5, useApp.getState().refresh || 15);
  // Worker-backed so the loop keeps its real cadence in a background tab.
  cancelLoop = setBackgroundTimeout(
    () => void scanAll().then(scheduleNext, scheduleNext),
    secs * 1000,
  );
}

// Background tabs throttle (or fully suspend) timers, so refresh slows or the
// last scan can stall mid-flight. Re-scan the moment the tab is shown again so
// data is fresh on return and the loop is re-armed if it had gone quiet.
function onVisible(): void {
  if (typeof document !== 'undefined' && !document.hidden) {
    void scanAll().then(scheduleNext, scheduleNext);
  }
}

export function startEngine(): void {
  if (started) return;
  started = true;
  void scanAll().then(scheduleNext, scheduleNext);
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);
  // Stale watchdog: engine data older than 2× the refresh interval (+5s grace).
  // It also restarts the loop if a scan never settles: the next scan is only
  // scheduled once the current one finishes, so one that hangs would leave
  // the app at SYNCING forever (the per-row timeouts should prevent that;
  // this is the backstop).
  staleTimer = setInterval(() => {
    if (stalled()) {
      void scanAll().then(scheduleNext, scheduleNext);
    }
    const s = useApp.getState();
    if (s.engineSync === 'synced' && s.lastSyncAt > 0) {
      const limitMs = (Math.max(5, s.refresh || 15) * 2 + 5) * 1000;
      if (Date.now() - s.lastSyncAt > limitMs) s.set({ engineSync: 'stale' });
    }
    // Last, so a scan restarted above still sees the gap before this tick.
    lastTickAt = Date.now();
  }, 1000);
}

export function stopEngine(): void {
  started = false;
  cancelLoop?.();
  clearInterval(staleTimer);
  if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
}

/**
 * Quote one pair right now, outside the shared cycle. `scanAll` captures its
 * pair list when a cycle starts, so a pair added mid-cycle would otherwise sit
 * at LOADING until the next sweep begins.
 */
export async function scanPairNow(pairId: string): Promise<void> {
  const pair = allPairs().find((p) => p.id === pairId);
  if (!pair) return;
  // Force a rate refresh: a pair added seconds ago has never had its wrapper
  // vault read, and an unresolved rate defaults to 1 — a silently wrong price.
  await refreshRates(true).catch(() => {});
  await scanPair(pair).catch(() => false);
}

/**
 * Quote one network of one pair again, at the pair's current notional, and
 * store the result. The alert checker uses it to confirm a price before
 * sending it: one aggregator answer can be an outlier the next one isn't.
 */
export async function requoteNet(pairId: string, netId: NetworkId): Promise<NetQuote | null> {
  const pair = allPairs().find((p) => p.id === pairId);
  if (!pair) return null;
  const row = await fetchNetQuote(pair, netId, notionalFor(pairId));
  useApp.getState().updateRow(pairId, row);
  return row;
}

/** Debug helper: how many networks have a configured token pair. */
export const configuredNets = (): number =>
  allPairs().reduce(
    (acc, p) =>
      acc +
      p.networks.filter(
        (n) => (p.custom?.[n] || (tokenOn(p.t0, n) && tokenOn(p.t1, n))) && NETWORKS[n].routes.length > 0,
      ).length,
    0,
  );

export { defaultAlert };
