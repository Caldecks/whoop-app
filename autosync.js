// When to sync without a button tap. Pure rules, so they can be tested.
//
// Reasons:
//   "connected" - just connected (or reconnected): always sync.
//   "timer"     - checked every minute while connected: sync if the last one was 30+ min ago.
//   "visible"   - the app came back on screen: sync if the last one was 10+ min ago.
// iOS pauses Bluetooth while Bluefy is in the background, so "visible" is what keeps the
// data fresh when you just open the app.

export const TIMER_EVERY_MS = 30 * 60 * 1000;
export const VISIBLE_AFTER_MS = 10 * 60 * 1000;

export function shouldAutoSync({ enabled, connected, syncing, lastSyncAt, now, reason }) {
  if (!enabled || !connected || syncing) return false;
  if (reason === "connected") return true;
  const since = now - (lastSyncAt || 0);
  if (reason === "timer") return since >= TIMER_EVERY_MS;
  if (reason === "visible") return since >= VISIBLE_AFTER_MS;
  return false;
}

// Waits before each reconnect try after the strap drops on its own: 3 s, 10 s, 30 s, then give up
// (it will try again when the app comes back on screen).
export const RECONNECT_DELAYS_MS = [3000, 10000, 30000];
