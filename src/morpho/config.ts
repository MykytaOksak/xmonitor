// Morpho Blue markets watched for liquidations: the chains we can read, how
// to recognise a market from its app.morpho.org link, and the defaults.
import type { NetworkId } from '../config/networks';
import type { MorphoWatch } from '../engine/types';

export interface MorphoChain {
  chainId: number;
  /** Path segment app.morpho.org uses for the chain. */
  slug: string;
  name: string;
  /** Network used to quote the collateral on-chain (KyberSwap). */
  net: NetworkId;
  morpho: string;
  multicall: string;
  /** JSON-RPC through the /px proxy. */
  rpc: string;
  /** Widest eth_getLogs range the RPC serves. */
  maxRange: number;
  /** Blocks of liquidation history the Liquidations tab loads (~24h). */
  historyBlocks: number;
  explorer: string;
}

const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';

export const MORPHO_CHAINS: Record<number, MorphoChain> = {
  5042: {
    chainId: 5042,
    slug: 'arc',
    name: 'Arc',
    net: 'arc',
    morpho: '0x34CD04070dD72b14E241112F6d83812Df5Af7fCD',
    multicall: MULTICALL3,
    // Blockdaemon serves 100k-block log ranges but only keeps recent history.
    rpc: '/px/arc',
    maxRange: 100_000,
    historyBlocks: 172_800, // 0.5s blocks
    explorer: 'https://explorer.arc.io',
  },
  1: {
    chainId: 1,
    slug: 'ethereum',
    name: 'Ethereum',
    net: 'ethereum',
    morpho: '0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb',
    multicall: MULTICALL3,
    rpc: '/px/eth',
    maxRange: 10_000,
    historyBlocks: 7_200,
    explorer: 'https://etherscan.io',
  },
  8453: {
    chainId: 8453,
    slug: 'base',
    name: 'Base',
    net: 'base',
    morpho: '0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb',
    multicall: MULTICALL3,
    // publicnode: the one public Base RPC with wide log ranges (mainnet.base.org
    // rate-limits, the rest cap eth_getLogs at 10–1000 blocks).
    rpc: '/px/base-logs',
    maxRange: 50_000,
    historyBlocks: 43_200, // 2s blocks
    explorer: 'https://basescan.org',
  },
};

const CHAIN_BY_SLUG = Object.fromEntries(Object.values(MORPHO_CHAINS).map((c) => [c.slug, c]));

/** Watch key: Morpho's own market selector, `<chainId>:<marketId>`. */
export const watchKey = (chainId: number, marketId: string) => `${chainId}:${marketId.toLowerCase()}`;

export function parseWatchKey(key: string): { chain: MorphoChain; marketId: string } | null {
  const m = /^(\d+):(0x[0-9a-f]{64})$/.exec(key);
  const chain = m ? MORPHO_CHAINS[Number(m[1])] : undefined;
  return m && chain ? { chain, marketId: m[2] } : null;
}

export const isWatchKey = (key: string): boolean => parseWatchKey(key) !== null;

/**
 * A market from what the user pasted: an app.morpho.org link
 * (…/arc/variable/0x…/usdc-cirbtc, …/ethereum/market/0x…) or a bare
 * `<chainId>:<marketId>`.
 */
export function parseMarketInput(input: string): { key: string } | { error: string } {
  const s = input.trim();
  if (isWatchKey(s.toLowerCase())) return { key: s.toLowerCase() };
  const id = /0x[0-9a-fA-F]{64}/.exec(s)?.[0];
  if (!id) return { error: 'Paste a Morpho market link or <chainId>:<marketId>' };
  let slug = '';
  try {
    slug = new URL(s).pathname.split('/').filter(Boolean)[0] ?? '';
  } catch {
    /* not a URL */
  }
  const chain = CHAIN_BY_SLUG[slug.toLowerCase()];
  if (!chain) {
    const all = Object.values(MORPHO_CHAINS).map((c) => c.name);
    const names = `${all.slice(0, -1).join(', ')} and ${all[all.length - 1]}`;
    return { error: `Only ${names} markets are supported${slug ? ` (link is for "${slug}")` : ''}` };
  }
  return { key: watchKey(chain.chainId, id) };
}

/** Binance pair to compare a collateral with, guessed from its symbol. */
export function binanceFor(collateral: string, loan: string): string {
  const quote = /^USDC/i.test(loan) ? 'USDC' : /^USDT/i.test(loan) ? 'USDT' : '';
  if (!quote) return '';
  if (/BTC$/i.test(collateral)) return `BTC${quote}`;
  if (/^W?ETH$/i.test(collateral)) return `ETH${quote}`;
  return '';
}

export const newWatch = (label: string, binance: string): MorphoWatch => ({
  label,
  liq: { enabled: true, minUsd: '10000' },
  gap: { enabled: !!binance, minUsd: '30000', pct: '1', binance, every: '5' },
});

/** Arc cirBTC/USDC, the first market the tab watched. */
export const DEFAULT_MORPHO_WATCHES = (): Record<string, MorphoWatch> => ({
  [watchKey(5042, '0xc2db905f174e5defcce01d321b09f15f78856a36a21b90cc7e1abbc29225815d')]: newWatch(
    'cirBTC/USDC',
    'BTCUSDC',
  ),
});
