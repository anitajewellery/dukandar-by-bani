// Node test runner with IndexedDB polyfill for Dexie
import 'fake-indexeddb/auto';
import { db } from '../db/database';
import {
  BACKUP_REMINDER_DEFAULT_CADENCE_DAYS,
  BACKUP_REMINDER_SNOOZE_1_MS,
  BACKUP_REMINDER_SNOOZE_2_MS,
  BACKUP_REMINDER_SNOOZE_3_PLUS_MS,
  BACKUP_REMINDER_STORAGE_FALLBACK_BYTES,
  backupReminderService,
  checkStorageHeadroom,
  computeBackupReminderStatus,
  resolveQuotaNeededBytes,
  resolveSnoozeDelayMs,
} from '../services/backup/backupReminderService';

function check(name: string, actual: unknown, expected: unknown): void {
  if (actual !== expected) {
    throw new Error(`${name}: expected ${String(expected)}, got ${String(actual)}`);
  }
  console.log(`[✓ PASS] ${name}`);
}

const DAY = 24 * 60 * 60 * 1000;
const CADENCE = 7 * DAY;
const NOW = 1_700_000_000_000;

function statusFor(input: {
  localMs?: number | null;
  sheetsMs?: number | null;
  snoozeCount?: number;
  snoozedAtMs?: number | null;
  cadenceMs?: number;
  nowMs?: number;
}) {
  return computeBackupReminderStatus({
    localExportedAtMs: input.localMs ?? null,
    sheetsBackedUpAtMs: input.sheetsMs ?? null,
    snoozeCount: input.snoozeCount ?? 0,
    snoozedAtMs: input.snoozedAtMs ?? null,
    cadenceMs: input.cadenceMs ?? CADENCE,
    nowMs: input.nowMs ?? NOW,
    lastExportError: null,
  });
}

async function runBackupReminderTests() {
  console.log('================================================================');
  console.log('      DUKANDAR BY BANI — BACKUP REMINDER TEST SUITE              ');
  console.log('================================================================\n');

  // 1. Never backed up — due, visible, not persistent.
  const never = statusFor({});
  check('Test 1: never backed up is due', never.due, true);
  check('Test 2: never backed up is visible', never.visible, true);
  check('Test 3: never backed up is not persistent', never.persistent, false);
  check('Test 4: never backed up has no last-backup timestamp', never.lastBackedUpAtMs, null);

  // 2. Recent local export — not due.
  check('Test 5: local export 1 day ago is not due', statusFor({ localMs: NOW - 1 * DAY }).due, false);

  // 3. Boundary: exactly at the cadence — due.
  check('Test 6: local export exactly 7 days ago is due', statusFor({ localMs: NOW - 7 * DAY }).due, true);

  // 4. Just inside the cadence — not due.
  check('Test 7: local export 6d23h ago is not due', statusFor({ localMs: NOW - 7 * DAY + 60 * 60 * 1000 }).due, false);

  // 5. A fresh Sheets backup counts as backed up (newer of the two wins).
  const sheetsCounts = statusFor({ localMs: NOW - 10 * DAY, sheetsMs: NOW - 1 * DAY });
  check('Test 8: fresh Sheets backup silences the reminder', sheetsCounts.due, false);
  check('Test 9: last-backed-up is the Sheets timestamp', sheetsCounts.lastBackedUpAtMs, NOW - 1 * DAY);

  // 6. Newer of the two: a fresh local export beats an old Sheets backup.
  const localNewer = statusFor({ localMs: NOW - 1 * DAY, sheetsMs: NOW - 10 * DAY });
  check('Test 10: last-backed-up is the local timestamp when newer', localNewer.lastBackedUpAtMs, NOW - 1 * DAY);

  // 7. Future timestamp (clock skew) — not due, never negative.
  check('Test 11: future local timestamp is not due', statusFor({ localMs: NOW + 60_000 }).due, false);

  // 8. Snooze: inside the window the banner hides but the reminder stays due.
  const snoozed = statusFor({ snoozeCount: 1, snoozedAtMs: NOW - 1 * 60 * 60 * 1000 });
  check('Test 12: snoozed reminder is still due', snoozed.due, true);
  check('Test 13: snoozed reminder is hidden inside the window', snoozed.visible, false);
  check('Test 14: first snooze hides for 24h', snoozed.snoozedUntilMs, NOW - 1 * 60 * 60 * 1000 + 24 * 60 * 60 * 1000);

  // 9. Snooze window elapsed — visible again, not persistent yet.
  const afterSnooze1 = statusFor({ snoozeCount: 1, snoozedAtMs: NOW - 25 * 60 * 60 * 1000 });
  check('Test 15: banner reappears after the first snooze window', afterSnooze1.visible, true);
  check('Test 16: not persistent after one snooze', afterSnooze1.persistent, false);
  const afterSnooze2 = statusFor({ snoozeCount: 2, snoozedAtMs: NOW - 25 * 60 * 60 * 1000 });
  check('Test 17: banner reappears after the second snooze window', afterSnooze2.visible, true);
  check('Test 18: not persistent after two snoozes', afterSnooze2.persistent, false);

  // 10. Third snooze: 12h window, then a persistent strip.
  const inSnooze3 = statusFor({ snoozeCount: 3, snoozedAtMs: NOW - 1 * 60 * 60 * 1000 });
  check('Test 19: third snooze still hides inside its 12h window', inSnooze3.visible, false);
  check('Test 20: persistent flag is set after three snoozes', inSnooze3.persistent, true);
  const afterSnooze3 = statusFor({ snoozeCount: 3, snoozedAtMs: NOW - 13 * 60 * 60 * 1000 });
  check('Test 21: persistent strip shows after the third snooze window', afterSnooze3.visible, true);
  check('Test 22: persistent strip stays persistent', afterSnooze3.persistent, true);

  // 11. Snooze delay resolution.
  check('Test 23: no snooze means no delay', resolveSnoozeDelayMs(0), 0);
  check('Test 24: first snooze lasts 24h', resolveSnoozeDelayMs(1), BACKUP_REMINDER_SNOOZE_1_MS);
  check('Test 25: second snooze lasts 24h', resolveSnoozeDelayMs(2), BACKUP_REMINDER_SNOOZE_2_MS);
  check('Test 26: third snooze lasts 12h', resolveSnoozeDelayMs(3), BACKUP_REMINDER_SNOOZE_3_PLUS_MS);
  check('Test 27: later snoozes stay at 12h', resolveSnoozeDelayMs(5), BACKUP_REMINDER_SNOOZE_3_PLUS_MS);

  // 12. Quota math.
  check('Test 28: needed bytes are 2x the last snapshot size', resolveQuotaNeededBytes(10 * 1024 * 1024), 20 * 1024 * 1024);
  check('Test 29: no prior snapshot falls back to 50 MB', resolveQuotaNeededBytes(null), BACKUP_REMINDER_STORAGE_FALLBACK_BYTES);
  check('Test 30: zero prior size falls back to 50 MB', resolveQuotaNeededBytes(0), BACKUP_REMINDER_STORAGE_FALLBACK_BYTES);
  const roomy = checkStorageHeadroom(100 * 1024 * 1024, 200 * 1024 * 1024, 20 * 1024 * 1024);
  check('Test 31: enough headroom does not block', roomy.tooLow, false);
  check('Test 32: headroom reports available bytes', roomy.availableBytes, 100 * 1024 * 1024);
  const full = checkStorageHeadroom(190 * 1024 * 1024, 200 * 1024 * 1024, 20 * 1024 * 1024);
  check('Test 33: too little headroom blocks', full.tooLow, true);
  check('Test 34: blocked warning names available bytes', full.availableBytes, 10 * 1024 * 1024);
  const unknown = checkStorageHeadroom(undefined, undefined, 20 * 1024 * 1024);
  check('Test 35: unknown quota does not block the export', unknown.tooLow, false);
  check('Test 36: unknown quota reports no available figure', unknown.availableBytes, null);

  // 13. The production default is the documented 7-day cadence.
  check('Test 37: default cadence is 7 days', BACKUP_REMINDER_DEFAULT_CADENCE_DAYS, 7);

  // 14. Persistence: settings default, save, and invalid values fall back.
  const bid = 'br-test-1';
  const defaultSettings = await backupReminderService.getBackupReminderSettings(bid);
  check('Test 38: settings default to a 7-day cadence', defaultSettings.cadenceDays, 7);
  await backupReminderService.saveBackupReminderSettings(bid, { cadenceDays: 3 });
  check('Test 39: saved cadence reads back', (await backupReminderService.getBackupReminderSettings(bid)).cadenceDays, 3);
  await backupReminderService.saveBackupReminderSettings(bid, { cadenceDays: 0 });
  check('Test 40: an invalid saved cadence falls back to 7 days', (await backupReminderService.getBackupReminderSettings(bid)).cadenceDays, 7);
  await backupReminderService.saveBackupReminderSettings(bid, { cadenceDays: 7 });

  // 15. Persistence: a recorded export silences the reminder and resets snooze.
  await backupReminderService.saveBackupReminderState(bid, {
    snoozeCount: 3,
    snoozedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    lastExportError: null,
    lastExportFailedAt: null,
  });
  await backupReminderService.recordSuccessfulLocalExport(bid, {
    businessId: bid,
    exportedAt: new Date().toISOString(),
    totalRecords: 42,
    sizeBytes: 13700,
    checksum: 'sha256:test',
  });
  const afterExport = await backupReminderService.getBackupReminderStatus(bid);
  check('Test 41: recorded export silences the reminder', afterExport.due, false);
  check('Test 42: successful export resets the snooze count', afterExport.snoozeCount, 0);
  const savedRecord = await backupReminderService.getLocalBackupRecord(bid);
  check('Test 43: local export record is stored', savedRecord?.totalRecords, 42);
  check('Test 44: local export record carries the checksum', savedRecord?.checksum, 'sha256:test');

  // 16. Persistence: a fabricated VERIFIED Sheets backup counts; removing
  // it brings the reminder back.
  await db.appSettings.put({
    key: `last_backup_${bid}`,
    value: {
      backupId: 'bk-1',
      businessId: bid,
      spreadsheetId: 'sheet-1',
      spreadsheetUrl: '',
      uploadedAt: new Date().toISOString(),
      status: 'VERIFIED',
      totalRecords: 42,
      sizeBytes: 13700,
      checksum: 'sha256:test',
      recordCounts: {},
    },
  });
  // Age the local export past the cadence so only the Sheets copy counts.
  await db.appSettings.put({
    key: `local_backup_${bid}`,
    value: {
      businessId: bid,
      exportedAt: new Date(Date.now() - 10 * DAY).toISOString(),
      totalRecords: 42,
      sizeBytes: 13700,
      checksum: 'sha256:test',
    },
  });
  const withSheets = await backupReminderService.getBackupReminderStatus(bid);
  check('Test 45: fresh Sheets backup silences the reminder (persisted)', withSheets.due, false);
  await db.appSettings.delete(`last_backup_${bid}`);
  const withoutSheets = await backupReminderService.getBackupReminderStatus(bid);
  check('Test 46: without the Sheets copy the reminder is due again', withoutSheets.due, true);

  // 17. Persistence: snooze increments and hides the banner in-window.
  const bid2 = 'br-test-2';
  const s1 = await backupReminderService.snoozeBackupReminder(bid2);
  check('Test 47: first snooze sets count to 1', s1.snoozeCount, 1);
  check('Test 48: first snooze records a timestamp', typeof s1.snoozedAt, 'string');
  const s2 = await backupReminderService.snoozeBackupReminder(bid2);
  check('Test 49: second snooze sets count to 2', s2.snoozeCount, 2);
  const snoozedStatus = await backupReminderService.getBackupReminderStatus(bid2);
  check('Test 50: snoozed banner is hidden in-window (persisted)', snoozedStatus.visible, false);

  // 18. A failed export records the error instead of resetting the clock.
  const failed = await backupReminderService.exportLocalBackup('br-test-missing', 'No Such Business');
  check('Test 51: export for a missing business fails', failed.ok, false);
  const failedState = await backupReminderService.getBackupReminderState('br-test-missing');
  check('Test 52: failed export records an error for the banner', typeof failedState.lastExportError, 'string');

  console.log('\n================================================================');
  console.log('ALL 52 BACKUP REMINDER TESTS PASSED SUCCESSFULLY!                ');
  console.log('================================================================\n');
}

runBackupReminderTests().catch((err) => {
  console.error('FATAL BACKUP REMINDER TEST FAILURE:', err);
  process.exit(1);
});
