import type { NetworkId } from '../config/networks';

/** 'crossed': both legs quoted, but selling pays more than buying by more than
 *  the round trip's gas, so one leg is likely mispriced. The prices are shown
 *  but left out of best prices, spreads and alerts (everything that reads
 *  'live' skips them). */
export type QuoteStatus = 'live' | 'loading' | 'error' | 'crossed';

export interface NetQuote {
  netId: NetworkId;
  /** Price of t0 in t1 units when buying t0 (t1 -> t0). */
  buy: number | null;
  /** Price of t0 in t1 units when selling t0 (t0 -> t1). */
  sell: number | null;
  /** Aggregator/router name for the ROUTER column (KyberSwap, OKX, …). */
  router: string;
  status: QuoteStatus;
  /** ms timestamp of last successful quote. */
  at: number;
  err?: string;
  /** true while this row's quote is being re-fetched (keeps last price shown). */
  refreshing?: boolean;
}

export interface BestRoute {
  buyNet: NetworkId;
  sellNet: NetworkId;
  buy: number;
  sell: number;
  spreadPct: number;
  sameChain: boolean;
}

export interface PairSnapshot {
  pairId: string;
  rows: Partial<Record<NetworkId, NetQuote>>;
  /** ms timestamp of last completed scan for this pair. */
  at: number;
}

export type SyncState = 'synced' | 'syncing' | 'stale' | 'error';
export type SaveState = 'idle' | 'saving' | 'saved' | 'error';

export interface SideAlert {
  enabled: boolean;
  op: 'above' | 'below';
  price: string;
  cooldown: string; // minutes, numeric string
  netMode: 'all' | 'selected';
  /** network name -> enabled (missing = enabled), mirrors the prototype. */
  nets: Record<string, boolean>;
}

/**
 * Fires when buying on one network and selling on another (the same pick the
 * opportunities feed makes) clears a minimum spread at the pair's size.
 */
export interface ArbAlert {
  enabled: boolean;
  minSpread: string; // percent, numeric string
  cooldown: string; // minutes, numeric string
}

export interface PairAlert {
  buy: SideAlert;
  sell: SideAlert;
  /** Missing on alerts saved before arbitrage alerts existed: read via arbOf. */
  arb?: ArbAlert;
  /** Muted from the bot: both sides keep their settings but nothing fires. */
  paused?: boolean;
}

/**
 * A watched Morpho market (key `<chainId>:<marketId>`, Morpho's own selector).
 * Amounts are USD, thresholds numeric strings like the price alerts.
 */
export interface MorphoWatch {
  /** "cirBTC/USDC": collateral/loan, filled in when the market is added. */
  label: string;
  /** Notify every liquidation repaying at least minUsd. */
  liq: { enabled: boolean; minUsd: string };
  /**
   * Compare the collateral's on-chain price with Binance's `binance` pair
   * every half minute and notify while they are more than `pct` percent
   * apart: on crossing, then every `every` minutes while it lasts (default
   * 5). A liquidation of at least minUsd checks at once and always alerts.
   */
  gap: { enabled: boolean; minUsd: string; pct: string; binance: string; every?: string };
  paused?: boolean;
}

/**
 * Settings shared between the website and the bot server. The server holds
 * the copy of record; both sides edit it one key at a time.
 */
export interface SharedSettings {
  savedAlerts: Record<string, PairAlert>;
  amounts: Record<string, number>;
  disabledNets: Record<string, boolean>;
  customPairs: import('../config/pairs').CustomPairSpec[];
  morphoWatches: Record<string, MorphoWatch>;
}

/** One key-level edit: set `value`, or delete the key when it is null. */
export type SettingsOp =
  | { section: 'savedAlerts'; key: string; value: PairAlert | null }
  | { section: 'amounts'; key: string; value: number | null }
  | { section: 'disabledNets'; key: string; value: boolean | null }
  | { section: 'customPairs'; key: string; value: import('../config/pairs').CustomPairSpec | null }
  | { section: 'morphoWatches'; key: string; value: MorphoWatch | null };

export interface BotNotification {
  id: number;
  at: number;
  kind: 'price' | 'arb' | 'portfolio' | 'morpho' | 'system';
  text: string;
  delivered: boolean;
}

export interface BotStatus {
  startedAt: number;
  lastScanAt: number;
  /** Pairs the server is currently quoting (those with an active alert). */
  watching: string[];
  botUsername: string | null;
  ownerLinked: boolean;
}
