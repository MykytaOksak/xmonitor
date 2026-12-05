// Turns new Morpho liquidations into alerts, one per market for liquidations
// over the watch's size, and watches the collateral's on-chain price against
// Binance: alerts when the gap passes the watch's %, again every few minutes
// while it stays there, and at once after a big liquidation. The bot server
// sends these to Telegram; the open site shows them as browser notifications.
// Both run this same code.
import { NETWORKS } from '../config/networks';
import { quote } from '../engine/providers';
import type { MorphoWatch } from '../engine/types';
import { blockNumber, loadMarket, scanEvents, type Liquidation, type MarketInfo } from './chain';
import { MORPHO_CHAINS, parseWatchKey, type MorphoChain } from './config';

/** Size of the on-chain price probe, in loan-token USD. */
export const GAP_PROBE_USD = 10_000;
const MARKET_TTL_MS = 5 * 60_000;
/** How often the price gap is checked with no liquidation to prompt it. */
export const GAP_CHECK_MS = 30_000;

export interface MorphoAlert {
  key: string;
  kind: 'liquidation' | 'gap';
  title: string;
  text: string;
}

export interface PriceGap {
  binance: string;
  bid: number;
  ask: number;
  /** Loan tokens per collateral when buying / selling GAP_PROBE_USD on-chain. */
  dexBuy: number;
  dexSell: number;
  /** % the collateral is cheaper on-chain than Binance's bid (buy on-chain, sell on Binance). */
  cheapPct: number;
  /** % the collateral is dearer on-chain than Binance's ask (buy on Binance, sell on-chain). */
  richPct: number;
  at: number;
}

const isUsd = (symbol: string) => /USD/i.test(symbol);
export const num = (s: string | undefined, fallback: number) => {
  const v = parseFloat(s ?? '');
  return isFinite(v) && v >= 0 ? v : fallback;
};

/** Liquidation size in USD: the repaid debt for USD loans, else the seized collateral at Binance. */
export const liqUsd = (l: Liquidation, mk: MarketInfo, collateralUsd?: number): number =>
  isUsd(mk.loan.symbol) ? l.repaid : collateralUsd ? l.seized * collateralUsd : NaN;

// ——— formatting (plain text: Telegram and browser notifications alike) ———

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
export const fmtAmount = (n: number) =>
  n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}k` : n.toLocaleString('en-US', { maximumFractionDigits: n >= 100 ? 0 : 4 });
const fmtPx = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: n >= 1000 ? 0 : 4 });
const sign = (n: number) => `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`;
export const txUrl = (chain: MorphoChain, tx: string) => `${chain.explorer}/tx/${tx}`;

function liquidationAlert(key: string, w: MorphoWatch, mk: MarketInfo, list: Liquidation[]): MorphoAlert {
  const where = `${w.label || `${mk.collateral.symbol}/${mk.loan.symbol}`} · ${mk.chain.name}`;
  const repaid = list.reduce((a, l) => a + l.repaid, 0);
  const seized = list.reduce((a, l) => a + l.seized, 0);
  const bad = list.reduce((a, l) => a + l.badDebt, 0);
  const title = list.length === 1 ? `Morpho liquidation · ${where}` : `${list.length} Morpho liquidations · ${where}`;
  const lines = [
    `💥 ${title}`,
    `Repaid ${fmtAmount(repaid)} ${mk.loan.symbol} · seized ${fmtAmount(seized)} ${mk.collateral.symbol}` +
      (bad > 0 ? ` · bad debt ${fmtAmount(bad)} ${mk.loan.symbol}` : ''),
  ];
  for (const l of [...list].sort((a, b) => b.repaid - a.repaid).slice(0, 3)) {
    lines.push(`• ${fmtAmount(l.repaid)} ${mk.loan.symbol} from ${short(l.borrower)} — ${txUrl(mk.chain, l.tx)}`);
  }
  if (list.length > 3) lines.push(`…and ${list.length - 3} more`);
  return { key, kind: 'liquidation', title, text: lines.join('\n') };
}

/** The larger of the two gaps, as a positive %, and which way it points. */
export const worstGap = (g: PriceGap) =>
  g.cheapPct >= g.richPct ? { cheap: true, pct: g.cheapPct } : { cheap: false, pct: g.richPct };

const fmtDuration = (ms: number) => {
  const m = Math.round(ms / 60_000);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)}h ${m % 60}m`;
};

function gapAlert(key: string, w: MorphoWatch, mk: MarketInfo, g: PriceGap, opts: { trigger?: number; since?: number }): MorphoAlert {
  const { cheap, pct } = worstGap(g);
  const c = mk.collateral.symbol;
  const lasting = opts.since != null && g.at - opts.since >= 60_000 ? ` for ${fmtDuration(g.at - opts.since)}` : '';
  const why = opts.trigger != null ? ' after a liquidation' : lasting ? ` (${lasting.trim()})` : '';
  const title = `${c} ${pct.toFixed(2)}% ${cheap ? 'below' : 'above'} Binance${why} · ${mk.chain.name}`;
  const text = [
    `⚡ ${title}`,
    cheap
      ? `${mk.chain.name} buy ${fmtPx(g.dexBuy)} vs Binance ${g.binance} bid ${fmtPx(g.bid)} (${sign(-g.cheapPct)})`
      : `${mk.chain.name} sell ${fmtPx(g.dexSell)} vs Binance ${g.binance} ask ${fmtPx(g.ask)} (${sign(g.richPct)})`,
    `Probe ${fmtAmount(GAP_PROBE_USD)} ${mk.loan.symbol} via KyberSwap · alert above ${num(w.gap.pct, 1)}%` +
      (opts.trigger != null ? ` · liquidation ${fmtAmount(opts.trigger)} ${mk.loan.symbol}` : '') +
      (opts.trigger != null && lasting ? ` · gap open${lasting}` : ''),
  ].join('\n');
  return { key, kind: 'gap', title, text };
}

// ——— prices ———

export async function binanceBook(symbol: string): Promise<{ bid: number; ask: number }> {
  const r = await fetch(`/px/binance/api/v3/ticker/bookTicker?symbol=${encodeURIComponent(symbol)}`);
  const j: any = await r.json();
  const bid = parseFloat(j?.bidPrice);
  const ask = parseFloat(j?.askPrice);
  if (!(bid > 0 && ask > 0)) throw new Error(`binance ${symbol}: ${j?.msg ?? 'no price'}`);
  return { bid, ask };
}

/** The collateral's on-chain price both ways at GAP_PROBE_USD, against Binance's book. */
export async function priceGap(mk: MarketInfo, binance: string): Promise<PriceGap> {
  const net = NETWORKS[mk.chain.net];
  const loan = { address: mk.loan.address, decimals: mk.loan.decimals, verified: true };
  const coll = { address: mk.collateral.address, decimals: mk.collateral.decimals, verified: true };
  const { bid, ask } = await binanceBook(binance);
  const mid = (bid + ask) / 2;
  const [buy, sell] = await Promise.all([
    quote({ net, tokenIn: loan, tokenOut: coll, amountInHuman: GAP_PROBE_USD }),
    quote({ net, tokenIn: coll, tokenOut: loan, amountInHuman: GAP_PROBE_USD / mid }),
  ]);
  const dexBuy = GAP_PROBE_USD / buy.outHuman;
  const dexSell = sell.outHuman / (GAP_PROBE_USD / mid);
  return {
    binance,
    bid,
    ask,
    dexBuy,
    dexSell,
    cheapPct: ((bid - dexBuy) / bid) * 100,
    richPct: ((dexSell - ask) / ask) * 100,
    at: Date.now(),
  };
}

// ——— the watcher ———

/**
 * Follows new blocks on each chain with a watched market. Holds its own
 * cursor, so the caller only says which markets to watch and where alerts go.
 */
export class MorphoWatcher {
  /** Last block scanned per chain. */
  cursor: Record<number, number> = {};
  private markets = new Map<string, MarketInfo>();
  private seen = new Set<string>();
  /** Per market: when the gap was last checked, and since when / last alerted while it is over the line. */
  private gaps = new Map<string, { checked: number; since?: number; alerted?: number }>();

  constructor(private readonly opts: { onBorrowers?: (key: string, users: Set<string>) => void } = {}) {}

  async market(key: string): Promise<MarketInfo> {
    const hit = this.markets.get(key);
    if (hit && Date.now() - hit.at < MARKET_TTL_MS) return hit;
    const parsed = parseWatchKey(key);
    if (!parsed) throw new Error(`bad market key ${key}`);
    const mk = await loadMarket(parsed.chain, parsed.marketId, key);
    this.markets.set(key, mk);
    return mk;
  }

  /**
   * Scan the blocks since the last poll and return the alerts they raise,
   * plus every liquidation seen (alerting or not) for display.
   */
  async poll(
    watches: Record<string, MorphoWatch>,
  ): Promise<{ alerts: MorphoAlert[]; liquidations: Liquidation[]; gaps: Map<string, PriceGap> }> {
    const alerts: MorphoAlert[] = [];
    const all: Liquidation[] = [];
    /** Largest new liquidation per market, in USD: prompts an immediate gap check. */
    const triggers = new Map<string, number>();
    const byChain = new Map<number, string[]>();
    for (const key of Object.keys(watches)) {
      const p = parseWatchKey(key);
      if (p) byChain.set(p.chain.chainId, [...(byChain.get(p.chain.chainId) ?? []), key]);
    }
    for (const [chainId, keys] of byChain) {
      const chain = MORPHO_CHAINS[chainId];
      try {
        const head = await blockNumber(chain);
        const last = this.cursor[chainId];
        // First poll starts at the head: alerts are for what happens from now on.
        if (last == null) {
          this.cursor[chainId] = head;
          continue;
        }
        if (head <= last) continue;
        // After downtime, catch up at most ~15 minutes: older news isn't worth an alert.
        const from = Math.max(last + 1, head - Math.ceil(chain.historyBlocks / 96));
        const metas = new Map<string, MarketInfo>();
        for (const k of keys) metas.set(parseWatchKey(k)!.marketId, await this.market(k));
        const { liquidations, borrowers } = await scanEvents(chain, metas, from, head);
        this.cursor[chainId] = head;
        for (const [k, users] of borrowers) this.opts.onBorrowers?.(k, users);
        const fresh = liquidations.filter((l) => {
          const id = `${l.tx}:${l.logIndex}`;
          if (this.seen.has(id)) return false;
          this.seen.add(id);
          return true;
        });
        if (this.seen.size > 5000) this.seen = new Set([...this.seen].slice(-2000));
        all.push(...fresh);
        for (const k of keys) {
          const list = fresh.filter((l) => l.key === k);
          if (list.length) {
            const { alert, biggest } = await this.liquidationsFor(k, watches[k], list);
            if (alert) alerts.push(alert);
            if (biggest > 0) triggers.set(k, biggest);
          }
        }
      } catch (e) {
        console.warn(`[morpho] ${chain.name}:`, (e as Error).message);
      }
    }

    const gaps = new Map<string, PriceGap>();
    await Promise.all(
      Object.entries(watches).map(async ([k, w]) => {
        const r = await this.checkGap(k, w, triggers.get(k));
        if (r?.gap) gaps.set(k, r.gap);
        if (r?.alert) alerts.push(r.alert);
      }),
    );
    for (const k of this.gaps.keys()) if (!watches[k]) this.gaps.delete(k);
    return { alerts, liquidations: all, gaps };
  }

  private async liquidationsFor(key: string, w: MorphoWatch, list: Liquidation[]): Promise<{ alert?: MorphoAlert; biggest: number }> {
    if (w.paused) return { biggest: 0 };
    const mk = await this.market(key);
    let collUsd: number | undefined;
    if (!isUsd(mk.loan.symbol) && w.gap.binance) collUsd = await binanceBook(w.gap.binance).then((b) => (b.bid + b.ask) / 2).catch(() => undefined);
    const size = (l: Liquidation) => liqUsd(l, mk, collUsd);
    const big = w.liq.enabled ? list.filter((l) => size(l) >= num(w.liq.minUsd, 0)) : [];
    return {
      alert: big.length ? liquidationAlert(key, w, mk, big) : undefined,
      biggest: Math.max(0, ...list.map(size).filter(isFinite)),
    };
  }

  /**
   * Check the price gap when it is due (every GAP_CHECK_MS) or a liquidation
   * of at least gap.minUsd just happened. While it is over the line, alerts
   * at most once per `gap.every` minutes (crossings included), and after
   * every big liquidation regardless.
   */
  private async checkGap(key: string, w: MorphoWatch, liquidated?: number): Promise<{ gap: PriceGap; alert?: MorphoAlert } | null> {
    if (w.paused || !w.gap.enabled || !w.gap.binance) return null;
    const st = this.gaps.get(key) ?? { checked: 0 };
    this.gaps.set(key, st);
    const trigger = liquidated != null && liquidated >= num(w.gap.minUsd, 30_000) ? liquidated : undefined;
    const now = Date.now();
    if (trigger == null && now - st.checked < GAP_CHECK_MS - 1_000) return null;
    st.checked = now;
    let g: PriceGap;
    try {
      g = await priceGap(await this.market(key), w.gap.binance);
    } catch (e) {
      console.warn(`[morpho] price check ${w.label}:`, (e as Error).message);
      return null;
    }
    if (worstGap(g).pct <= num(w.gap.pct, 1)) {
      // `alerted` stays: a gap flickering around the line still alerts at
      // most once per `every` minutes.
      st.since = undefined;
      return { gap: g };
    }
    st.since ??= g.at;
    const every = num(w.gap.every, 5) * 60_000;
    if (trigger == null && st.alerted != null && g.at - st.alerted < every) return { gap: g };
    st.alerted = g.at;
    return { gap: g, alert: gapAlert(key, w, await this.market(key), g, { trigger, since: st.since }) };
  }
}
