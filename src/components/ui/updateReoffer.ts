/**
 * Re-offer schedule for a dismissed service-worker update.
 *
 * Forced-update policy (decided for Gap 4): the app NEVER reloads itself.
 * An update only applies when the user taps "Update now". A dismissed
 * update is re-offered, never forced:
 *  - 30 minutes after the dismiss (timer), and
 *  - when the tab becomes visible / focused again, once 10 minutes have
 *    passed since the dismiss (so a quick app-switch does not nag).
 * If the user keeps dismissing, the banner keeps re-offering on the same
 * schedule — no escalation, no blocking. The waiting worker stays waiting
 * and the old version keeps working offline. A fresh page load always
 * re-offers immediately (UpdatePrompt's mount check), so a dismissed
 * update is never lost across restarts.
 *
 * The delays are overridable with VITE_SW_REOFFER_MS /
 * VITE_SW_FOCUS_GRACE_MS (test hook — see the PR 5 proof test). All
 * timing decisions go through the pure helpers below so they are
 * unit-testable without a browser.
 */

// Default: re-offer 30 minutes after the user taps Later / dismisses.
export const SW_REOFFER_AFTER_DISMISS_MS = 30 * 60 * 1000;
// On returning to the tab, re-offer only once 10 minutes have passed
// since the dismiss.
export const SW_REOFFER_FOCUS_GRACE_MS = 10 * 60 * 1000;

/**
 * True once `minDelayMs` have passed since the dismiss.
 * `dismissedAtMs === null` means the update was never dismissed.
 */
export function shouldReofferUpdate(
  dismissedAtMs: number | null,
  nowMs: number,
  minDelayMs: number,
): boolean {
  if (dismissedAtMs === null) return false;
  return nowMs - dismissedAtMs >= minDelayMs;
}

/**
 * Resolve an env override for a re-offer delay. Falls back when the value
 * is unset, not a number, or not positive.
 */
export function resolveReofferDelayMs(
  envValue: string | undefined,
  fallbackMs: number,
): number {
  if (envValue === undefined) return fallbackMs;
  const n = Number(envValue);
  return Number.isFinite(n) && n > 0 ? n : fallbackMs;
}
