import { useEffect } from 'react';
import { AlertsView } from './components/AlertsView';
import { ErrorBoundary } from './components/ErrorBoundary';
import { PortfolioView } from './components/PortfolioView';
import { QuotesView } from './components/QuotesView';
import { Rail } from './components/Rail';
import { SettingsView } from './components/SettingsView';
import { startEngine, stopEngine } from './engine/engine';
import { initBotSync, stopBotSync } from './engine/bot';
import { initPortfolioMonitor } from './portfolio/monitor';
import { useApp } from './state/store';
import { useIsNarrow } from './useResponsive';
import { C } from './theme';

export default function App() {
  const view = useApp((s) => s.view);
  const narrow = useIsNarrow();

  useEffect(() => {
    startEngine();
    initBotSync(); // share alerts with the bot server, once linked
    initPortfolioMonitor(); // resume position tracking if a wallet was saved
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
        {/* Inside App, so a view that throws is contained here: App stays
            mounted and its effect keeps the quote engine and bot sync running. */}
        <ErrorBoundary scope={`view:${view}`} resetKey={view}>
          {view === 'quotes' && <QuotesView />}
          {view === 'alerts' && <AlertsView />}
          {view === 'portfolio' && <PortfolioView />}
          {view === 'settings' && <SettingsView />}
        </ErrorBoundary>
      </div>
    </div>
  );
}
