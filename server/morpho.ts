// Morpho liquidation alerts, 24/7: follows the watched markets (shared
// settings, edited in the site's Liquidations tab) block by block and sends
// what src/morpho/watch.ts raises to Telegram. The cursor is saved, so a
// restart picks up where it left off (up to ~15 minutes back).
import { MorphoWatcher } from '../src/morpho/watch';
import { notify } from './bot';
import { kvGet, kvSet } from './db';
import { getSettings } from './settings';

const POLL_MS = 15_000;

export function startMorpho(): void {
  const watcher = new MorphoWatcher();
  watcher.cursor = kvGet<Record<number, number>>('morphoCursor', {});
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const watches = Object.fromEntries(
        Object.entries(getSettings().morphoWatches).filter(([, w]) => !w.paused && (w.liq.enabled || w.gap.enabled)),
      );
      const { alerts } = await watcher.poll(watches);
      kvSet('morphoCursor', watcher.cursor);
      for (const a of alerts) await notify('morpho', a.text);
    } catch (e) {
      console.warn('[morpho]', (e as Error).message);
    } finally {
      running = false;
    }
  };
  setInterval(() => void tick(), POLL_MS);
  void tick();
}
