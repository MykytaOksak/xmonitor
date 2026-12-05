import { useEffect, useSyncExternalStore } from 'react';
import { AlertsView } from './components/AlertsView';
import { ErrorBoundary } from './components/ErrorBoundary';
import { LiquidationsView } from './components/LiquidationsView';
import { PortfolioView } from './components/PortfolioView';
import { QuotesView } from './components/QuotesView';
import { Rail } from './components/Rail';
import { SettingsView } from './components/SettingsView';
import { startEngine, stopEngine } from './engine/engine';
import { initBotSync, stopBotSync } from './engine/bot';
import { initMorphoMonitor } from './morpho/monitor';
import { initPortfolioMonitor } from './portfolio/monitor';
import { useApp } from './state/store';
import { useIsNarrow } from './useResponsive';
import { C, mono } from './theme';
import { isStale, reloadNow, subscribeUpdate } from './update';

export default function App() {
  const view = useApp((s) => s.view);
  const narrow = useIsNarrow();

  useEffect(() => {
    startEngine();
    initBotSync(); // share alerts with the bot server, once linked
    initPortfolioMonitor(); // resume position tracking if a wallet was saved
    initMorphoMonitor(); // liquidation alerts as browser notifications
    if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
      void Notification.requestPermission();
    }
    return () => {
      stopEngine();
      stopBotSync();
    };
  }, []);

  return (
    <div
      className="appshell"
      style={{
        display: 'flex',
        flexDirection: narrow ? 'column' : 'row',
        background: C.surface,
        color: C.text,
        overflow: 'hidden',
      }}
    >
      <Rail horizontal={narrow} />
      <div style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        <UpdateBanner />
        {/* Inside App, so a view that throws is contained here: App stays
            mounted and its effect keeps the quote engine and bot sync running. */}
        <ErrorBoundary scope={`view:${view}`} resetKey={view}>
          {view === 'quotes' && <QuotesView />}
          {view === 'alerts' && <AlertsView />}
          {view === 'portfolio' && <PortfolioView />}
          {view === 'liquidations' && <LiquidationsView />}
          {view === 'settings' && <SettingsView />}
        </ErrorBoundary>
      </div>
    </div>
  );
}

/** Shown once a newer build is deployed; the tab also reloads itself when hidden. */
function UpdateBanner() {
  const stale = useSyncExternalStore(subscribeUpdate, isStale);
  if (!stale) return null;
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 12,
        flexWrap: 'wrap',
        padding: '7px 18px',
        background: C.greenBg08,
        borderBottom: `1px solid ${C.greenBorder40}`,
      }}
    >
      <span style={{ ...mono(10, 500), color: C.chipText }}>
        A new version is deployed. This tab is still quoting with the old one.
      </span>
      <button
        onClick={reloadNow}
        style={{
          ...mono(9.5, 600),
          letterSpacing: '.06em',
          background: C.greenBg12,
          border: `1px solid ${C.greenBorder45}`,
          color: C.green,
          padding: '4px 10px',
          cursor: 'pointer',
        }}
      >
        RELOAD
      </button>
    </div>
  );
}
