import {
  SW_REOFFER_AFTER_DISMISS_MS,
  SW_REOFFER_FOCUS_GRACE_MS,
  resolveReofferDelayMs,
  shouldReofferUpdate,
} from '../components/ui/updateReoffer';

function check(name: string, actual: unknown, expected: unknown): void {
  if (actual !== expected) {
    throw new Error(`${name}: expected ${String(expected)}, got ${String(actual)}`);
  }
  console.log(`[✓ PASS] ${name}`);
}

async function runUpdateReofferTests() {
  console.log('================================================================');
  console.log('      DUKANDAR BY BANI — UPDATE RE-OFFER TEST SUITE              ');
  console.log('================================================================\n');

  const now = 1_700_000_000_000;
  const delay = SW_REOFFER_AFTER_DISMISS_MS;

  // 1. Never dismissed — nothing to re-offer.
  check('Test 1: never dismissed does not re-offer', shouldReofferUpdate(null, now, delay), false);

  // 2. Dismissed just now — grace period still running.
  check('Test 2: dismissed 0ms ago does not re-offer', shouldReofferUpdate(now, now, delay), false);

  // 3. Dismissed 1ms short of the delay — still too soon.
  check('Test 3: dismissed delay-1ms ago does not re-offer', shouldReofferUpdate(now - delay + 1, now, delay), false);

  // 4. Exactly at the delay — re-offer.
  check('Test 4: dismissed exactly delay ago re-offers', shouldReofferUpdate(now - delay, now, delay), true);

  // 5. Past the delay — re-offer.
  check('Test 5: dismissed long ago re-offers', shouldReofferUpdate(now - delay - 60_000, now, delay), true);

  // 6. Dismissed in the future (clock skew) — never re-offer.
  check('Test 6: future dismiss timestamp does not re-offer', shouldReofferUpdate(now + 60_000, now, delay), false);

  // 7. Env overrides resolve, invalid values fall back.
  check('Test 7: env override resolves', resolveReofferDelayMs('5000', delay), 5000);
  check('Test 8: invalid env values fall back', resolveReofferDelayMs('abc', delay), delay);
  check('Test 9: zero env value falls back', resolveReofferDelayMs('0', delay), delay);
  check('Test 10: unset env value falls back', resolveReofferDelayMs(undefined, delay), delay);

  // 11. The production defaults are the documented policy values.
  check('Test 11: re-offer delay is 30 minutes', SW_REOFFER_AFTER_DISMISS_MS, 30 * 60 * 1000);
  check('Test 12: focus grace is 10 minutes', SW_REOFFER_FOCUS_GRACE_MS, 10 * 60 * 1000);

  console.log('\n================================================================');
  console.log('ALL 12 UPDATE RE-OFFER TESTS PASSED SUCCESSFULLY!               ');
  console.log('================================================================\n');
}

runUpdateReofferTests().catch((err) => {
  console.error('FATAL UPDATE RE-OFFER TEST FAILURE:', err);
  process.exit(1);
});
