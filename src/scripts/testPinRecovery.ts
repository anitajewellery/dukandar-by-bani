import { privacyService } from '../services/privacyService';

function check(name: string, actual: unknown, expected: unknown): void {
  if (actual !== expected) {
    throw new Error(`${name}: expected ${String(expected)}, got ${String(actual)}`);
  }
  console.log(`[✓ PASS] ${name}`);
}

async function runPinRecoveryTests() {
  console.log('================================================================');
  console.log('      DUKANDAR BY BANI — PIN RECOVERY TEST SUITE                 ');
  console.log('================================================================\n');

  const verify = privacyService.verifyBusinessNameForReset;

  // 1. Exact match resets the PIN.
  check('Test 1: exact store name matches', verify('Test Shop', 'Test Shop'), true);

  // 2. Comparison is case-insensitive.
  check('Test 2: different case still matches', verify('Test Shop', 'test shop'), true);
  check('Test 3: mixed case still matches', verify('Test Shop', 'tEsT sHoP'), true);

  // 3. Leading/trailing whitespace is ignored on both sides.
  check('Test 4: whitespace around input is ignored', verify('Test Shop', '  Test Shop  '), true);
  check('Test 5: whitespace around registered name is ignored', verify('  Test Shop  ', 'Test Shop'), true);
  check('Test 6: case and whitespace combined still match', verify('Test Shop', '  TEST SHOP '), true);

  // 4. Wrong names never match.
  check('Test 7: different name does not match', verify('Test Shop', 'Wrong Name'), false);
  check('Test 8: partial name does not match', verify('Test Shop', 'Test'), false);
  check('Test 9: name without spaces does not match', verify('Test Shop', 'TestShop'), false);

  // 5. Empty / missing values never match.
  check('Test 10: empty input does not match', verify('Test Shop', ''), false);
  check('Test 11: whitespace-only input does not match', verify('Test Shop', '   '), false);
  check('Test 12: undefined registered name does not match', verify(undefined, 'Test Shop'), false);
  check('Test 13: empty registered name does not match', verify('', 'Test Shop'), false);
  check('Test 14: both empty does not match', verify('', ''), false);

  console.log('\n================================================================');
  console.log('ALL 14 PIN RECOVERY TESTS PASSED SUCCESSFULLY!                   ');
  console.log('================================================================\n');
}

runPinRecoveryTests().catch((err) => {
  console.error('FATAL PIN RECOVERY TEST FAILURE:', err);
  process.exit(1);
});
