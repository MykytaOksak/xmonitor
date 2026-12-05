// Turns new Morpho liquidations into alerts: one per market for liquidations
// over the watch's size, and, after a big one, a check of the collateral's
// on-chain price against Binance. The bot server sends these to Telegram; the
// open site shows them as browser notifications. Both run this same code.
import { NETWORKS } from '../config/networks';
import { quote } from '../engine/providers';
import type { MorphoWatch } from '../engine/types';
import { blockNumber, loadMarket, scanEvents, type Liquidation, type MarketInfo } from './chain';
import { MORPHO_CHAINS, parseWatchKey, type MorphoChain } from './config';

/** Size of the on-chain price probe, in loan-token USD. */
export const GAP_PROBE_USD = 10_000;
const MARKET_TTL_MS = 5 * 60_000;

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

function gapAlert(key: string, w: MorphoWatch, mk: MarketInfo, g: PriceGap, trigger: number): MorphoAlert {
  const cheap = g.cheapPct >= g.richPct;
  const pct = cheap ? g.cheapPct : g.richPct;
  const c = mk.collateral.symbol;
  const title = `${c} ${pct.toFixed(2)}% ${cheap ? 'below' : 'above'} Binance after a liquidation · ${mk.chain.name}`;
  const text = [
    `⚡ ${title}`,
    cheap
      ? `${mk.chain.name} buy ${fmtPx(g.dexBuy)} vs Binance ${g.binance} bid ${fmtPx(g.bid)} (${sign(-g.cheapPct)})`
      : `${mk.chain.name} sell ${fmtPx(g.dexSell)} vs Binance ${g.binance} ask ${fmtPx(g.ask)} (${sign(g.richPct)})`,
    `Probe ${fmtAmount(GAP_PROBE_USD)} ${mk.loan.symbol} via KyberSwap · liquidation ${fmtAmount(trigger)} ${mk.loan.symbol} in ${w.label}`,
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
  async poll(watches: Record<string, MorphoWatch>): Promise<{ alerts: MorphoAlert[]; liquidations: Liquidation[] }> {
    const alerts: MorphoAlert[] = [];
    const all: Liquidation[] = [];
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
          if (list.length) alerts.push(...(await this.alertsFor(k, watches[k], list)));
        }
      } catch (e) {
        console.warn(`[morpho] ${chain.name}:`, (e as Error).message);
      }
    }
    return { alerts, liquidations: all };
  }

  private async alertsFor(key: string, w: MorphoWatch, list: Liquidation[]): Promise<MorphoAlert[]> {
    if (w.paused) return [];
    const mk = await this.market(key);
    const out: MorphoAlert[] = [];
    let collUsd: number | undefined;
    if (!isUsd(mk.loan.symbol) && w.gap.binance) collUsd = await binanceBook(w.gap.binance).then((b) => (b.bid + b.ask) / 2).catch(() => undefined);
    const size = (l: Liquidation) => liqUsd(l, mk, collUsd);

    if (w.liq.enabled) {
      const big = list.filter((l) => size(l) >= num(w.liq.minUsd, 0));
      if (big.length) out.push(liquidationAlert(key, w, mk, big));
    }
    if (w.gap.enabled && w.gap.binance) {
      const trigger = Math.max(0, ...list.map(size).filter(isFinite));
      if (trigger >= num(w.gap.minUsd, 30_000)) {
        try {
          const g = await priceGap(mk, w.gap.binance);
          if (Math.max(g.cheapPct, g.richPct) > num(w.gap.pct, 1)) out.push(gapAlert(key, w, mk, g, trigger));
        } catch (e) {
          console.warn(`[morpho] price check ${w.label}:`, (e as Error).message);
        }
      }
    }
    return out;
  }
}
