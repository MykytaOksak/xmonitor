// Reads a Morpho Blue market straight from the chain: its parameters and
// totals, every borrower's health, and the Liquidate / Borrow events. Shared
// by the Liquidations tab and the bot server (server/morpho.ts), like the
// quote engine. The only off-chain read is the borrower list, which comes
// from Morpho's API because public RPCs keep too little history to rebuild it.
import {
  decodeAbiParameters,
  decodeFunctionResult,
  encodeFunctionData,
  parseAbi,
  type Hex,
} from 'viem';
import type { MorphoChain } from './config';

const MORPHO_ABI = parseAbi([
  'function idToMarketParams(bytes32) view returns (address loanToken, address collateralToken, address oracle, address irm, uint256 lltv)',
  'function market(bytes32) view returns (uint128 totalSupplyAssets, uint128 totalSupplyShares, uint128 totalBorrowAssets, uint128 totalBorrowShares, uint128 lastUpdate, uint128 fee)',
  'function position(bytes32,address) view returns (uint256 supplyShares, uint128 borrowShares, uint128 collateral)',
  'function price() view returns (uint256)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function borrowRateView((address loanToken, address collateralToken, address oracle, address irm, uint256 lltv) marketParams, (uint128 totalSupplyAssets, uint128 totalSupplyShares, uint128 totalBorrowAssets, uint128 totalBorrowShares, uint128 lastUpdate, uint128 fee) market) view returns (uint256)',
  'function aggregate3((address target, bool allowFailure, bytes callData)[]) payable returns ((bool success, bytes returnData)[])',
]);

// keccak256 of the event signatures.
const LIQUIDATE = '0xa4946ede45d0c6f06a0f5ce92c9ad3b4751452d2fe0e25010783bcab57a67e41';
const BORROW = '0x570954540bed6b1304a87dfe815a5eda4a648f7097a16240dcd85c9b5fd42a43';

export interface Token {
  address: string;
  symbol: string;
  decimals: number;
}

export interface MarketInfo {
  key: string;
  chain: MorphoChain;
  marketId: string;
  loan: Token;
  collateral: Token;
  /** Liquidation LTV as a fraction (0.86). */
  lltv: number;
  /** Oracle price: loan tokens per collateral token. */
  price: number;
  supplied: number;
  /** Borrowed, with interest accrued up to now. */
  borrowed: number;
  utilization: number;
  /** Raw totals for share → asset conversion. */
  totalBorrowAssets: bigint;
  totalBorrowShares: bigint;
  at: number;
}

export interface Position {
  user: string;
  borrowed: number;
  collateral: number;
  /** Debt over collateral value at the oracle price. */
  ltv: number;
  /** Collateral value × LLTV over debt; liquidatable below 1. */
  health: number;
  /** Oracle price at which the position becomes liquidatable. */
  liqPrice: number;
}

export interface Liquidation {
  key: string;
  block: number;
  tx: string;
  logIndex: number;
  liquidator: string;
  borrower: string;
  /** Loan tokens repaid. */
  repaid: number;
  /** Collateral seized. */
  seized: number;
  /** Debt written off as bad debt, in loan tokens. */
  badDebt: number;
  /** Block time (ms), when known. */
  at?: number;
}

// ——— JSON-RPC ———

async function rpc<T = any>(chain: MorphoChain, method: string, params: unknown[]): Promise<T> {
  const r = await fetch(chain.rpc, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const j: any = await r.json();
  if (j?.error) throw new Error(`${chain.name} rpc: ${j.error.message ?? 'error'}`);
  return j.result as T;
}

export const blockNumber = async (chain: MorphoChain): Promise<number> =>
  Number(await rpc<string>(chain, 'eth_blockNumber', []));

/** One eth_call through Multicall3; null for each call that reverted. */
async function multicall(chain: MorphoChain, calls: { target: string; data: Hex }[]): Promise<(Hex | null)[]> {
  if (calls.length === 0) return [];
  const data = encodeFunctionData({
    abi: MORPHO_ABI,
    functionName: 'aggregate3',
    args: [calls.map((c) => ({ target: c.target as Hex, allowFailure: true, callData: c.data }))],
  });
  const res = await rpc<Hex>(chain, 'eth_call', [{ to: chain.multicall, data }, 'latest']);
  const out = decodeFunctionResult({ abi: MORPHO_ABI, functionName: 'aggregate3', data: res });
  return out.map((o) => (o.success && o.returnData !== '0x' ? o.returnData : null));
}

const call = (target: string, functionName: any, args: readonly unknown[] = []) => ({
  target,
  data: encodeFunctionData({ abi: MORPHO_ABI, functionName, args: args as any }),
});
const decode = (functionName: any, data: Hex | null): any =>
  data ? decodeFunctionResult({ abi: MORPHO_ABI, functionName, data }) : null;

const human = (raw: bigint, decimals: number) => Number(raw) / 10 ** decimals;

// ——— market ———

export async function loadMarket(chain: MorphoChain, marketId: string, key: string): Promise<MarketInfo> {
  const id = marketId as Hex;
  const [paramsRes, marketRes] = await multicall(chain, [
    call(chain.morpho, 'idToMarketParams', [id]),
    call(chain.morpho, 'market', [id]),
  ]);
  const params = decode('idToMarketParams', paramsRes);
  const m = decode('market', marketRes);
  if (!params || !m || /^0x0{40}$/i.test(params[0])) throw new Error('market not found');
  const [loanToken, collateralToken, oracle, irm, lltv] = params as [Hex, Hex, Hex, Hex, bigint];

  const zeroIrm = /^0x0{40}$/i.test(irm);
  const res = await multicall(chain, [
    call(loanToken, 'symbol'),
    call(loanToken, 'decimals'),
    call(collateralToken, 'symbol'),
    call(collateralToken, 'decimals'),
    call(oracle, 'price'),
    ...(zeroIrm ? [] : [call(irm, 'borrowRateView', [{ loanToken, collateralToken, oracle, irm, lltv }, {
      totalSupplyAssets: m[0], totalSupplyShares: m[1], totalBorrowAssets: m[2],
      totalBorrowShares: m[3], lastUpdate: m[4], fee: m[5],
    }])]),
  ]);
  const loan: Token = { address: loanToken, symbol: decode('symbol', res[0]) ?? '?', decimals: Number(decode('decimals', res[1]) ?? 18) };
  const collateral: Token = { address: collateralToken, symbol: decode('symbol', res[2]) ?? '?', decimals: Number(decode('decimals', res[3]) ?? 18) };
  const priceRaw: bigint = decode('price', res[4]) ?? 0n;
  const rate: bigint = zeroIrm ? 0n : (decode('borrowRateView', res[5]) ?? 0n);

  // Totals are as of the market's last interaction; accrue the interest since
  // then so debts (and health) match what a liquidation would see now.
  const elapsed = Math.max(0, Date.now() / 1000 - Number(m[4]));
  const growth = Math.exp((Number(rate) / 1e18) * elapsed);
  const totalBorrowAssets = BigInt(Math.round(Number(m[2]) * growth));
  const totalSupplyAssets = m[0] + (totalBorrowAssets - m[2]); // fee share ignored: display only

  // price() is scaled by 1e36 and corrected for the two tokens' decimals.
  const price = (Number(priceRaw) / 1e36) * 10 ** (collateral.decimals - loan.decimals);
  return {
    key,
    chain,
    marketId,
    loan,
    collateral,
    lltv: Number(lltv) / 1e18,
    price,
    supplied: human(totalSupplyAssets, loan.decimals),
    borrowed: human(totalBorrowAssets, loan.decimals),
    utilization: totalSupplyAssets > 0n ? Number(totalBorrowAssets) / Number(totalSupplyAssets) : 0,
    totalBorrowAssets,
    totalBorrowShares: m[3],
    at: Date.now(),
  };
}

/** Every listed borrower's position, read on-chain; users without debt are dropped. */
export async function loadPositions(mk: MarketInfo, users: string[]): Promise<Position[]> {
  const out: Position[] = [];
  for (let i = 0; i < users.length; i += 500) {
    const batch = users.slice(i, i + 500);
    const res = await multicall(mk.chain, batch.map((u) => call(mk.chain.morpho, 'position', [mk.marketId, u])));
    batch.forEach((user, k) => {
      const p = decode('position', res[k]);
      if (!p || p[1] === 0n) return;
      // Morpho's toAssetsUp with its virtual shares (1 asset, 1e6 shares).
      const raw = (p[1] * (mk.totalBorrowAssets + 1n) + (mk.totalBorrowShares + 1_000_000n) - 1n) / (mk.totalBorrowShares + 1_000_000n);
      const borrowed = human(raw, mk.loan.decimals);
      const collateral = human(p[2], mk.collateral.decimals);
      const value = collateral * mk.price;
      out.push({
        user,
        borrowed,
        collateral,
        ltv: value > 0 ? borrowed / value : Infinity,
        health: borrowed > 0 ? (value * mk.lltv) / borrowed : Infinity,
        liqPrice: collateral > 0 ? borrowed / (collateral * mk.lltv) : Infinity,
      });
    });
  }
  return out;
}

/** Addresses with debt in the market, from Morpho's API (paged). */
export async function fetchBorrowers(chainId: number, marketId: string): Promise<string[]> {
  const users: string[] = [];
  // The API refuses skip > 10,000, so big markets (Base cbBTC/USDC has 30k+
  // borrowers) come back largest debt first: the 11k it serves hold nearly
  // all of the debt, and the tail is dust.
  for (let skip = 0; skip <= 10_000; skip += 1000) {
    const query = `{ marketPositions(first: 1000, skip: ${skip}, orderBy: BorrowShares, orderDirection: Desc, where: { marketUniqueKey_in: ["${marketId}"], chainId_in: [${chainId}], borrowShares_gte: 1 }) { items { user { address } } } }`;
    const r = await fetch('/px/morpho-api/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query }),
    });
    const j: any = await r.json();
    const items: any[] = j?.data?.marketPositions?.items ?? [];
    if (!j?.data) throw new Error(`morpho api: ${j?.errors?.[0]?.message ?? 'no data'}`);
    for (const it of items) if (it?.user?.address) users.push(String(it.user.address).toLowerCase());
    if (items.length < 1000) break;
  }
  return users;
}

// ——— events ———

const topicAddr = (t: string) => ('0x' + t.slice(26)).toLowerCase();

/**
 * Liquidations and new borrowers in [from, to] for the given markets on one
 * chain, in ranges the RPC accepts. `markets` maps marketId → { key, loan,
 * collateral } so amounts come out in token units.
 */
export async function scanEvents(
  chain: MorphoChain,
  markets: Map<string, { key: string; loan: Token; collateral: Token }>,
  from: number,
  to: number,
): Promise<{ liquidations: Liquidation[]; borrowers: Map<string, Set<string>> }> {
  const liquidations: Liquidation[] = [];
  const borrowers = new Map<string, Set<string>>();
  const ids = [...markets.keys()];
  if (ids.length === 0 || to < from) return { liquidations, borrowers };
  for (let lo = from; lo <= to; lo += chain.maxRange) {
    const hi = Math.min(to, lo + chain.maxRange - 1);
    const logs = await rpc<any[]>(chain, 'eth_getLogs', [{
      address: chain.morpho,
      fromBlock: '0x' + lo.toString(16),
      toBlock: '0x' + hi.toString(16),
      topics: [[LIQUIDATE, BORROW], ids],
    }]);
    for (const l of logs ?? []) {
      const mk = markets.get(String(l.topics[1]).toLowerCase());
      if (!mk) continue;
      if (l.topics[0] === BORROW) {
        const set = borrowers.get(mk.key) ?? new Set<string>();
        set.add(topicAddr(l.topics[2]));
        borrowers.set(mk.key, set);
        continue;
      }
      // (repaidAssets, repaidShares, seizedAssets, badDebtAssets, badDebtShares)
      const [repaid, , seized, badDebt] = decodeAbiParameters(
        [{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }],
        l.data,
      );
      liquidations.push({
        key: mk.key,
        block: Number(l.blockNumber),
        tx: l.transactionHash,
        logIndex: Number(l.logIndex),
        liquidator: topicAddr(l.topics[2]),
        borrower: topicAddr(l.topics[3]),
        repaid: human(repaid, mk.loan.decimals),
        seized: human(seized, mk.collateral.decimals),
        badDebt: human(badDebt, mk.loan.decimals),
      });
    }
  }
  return { liquidations, borrowers };
}

/** Fills in block times for liquidations (one batched request per 100 blocks). */
export async function stampTimes(chain: MorphoChain, list: Liquidation[]): Promise<void> {
  const blocks = [...new Set(list.filter((l) => l.at == null).map((l) => l.block))];
  const times = new Map<number, number>();
  for (let i = 0; i < blocks.length; i += 100) {
    const chunk = blocks.slice(i, i + 100);
    const r = await fetch(chain.rpc, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(chunk.map((b, k) => ({
        jsonrpc: '2.0', id: k, method: 'eth_getBlockByNumber', params: ['0x' + b.toString(16), false],
      }))),
    });
    const j: any = await r.json();
    for (const it of Array.isArray(j) ? j : []) {
      const ts = it?.result?.timestamp;
      if (ts && typeof it.id === 'number') times.set(chunk[it.id], Number(ts) * 1000);
    }
  }
  for (const l of list) if (l.at == null) l.at = times.get(l.block);
}
