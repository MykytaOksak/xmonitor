import './net-timeout'; // install the global fetch timeout before anything runs
import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import { installGlobalCrashLogging, installSessionWatch, logCrash } from './crashlog';
import { onEngineTrouble } from './engine/engine';
import { installFreezeWatch } from './freeze-watch';
import { installUpdateCheck } from './update';
import './styles.css';

installGlobalCrashLogging();
installSessionWatch();
installUpdateCheck();
// A quote scan that stalls or comes back with nothing live leaves its reason
// in Settings → Diagnostics, next to the crashes.
onEngineTrouble((message) => logCrash({ scope: 'engine', message }));
installFreezeWatch();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {/* Last resort, for a crash outside the views (e.g. the rail). The
        per-view boundaries in App are what keep the engine alive. */}
    <ErrorBoundary scope="app">
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);
