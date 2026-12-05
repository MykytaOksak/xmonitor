import { useEffect, useState, useSyncExternalStore } from 'react';
import type { MorphoWatch } from '../engine/types';
import type { Liquidation, MarketInfo, Position } from '../morpho/chain';
import { parseWatchKey } from '../morpho/config';
import {
  addMarket,
  getMorphoSnapshot,
  refreshAll,
  removeMarket,
  subscribeMorpho,
  type MarketView,
} from '../morpho/monitor';
import { fmtAmount, GAP_CHECK_MS, GAP_PROBE_USD, num, txUrl } from '../morpho/watch';
import { useApp } from '../state/store';
import { C, capsLabel, mono, sans } from '../theme';
import { useIsNarrow } from '../useResponsive';
import { Switch } from './AlertsView';
import { NetLogo, UnitInput } from './ui';

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const px = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: n >= 1000 ? 0 : 4 });
const pct = (n: number, dp = 2) => `${n >= 0 ? '+' : ''}${n.toFixed(dp)}%`;
const ago = (ms?: number) => {
  if (!ms) return '—';
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : s < 86_400 ? `${(s / 3600).toFixed(1)}h` : `${Math.round(s / 86_400)}d`;
};
/** Positions smaller than this are dust and left out of the risk list. */
const DUST = 100;

export function LiquidationsView() {
  const m = useSyncExternalStore(subscribeMorpho, getMorphoSnapshot);
  const watches = useApp((s) => s.morphoWatches);
  const botLinked = useApp((s) => s.botState === 'online');
  const [input, setInput] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [perm, setPerm] = useState(typeof Notification !== 'undefined' ? Notification.permission : 'denied');
  const [, tick] = useState(0);

  // Load on open; the monitor refreshes every minute while the tab is in view.
  useEffect(() => {
    refreshAll();
    const id = setInterval(() => tick((n) => n + 1), 5000);
    return () => clearInterval(id);
  }, []);

  const add = async () => {
    setAdding(true);
    const e = await addMarket(input);
    setAdding(false);
    setErr(e);
    if (!e) setInput('');
  };

  const keys = Object.keys(watches);
  return (
    <div style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
      <div style={{ padding: '14px 18px', borderBottom: `1px solid ${C.border}`, background: C.header }}>
        <span style={sans(16, 600)}>Morpho liquidations</span>
      </div>

      <div style={{ padding: 18, display: 'flex', flexDirection: 'column', gap: 16, maxWidth: 1100 }}>
        <div>
          <span style={{ ...capsLabel(9), letterSpacing: '.1em', display: 'block', marginBottom: 8 }}>MARKETS</span>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <input
              type="text"
              placeholder="Paste an app.morpho.org market link"
              value={input}
              spellCheck={false}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && void add()}
              style={{
                flex: '1 1 320px',
                minWidth: 0,
                background: C.header,
                border: `1px solid ${C.borderInput}`,
                color: C.text,
                fontSize: 13,
                padding: '9px 11px',
                boxSizing: 'border-box',
              }}
            />
            <button
              onClick={() => void add()}
              disabled={adding || !input.trim()}
              style={{
                padding: '9px 18px',
                cursor: adding ? 'default' : 'pointer',
                ...mono(11, 600),
                background: C.greenBg12,
                border: `1px solid ${C.greenBorder45}`,
                color: C.green,
              }}
            >
              {adding ? 'Reading…' : 'Watch market'}
            </button>
          </div>
          {err && <span style={{ ...mono(10, 500), color: C.red, display: 'block', marginTop: 8 }}>{err}</span>}
          <div style={{ ...mono(9.5, 400), color: C.label, marginTop: 8, lineHeight: 1.6 }}>
            {botLinked
              ? 'Alerts go to Telegram from the bot server, and show here as browser notifications while the site is open.'
              : 'Browser notifications work while the site is open. Link your bot in the Alerts tab to also get them in Telegram, around the clock.'}
            {perm === 'default' && (
              <button
                onClick={() => void Notification.requestPermission().then(setPerm)}
                style={{ ...mono(9.5, 600), marginLeft: 8, background: 'transparent', border: `1px solid ${C.borderInput}`, color: C.secondary, padding: '2px 8px', cursor: 'pointer' }}
              >
                ENABLE BROWSER NOTIFICATIONS
              </button>
            )}
            {perm === 'denied' && <span style={{ color: C.red }}> Browser notifications are blocked for this site.</span>}
          </div>
        </div>

        {keys.length === 0 && (
          <div style={{ ...sans(12), color: C.label, padding: '12px 0' }}>No markets watched. Paste a Morpho market link above.</div>
        )}

        {keys.map((key) => (
          <MarketCard key={key} k={key} w={watches[key]} v={m.markets[key]} />
        ))}

        {m.alerts.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <span style={{ ...capsLabel(9), letterSpacing: '.1em' }}>ALERTS THIS SESSION</span>
            {m.alerts.map((a, i) => (
              <div
                key={`${a.at}:${i}`}
                style={{
                  background: C.panel,
                  border: `1px solid ${a.kind === 'gap' ? C.greenBorder40 : C.borderFaint}`,
                  padding: '7px 10px',
                  ...mono(10, 400),
                  color: C.chipText,
                  whiteSpace: 'pre-wrap',
                  overflowWrap: 'anywhere',
                }}
              >
                <span style={{ color: C.label }}>{new Date(a.at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })} </span>
                {a.text}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function MarketCard({ k, w, v }: { k: string; w: MorphoWatch; v?: MarketView }) {
  const narrow = useIsNarrow();
  const setWatch = useApp((s) => s.setMorphoWatch);
  const chain = parseWatchKey(k)?.chain;
  const info = v?.info;
  const set = (patch: Partial<MorphoWatch>) => setWatch(k, { ...w, ...patch });

  return (
    <div style={{ background: C.panel, border: `1px solid ${C.border}`, padding: '13px 15px', display: 'flex', flexDirection: 'column', gap: 14 }}>
      {/* title */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        {chain && <NetLogo id={chain.net} size={16} />}
        <span style={sans(14, 600)}>{w.label}</span>
        <span style={{ ...mono(9, 500), color: C.label }}>{chain?.name}</span>
        {info && <Chip>LLTV {(info.lltv * 100).toFixed(1)}%</Chip>}
        <a
          href={`https://app.morpho.org/${chain?.slug}/market/${parseWatchKey(k)?.marketId}`}
          target="_blank"
          rel="noreferrer"
          style={{ ...mono(9, 500), color: C.secondary }}
        >
          morpho ↗
        </a>
        <span style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 8 }}>
          {v?.loading && <span style={{ ...mono(9, 500), color: C.label }}>updating…</span>}
          <span style={{ ...mono(9, 600), color: w.paused ? C.label : C.green }}>{w.paused ? 'PAUSED' : 'WATCHING'}</span>
          <Switch on={!w.paused} onClick={() => set({ paused: !w.paused })} label="Watch this market" />
          <button
            onClick={() => removeMarket(k)}
            title="Stop watching"
            style={{ ...mono(12, 600), background: 'transparent', border: 'none', color: C.label, cursor: 'pointer', padding: '0 4px' }}
          >
            ×
          </button>
        </span>
      </div>
      {v?.error && <span style={{ ...mono(10, 500), color: C.red }}>{v.error}</span>}

      {/* market stats */}
      {info && (
        <div style={{ display: 'flex', gap: 22, flexWrap: 'wrap' }}>
          <Stat label="Oracle price" value={`${px(info.price)} ${info.loan.symbol}`} />
          <Stat label="Borrowed" value={`${fmtAmount(info.borrowed)} ${info.loan.symbol}`} />
          <Stat label="Supplied" value={`${fmtAmount(info.supplied)} ${info.loan.symbol}`} />
          <Stat label="Utilization" value={`${(info.utilization * 100).toFixed(1)}%`} />
          {v?.gap && <GapStat info={info} v={v} limit={num(w.gap.pct, 1)} />}
        </div>
      )}

      {/* alert settings */}
      <div style={{ display: 'flex', gap: narrow ? 14 : 28, flexWrap: 'wrap', alignItems: 'flex-end' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <span style={fieldLabel}>Liquidation alerts</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Switch on={w.liq.enabled} onClick={() => set({ liq: { ...w.liq, enabled: !w.liq.enabled } })} label="Liquidation alerts" />
            <span style={{ ...mono(10, 400), color: C.secondary }}>at least</span>
            <UnitInput prefix="$" width={110} fontSize={12} value={w.liq.minUsd} onChange={(x) => set({ liq: { ...w.liq, minUsd: clean(x) } })} />
          </div>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <span style={fieldLabel}>Price vs Binance (checked every {GAP_CHECK_MS / 1000}s)</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <Switch on={w.gap.enabled} onClick={() => set({ gap: { ...w.gap, enabled: !w.gap.enabled } })} label="Price gap alerts" />
            <span style={{ ...mono(10, 400), color: C.secondary }}>alert above</span>
            <UnitInput suffix="%" width={72} fontSize={12} value={w.gap.pct} onChange={(x) => set({ gap: { ...w.gap, pct: clean(x) } })} />
            <span style={{ ...mono(10, 400), color: C.secondary }}>vs</span>
            <UnitInput
              width={100}
              fontSize={12}
              value={w.gap.binance}
              onChange={(x) => set({ gap: { ...w.gap, binance: x.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 20) } })}
            />
            <span style={{ ...mono(10, 400), color: C.secondary }}>repeat every</span>
            <UnitInput suffix="min" width={78} fontSize={12} value={w.gap.every ?? '5'} onChange={(x) => set({ gap: { ...w.gap, every: clean(x) } })} />
            <span style={{ ...mono(10, 400), color: C.secondary }}>and right after a liquidation of</span>
            <UnitInput prefix="$" width={110} fontSize={12} value={w.gap.minUsd} onChange={(x) => set({ gap: { ...w.gap, minUsd: clean(x) } })} />
          </div>
        </div>
      </div>

      {/* tables */}
      {info && (
        <div style={{ display: 'grid', gridTemplateColumns: narrow ? '1fr' : '1fr 1fr', gap: 16 }}>
          <RiskTable info={info} positions={v?.positions ?? null} />
          <LiquidationTable info={info} list={v?.liquidations ?? []} loaded={!!v?.historyLoaded} />
        </div>
      )}
      {!info && !v?.error && <span style={{ ...mono(10, 400), color: C.label }}>Reading the market…</span>}
    </div>
  );
}

const clean = (x: string) => x.replace(/[^0-9.]/g, '').slice(0, 16);

function GapStat({ info, v, limit }: { info: MarketInfo; v: MarketView; limit: number }) {
  const g = v.gap!;
  const cheap = g.cheapPct >= g.richPct;
  const worst = cheap ? -g.cheapPct : g.richPct;
  const over = Math.abs(worst) > limit;
  return (
    <div title={`Buying / selling ${fmtAmount(GAP_PROBE_USD)} ${info.loan.symbol} of ${info.collateral.symbol} on ${info.chain.name} via KyberSwap, against Binance ${g.binance}`}>
      <span style={fieldLabel}>{info.chain.name} vs Binance</span>
      <span className="tnum" style={{ ...mono(13, 500), color: over ? C.green : C.text }}>
        {pct(worst)}
      </span>
      <span style={{ ...mono(9, 400), color: C.label, marginLeft: 6 }}>
        buy {px(g.dexBuy)} · sell {px(g.dexSell)} · {g.binance} {px((g.bid + g.ask) / 2)}
      </span>
    </div>
  );
}

function RiskTable({ info, positions }: { info: MarketInfo; positions: Position[] | null }) {
  const rows = (positions ?? []).filter((p) => p.borrowed >= DUST).slice(0, 10);
  return (
    <div style={{ minWidth: 0 }}>
      <span style={{ ...capsLabel(9), letterSpacing: '.1em', display: 'block', marginBottom: 6 }}>
        CLOSEST TO LIQUIDATION
        {positions && <span style={{ color: C.label }}> · {positions.filter((p) => p.borrowed >= DUST).length} borrowers</span>}
      </span>
      {!positions && <span style={{ ...mono(10, 400), color: C.label }}>Loading borrowers…</span>}
      {positions && (
        <table style={tableStyle}>
          <thead>
            <tr>
              <Th>Borrower</Th>
              <Th right>Debt</Th>
              <Th right>Health</Th>
              <Th right>Liq. price</Th>
            </tr>
          </thead>
          <tbody>
            {rows.map((p) => {
              const drop = (p.liqPrice / info.price - 1) * 100;
              const color = p.health < 1 ? C.red : p.health < 1.05 ? '#D9A441' : C.chipText;
              return (
                <tr key={p.user}>
                  <Td>
                    <a href={`${info.chain.explorer}/address/${p.user}`} target="_blank" rel="noreferrer" style={{ color: C.secondary }}>
                      {short(p.user)}
                    </a>
                  </Td>
                  <Td right>{fmtAmount(p.borrowed)}</Td>
                  <Td right style={{ color }}>{p.health === Infinity ? '∞' : p.health.toFixed(3)}</Td>
                  <Td right>
                    {px(p.liqPrice)} <span style={{ color: C.label }}>{pct(drop, 1)}</span>
                  </Td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}

function LiquidationTable({ info, list, loaded }: { info: MarketInfo; list: Liquidation[]; loaded: boolean }) {
  const day = list.filter((l) => !l.at || Date.now() - l.at < 86_400_000);
  const repaid = day.reduce((a, l) => a + l.repaid, 0);
  return (
    <div style={{ minWidth: 0 }}>
      <span style={{ ...capsLabel(9), letterSpacing: '.1em', display: 'block', marginBottom: 6 }}>
        RECENT LIQUIDATIONS
        {loaded && (
          <span style={{ color: C.label }}>
            {' '}
            · {day.length} in 24h · {fmtAmount(repaid)} {info.loan.symbol} repaid
          </span>
        )}
      </span>
      {!loaded && list.length === 0 && <span style={{ ...mono(10, 400), color: C.label }}>Scanning the last 24h…</span>}
      {loaded && list.length === 0 && <span style={{ ...mono(10, 400), color: C.label }}>None in the last 24h.</span>}
      {list.length > 0 && (
        <div style={{ maxHeight: 300, overflowY: 'auto' }}>
          <table style={tableStyle}>
            <thead>
              <tr>
                <Th>Ago</Th>
                <Th>Borrower</Th>
                <Th right>Repaid</Th>
                <Th right>Seized</Th>
                <Th right>Tx</Th>
              </tr>
            </thead>
            <tbody>
              {list.slice(0, 50).map((l) => (
                <tr key={`${l.tx}:${l.logIndex}`}>
                  <Td>{ago(l.at)}</Td>
                  <Td>{short(l.borrower)}</Td>
                  <Td right>
                    {fmtAmount(l.repaid)}
                    {l.badDebt > 0 && <span style={{ color: C.red }} title={`Bad debt ${l.badDebt} ${info.loan.symbol}`}> +bad</span>}
                  </Td>
                  <Td right>
                    {fmtAmount(l.seized)} <span style={{ color: C.label }}>{info.collateral.symbol}</span>
                  </Td>
                  <Td right>
                    <a href={txUrl(info.chain, l.tx)} target="_blank" rel="noreferrer" style={{ color: C.secondary }}>
                      ↗
                    </a>
                  </Td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <span style={fieldLabel}>{label}</span>
      <span className="tnum" style={{ ...mono(13, 500), color: C.text }}>
        {value}
      </span>
    </div>
  );
}

function Chip({ children }: { children: React.ReactNode }) {
  return (
    <span style={{ ...mono(8.5, 500), color: C.secondary, background: 'rgba(255,255,255,.05)', padding: '2px 5px', letterSpacing: '.04em' }}>
      {children}
    </span>
  );
}

const tableStyle: React.CSSProperties = { width: '100%', borderCollapse: 'collapse', ...mono(10, 400) };

function Th({ children, right }: { children: React.ReactNode; right?: boolean }) {
  return (
    <th style={{ ...capsLabel(8.5), textAlign: right ? 'right' : 'left', padding: '4px 6px', borderBottom: `1px solid ${C.borderFaint}`, fontWeight: 500 }}>
      {children}
    </th>
  );
}

function Td({ children, right, style }: { children: React.ReactNode; right?: boolean; style?: React.CSSProperties }) {
  return (
    <td className="tnum" style={{ textAlign: right ? 'right' : 'left', padding: '4px 6px', borderBottom: `1px solid ${C.dividerFaint}`, color: C.chipText, whiteSpace: 'nowrap', ...style }}>
      {children}
    </td>
  );
}

const fieldLabel: React.CSSProperties = {
  fontSize: 10,
  color: C.secondary,
  display: 'block',
  marginBottom: 4,
};
