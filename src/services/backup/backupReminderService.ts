/**
 * Backup reminder (Gap 6): single-device mitigation.
 *
 * Dukandar's IndexedDB is the single source of truth — everything lives on
 * one device, in one browser profile. The Google Sheets backup is the
 * off-device copy, but it only exists if the shopkeeper configures a Google
 * Cloud OAuth client. This module is the mitigation for the shopkeeper who
 * never configures Google: it records every local export, and reminds the
 * shopkeeper — on app open — when no copy (local export OR Sheets backup)
 * is recent.
 *
 * Policy (approved for Gap 6):
 *  - "Backed up" is the NEWER of the two timestamps — the last local export
 *    and the last successful Sheets backup. A fresh Sheets backup silences
 *    the reminder just like a fresh local export does.
 *  - Cadence defaults to 7 days, per business, changeable in Settings.
 *  - Dismissing the reminder is a SNOOZE, not a dismissal: 24h, 24h, then
 *    12h — and after the third snooze the banner becomes a persistent strip
 *    that still carries the one-tap Export button. The snooze count lives in
 *    appSettings, so reloading the page does not reset it.
 *  - A successful export RESETS the snooze count, so a stale count never
 *    escalates a fresh cycle.
 *  - "Exported" honestly means "the download was triggered": the page
 *    cannot observe whether the browser actually finished writing the file,
 *    and this module does not pretend otherwise.
 *
 * Deliberately NOT done here: no silent auto-export (a PWA cannot write a
 * file off-device without the user present, and the Origin Private File
 * System would keep the copy on the same device — the exact risk this gap
 * is about), no cloud upload, no notifications, no background sync.
 *
 * All timing decisions go through the pure helpers below so they are
 * unit-testable without a browser. The Dashboard mounts on app open (it is
 * the landing tab), so the banner's mount-time check IS the app-open check;
 * App.tsx's startup effect runs before the business is loaded, so it cannot
 * know the business id to check for.
 */
import { db } from '../../db/database';
import { backupSnapshotService } from './backupSnapshotService';
import { googleBackupUploaderService } from '../google/googleBackupUploaderService';
import { storagePersistenceService } from '../storagePersistenceService';

// Default: remind when no backup (local export or Sheets backup) is newer
// than 7 days.
export const BACKUP_REMINDER_DEFAULT_CADENCE_DAYS = 7;
export const BACKUP_REMINDER_CADENCE_MS = BACKUP_REMINDER_DEFAULT_CADENCE_DAYS * 24 * 60 * 60 * 1000;
// Snooze durations: 1st snooze 24h, 2nd snooze 24h, 3rd and later 12h.
export const BACKUP_REMINDER_SNOOZE_1_MS = 24 * 60 * 60 * 1000;
export const BACKUP_REMINDER_SNOOZE_2_MS = 24 * 60 * 60 * 1000;
export const BACKUP_REMINDER_SNOOZE_3_PLUS_MS = 12 * 60 * 60 * 1000;
// After this many snoozes the banner stops being dismissible.
export const BACKUP_REMINDER_PERSISTENT_AFTER_SNOOZES = 3;
// Storage check margin when no prior export exists to size against.
export const BACKUP_REMINDER_STORAGE_FALLBACK_BYTES = 50 * 1024 * 1024;

export interface LocalBackupRecord {
  businessId: string;
  /** ISO timestamp of when the download was triggered. */
  exportedAt: string;
  totalRecords: number;
  sizeBytes: number;
  checksum: string;
}

export interface BackupReminderState {
  snoozeCount: number;
  /** ISO timestamp of the last snooze, or null if never snoozed. */
  snoozedAt: string | null;
  lastExportError: string | null;
  lastExportFailedAt: string | null;
}

export interface BackupReminderSettings {
  cadenceDays: number;
}

export interface BackupReminderStatus {
  /** True when no backup (local or Sheets) is within the cadence. */
  due: boolean;
  /** True when the banner should currently be shown (due and not snoozed). */
  visible: boolean;
  /** True once the snooze count has hit the persistent threshold. */
  persistent: boolean;
  /** Newer of the two backup timestamps, or null when neither exists. */
  lastBackedUpAtMs: number | null;
  lastLocalExportAtMs: number | null;
  lastSheetsBackupAtMs: number | null;
  snoozeCount: number;
  /** When the current snooze window ends, or null when not snoozed. */
  snoozedUntilMs: number | null;
  lastExportError: string | null;
  cadenceDays: number;
}

export type ExportLocalBackupResult =
  | { ok: true; record: LocalBackupRecord }
  | { ok: false; error: string }
  | {
      ok: false;
      quotaBlocked: true;
      neededBytes: number;
      availableBytes: number | null;
      usageBytes?: number;
      quotaBytes?: number;
    };

function localBackupKey(businessId: string): string {
  return `local_backup_${businessId}`;
}

function reminderStateKey(businessId: string): string {
  return `backup_reminder_${businessId}`;
}

function reminderSettingsKey(businessId: string): string {
  return `backup_reminder_settings_${businessId}`;
}

function defaultReminderState(): BackupReminderState {
  return { snoozeCount: 0, snoozedAt: null, lastExportError: null, lastExportFailedAt: null };
}

/**
 * How long a snooze lasts, given how many snoozes have been taken so far.
 * The count passed in is the count AFTER the latest snooze.
 */
export function resolveSnoozeDelayMs(snoozeCount: number): number {
  if (snoozeCount <= 0) return 0;
  if (snoozeCount === 1) return BACKUP_REMINDER_SNOOZE_1_MS;
  if (snoozeCount === 2) return BACKUP_REMINDER_SNOOZE_2_MS;
  return BACKUP_REMINDER_SNOOZE_3_PLUS_MS;
}

/**
 * How much free storage an export needs: twice the last snapshot's size,
 * or 50 MB when no prior export exists to size against.
 */
export function resolveQuotaNeededBytes(lastSnapshotSizeBytes: number | null): number {
  if (lastSnapshotSizeBytes !== null && lastSnapshotSizeBytes > 0) {
    return lastSnapshotSizeBytes * 2;
  }
  return BACKUP_REMINDER_STORAGE_FALLBACK_BYTES;
}

/**
 * Whether the device is too full to export. Returns the available bytes
 * alongside so the warning can name both numbers. When the browser does not
 * report usage/quota, the check cannot run — it does not block the export.
 */
export function checkStorageHeadroom(
  usageBytes: number | undefined,
  quotaBytes: number | undefined,
  neededBytes: number,
): { tooLow: boolean; availableBytes: number | null } {
  if (usageBytes === undefined || quotaBytes === undefined) {
    return { tooLow: false, availableBytes: null };
  }
  const availableBytes = quotaBytes - usageBytes;
  return { tooLow: availableBytes < neededBytes, availableBytes };
}

/**
 * The reminder decision, as a pure function of its inputs.
 *
 * "Backed up" is the NEWER of the two timestamps — the last local export
 * and the last successful Sheets backup — so a fresh Sheets backup silences
 * the reminder just like a fresh local export does.
 */
export function computeBackupReminderStatus(input: {
  localExportedAtMs: number | null;
  sheetsBackedUpAtMs: number | null;
  snoozeCount: number;
  snoozedAtMs: number | null;
  cadenceMs: number;
  nowMs: number;
  lastExportError: string | null;
}): BackupReminderStatus {
  const { localExportedAtMs, sheetsBackedUpAtMs, snoozeCount, snoozedAtMs, cadenceMs, nowMs, lastExportError } = input;
  const lastBackedUpAtMs =
    localExportedAtMs === null
      ? sheetsBackedUpAtMs
      : sheetsBackedUpAtMs === null
        ? localExportedAtMs
        : Math.max(localExportedAtMs, sheetsBackedUpAtMs);
  const cadenceDays = Math.max(1, Math.round(cadenceMs / (24 * 60 * 60 * 1000)));
  const persistent = snoozeCount >= BACKUP_REMINDER_PERSISTENT_AFTER_SNOOZES;
  const base = {
    lastBackedUpAtMs,
    lastLocalExportAtMs: localExportedAtMs,
    lastSheetsBackupAtMs: sheetsBackedUpAtMs,
    snoozeCount,
    lastExportError,
    cadenceDays,
  };

  // Never backed up, or the most recent copy is older than the cadence.
  const overdue = lastBackedUpAtMs === null || nowMs - lastBackedUpAtMs >= cadenceMs;
  if (!overdue) {
    return { ...base, due: false, visible: false, persistent: false, snoozedUntilMs: null };
  }

  // Overdue, but inside a snooze window — hidden until the window ends.
  if (snoozedAtMs !== null) {
    const snoozedUntilMs = snoozedAtMs + resolveSnoozeDelayMs(snoozeCount);
    if (nowMs < snoozedUntilMs) {
      return { ...base, due: true, visible: false, persistent, snoozedUntilMs };
    }
    return { ...base, due: true, visible: true, persistent, snoozedUntilMs: null };
  }

  return { ...base, due: true, visible: true, persistent, snoozedUntilMs: null };
}

export const backupReminderService = {
  async getLocalBackupRecord(businessId: string): Promise<LocalBackupRecord | null> {
    try {
      const record = await db.appSettings.get(localBackupKey(businessId));
      if (!record || !record.value) return null;
      return record.value as LocalBackupRecord;
    } catch {
      return null;
    }
  },

  async getBackupReminderState(businessId: string): Promise<BackupReminderState> {
    try {
      const record = await db.appSettings.get(reminderStateKey(businessId));
      if (!record || !record.value) return defaultReminderState();
      const v = record.value as Partial<BackupReminderState>;
      return {
        snoozeCount: typeof v.snoozeCount === 'number' && v.snoozeCount > 0 ? Math.floor(v.snoozeCount) : 0,
        snoozedAt: typeof v.snoozedAt === 'string' ? v.snoozedAt : null,
        lastExportError: typeof v.lastExportError === 'string' ? v.lastExportError : null,
        lastExportFailedAt: typeof v.lastExportFailedAt === 'string' ? v.lastExportFailedAt : null,
      };
    } catch {
      return defaultReminderState();
    }
  },

  async saveBackupReminderState(businessId: string, state: BackupReminderState): Promise<void> {
    await db.appSettings.put({ key: reminderStateKey(businessId), value: state });
  },

  async getBackupReminderSettings(businessId: string): Promise<BackupReminderSettings> {
    try {
      const record = await db.appSettings.get(reminderSettingsKey(businessId));
      const days = (record?.value as Partial<BackupReminderSettings> | undefined)?.cadenceDays;
      if (typeof days === 'number' && Number.isFinite(days) && days >= 1) {
        return { cadenceDays: Math.floor(days) };
      }
      return { cadenceDays: BACKUP_REMINDER_DEFAULT_CADENCE_DAYS };
    } catch {
      return { cadenceDays: BACKUP_REMINDER_DEFAULT_CADENCE_DAYS };
    }
  },

  async saveBackupReminderSettings(businessId: string, settings: BackupReminderSettings): Promise<void> {
    const cadenceDays =
      typeof settings.cadenceDays === 'number' && Number.isFinite(settings.cadenceDays) && settings.cadenceDays >= 1
        ? Math.floor(settings.cadenceDays)
        : BACKUP_REMINDER_DEFAULT_CADENCE_DAYS;
    await db.appSettings.put({ key: reminderSettingsKey(businessId), value: { cadenceDays } });
  },

  /**
   * Reads both backup timestamps and computes the reminder status. Only a
   * VERIFIED Sheets backup counts — getLastSuccessfulBackup only ever
   * stores VERIFIED records, and the status is re-checked here anyway.
   */
  async getBackupReminderStatus(businessId: string, nowMs: number = Date.now()): Promise<BackupReminderStatus> {
    const [localRecord, sheetsBackup, state, settings] = await Promise.all([
      this.getLocalBackupRecord(businessId),
      googleBackupUploaderService.getLastSuccessfulBackup(businessId),
      this.getBackupReminderState(businessId),
      this.getBackupReminderSettings(businessId),
    ]);
    const localExportedAtMs = localRecord ? Date.parse(localRecord.exportedAt) : null;
    const sheetsBackedUpAtMs =
      sheetsBackup && sheetsBackup.status === 'VERIFIED' ? Date.parse(sheetsBackup.uploadedAt) : null;
    return computeBackupReminderStatus({
      localExportedAtMs: Number.isFinite(localExportedAtMs) ? localExportedAtMs : null,
      sheetsBackedUpAtMs: Number.isFinite(sheetsBackedUpAtMs) ? sheetsBackedUpAtMs : null,
      snoozeCount: state.snoozeCount,
      snoozedAtMs: state.snoozedAt ? Date.parse(state.snoozedAt) : null,
      cadenceMs: settings.cadenceDays * 24 * 60 * 60 * 1000,
      nowMs,
      lastExportError: state.lastExportError,
    });
  },

  /** Dismissing is a snooze: the count grows and the window is recorded. */
  async snoozeBackupReminder(businessId: string, nowMs: number = Date.now()): Promise<BackupReminderState> {
    const state = await this.getBackupReminderState(businessId);
    const next: BackupReminderState = {
      ...state,
      snoozeCount: state.snoozeCount + 1,
      snoozedAt: new Date(nowMs).toISOString(),
    };
    await this.saveBackupReminderState(businessId, next);
    return next;
  },

  /**
   * Records a successful local export and RESETS the snooze count, so a
   * stale count never escalates a fresh cycle.
   */
  async recordSuccessfulLocalExport(businessId: string, record: LocalBackupRecord): Promise<void> {
    await db.appSettings.put({ key: localBackupKey(businessId), value: record });
    await this.saveBackupReminderState(businessId, defaultReminderState());
  },

  /**
   * Runs the existing local-export flow and records it for the reminder:
   * quota check first (2x the last snapshot size, or 50 MB with no prior
   * export), then the full snapshot download, then the timestamp + snooze
   * reset. On failure the error is recorded so the banner can say "Last
   * export failed — try again" instead of silently resetting the clock.
   *
   * "Exported" means the download was triggered — the page cannot observe
   * whether the browser finished writing the file.
   */
  async exportLocalBackup(businessId: string, businessName: string): Promise<ExportLocalBackupResult> {
    try {
      const [localRecord, storage] = await Promise.all([
        this.getLocalBackupRecord(businessId),
        storagePersistenceService.getStorageStatus(),
      ]);
      const neededBytes = resolveQuotaNeededBytes(localRecord?.sizeBytes ?? null);
      const headroom = checkStorageHeadroom(storage.usageBytes, storage.quotaBytes, neededBytes);
      if (headroom.tooLow) {
        return {
          ok: false,
          quotaBlocked: true,
          neededBytes,
          availableBytes: headroom.availableBytes,
          usageBytes: storage.usageBytes,
          quotaBytes: storage.quotaBytes,
        };
      }

      const snapshot = await backupSnapshotService.createBackupSnapshot(businessId);
      const json = JSON.stringify(snapshot, null, 2);
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const downloadAnchor = document.createElement('a');
      downloadAnchor.setAttribute('href', url);
      const safeName = businessName.replace(/[^a-z0-9]+/gi, '-').toLowerCase();
      downloadAnchor.setAttribute(
        'download',
        `dukandar-backup-${safeName}-${new Date().toISOString().slice(0, 10)}.json`,
      );
      document.body.appendChild(downloadAnchor);
      downloadAnchor.click();
      downloadAnchor.remove();
      URL.revokeObjectURL(url);

      const record: LocalBackupRecord = {
        businessId,
        exportedAt: new Date().toISOString(),
        totalRecords: snapshot.metadata.totalRecords,
        sizeBytes: new TextEncoder().encode(json).length,
        checksum: snapshot.metadata.checksum,
      };
      await this.recordSuccessfulLocalExport(businessId, record);
      return { ok: true, record };
    } catch (err: any) {
      const message = err?.message || 'Failed to export backup';
      const state = await this.getBackupReminderState(businessId);
      await this.saveBackupReminderState(businessId, {
        ...state,
        lastExportError: message,
        lastExportFailedAt: new Date().toISOString(),
      });
      return { ok: false, error: message };
    }
  },
};
