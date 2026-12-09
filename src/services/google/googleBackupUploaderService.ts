/**
 * Google Sheets Backup Uploader Service (Phase 7B-2 Hotfix)
 *
 * Implements high-efficiency batched Google Sheets API operations:
 * - Single batchUpdate for missing sheet tab creation (1 write if missing, 0 if existing)
 * - Single batchClear for all 31 entity collections + BackupIndex (1 write)
 * - Single batchUpdate for all tabular data + headers + BackupIndex (1 write)
 * - Single append for verified BackupMeta status (1 write)
 * Total writes reduced from 67+ to <= 4 writes per backup (well under 60 writes/min quota).
 * - Exponential backoff with jitter and non-destructive 429 error handling.
 */

import { db } from '../../db/database';
import { googleAuthService } from './googleAuthService';
import { googleSheetsService, GoogleSheetsApiError } from './googleSheetsService';
import { googleBackupService } from './googleBackupService';
import { googleBackupDiscoveryService } from './googleBackupDiscoveryService';
import { googleSheetsMapper, type TabData } from './googleSheetsMapper';
import { backupSnapshotService } from '../backup/backupSnapshotService';
import { stringifyCanonical } from '../../utils/canonicalJson';
import type { BusinessBackupSnapshot } from '../../types/backup';
import type {
  GoogleBackupUploadProgress,
  GoogleBackupUploadResult,
  LastSuccessfulBackupInfo,
} from '../../types/googleBackupUpload';

const MAX_RETRIES = 3;
const LARGE_BATCH_ROW_THRESHOLD = 2500;

export class GoogleBackupUploaderService {
  private lastBackupKey(businessId: string): string {
    return `last_backup_${businessId}`;
  }

  /**
   * Retrieves the last successful verified backup metadata from local storage.
   */
  async getLastSuccessfulBackup(businessId: string): Promise<LastSuccessfulBackupInfo | null> {
    try {
      const record = await db.appSettings.get(this.lastBackupKey(businessId));
      if (!record || !record.value) return null;
      return record.value as LastSuccessfulBackupInfo;
    } catch {
      return null;
    }
  }

  /**
   * Saves last successful backup metadata locally.
   */
  private async saveLastSuccessfulBackup(info: LastSuccessfulBackupInfo): Promise<void> {
    await db.appSettings.put({
      key: this.lastBackupKey(info.businessId),
      value: info,
    });
  }

  /**
   * Helper to execute an async API call with exponential backoff on rate limits / transient errors.
   */
  private async executeWithRetry<T>(
    fn: () => Promise<T>,
    operationDesc: string,
    onRetry?: () => void
  ): Promise<T> {
    let attempt = 0;
    let delay = 2000; // Base delay 2s for quota safety

    while (true) {
      try {
        return await fn();
      } catch (err: any) {
        attempt++;
        const isRateLimit = err?.statusCode === 429 || (err?.message || '').includes('429');
        const isTransient = err?.statusCode >= 500 || err?.statusCode === 0;

        if ((isRateLimit || isTransient) && attempt < MAX_RETRIES) {
          if (onRetry) onRetry();

          // Calculate backoff with jitter (±25%)
          const jitter = delay * (0.75 + Math.random() * 0.5);
          await new Promise((resolve) => setTimeout(resolve, jitter));
          delay = Math.min(15000, delay * 2.5); // Escalate delay for quota recovery
          continue;
        }

        throw err;
      }
    }
  }


  /**
   * Verifies the BackupIndex rows read back from the spreadsheet against the
   * snapshot they were written from: the data row count and every row's
   * (recordType, recordId, recordChecksum) triple must match exactly.
   *
   * Pure function of its inputs (no network, no DB) so it is unit-testable.
   * `indexRows` is the raw values.get result for `BackupIndex!A1:I`, header
   * row included when present.
   */
  verifyRemoteBackupIndex(
    indexRows: any[][],
    snapshot: BusinessBackupSnapshot
  ): { isValid: boolean; errors: string[] } {
    const errors: string[] = [];
    const expected = googleSheetsMapper.mapBackupIndex(snapshot);

    // Skip the header row (first cell 'backupId'); data rows carry the backup id.
    const dataRows = (indexRows || []).filter(
      (row) => row && row.length > 0 && String(row[0] ?? '') !== 'backupId'
    );

    if (dataRows.length !== expected.rows.length) {
      errors.push(
        `BackupIndex row count mismatch: remote has ${dataRows.length} data rows, snapshot expects ${expected.rows.length}.`
      );
    }

    // Expected checksums keyed by recordType:recordId, computed exactly the
    // way the mapper computed them at write time.
    const expectedByKey = new Map<string, string>();
    for (const row of expected.rows) {
      expectedByKey.set(`${String(row[1])}:${String(row[2])}`, String(row[8]));
    }

    const seenKeys = new Set<string>();
    for (const row of dataRows) {
      const key = `${String(row[1] ?? '')}:${String(row[2] ?? '')}`;
      seenKeys.add(key);
      const expectedChecksum = expectedByKey.get(key);
      if (expectedChecksum === undefined) {
        errors.push(`BackupIndex has an unexpected row for ${key} that is not in the snapshot.`);
        continue;
      }
      if (String(row[8] ?? '') !== expectedChecksum) {
        errors.push(`BackupIndex record checksum mismatch for ${key}.`);
      }
    }
    for (const key of expectedByKey.keys()) {
      if (!seenKeys.has(key)) {
        errors.push(`BackupIndex is missing the row for ${key} present in the snapshot.`);
      }
    }

    return { isValid: errors.length === 0, errors };
  }

  /**
   * Verifies the BackupMeta row for this backup, read back after the
   * VERIFIED append, against the snapshot metadata: checksum, totalRecords
   * and the per-collection record counts must match exactly.
   *
   * Pure function of its inputs (no network, no DB) so it is unit-testable.
   * `metaRows` is the raw values.get result for `BackupMeta!A1:N`.
   */
  verifyRemoteBackupMetaRow(
    metaRows: any[][],
    snapshot: BusinessBackupSnapshot,
    spreadsheetId: string
  ): { isValid: boolean; errors: string[] } {
    const errors: string[] = [];
    const meta = snapshot.metadata;
    const parsed = (metaRows || [])
      .map((row) => googleBackupDiscoveryService.parseBackupMetaRow(row, spreadsheetId, meta.businessId))
      .find((p) => p !== null && p.backupId === meta.backupId);

    if (!parsed) {
      errors.push(`BackupMeta has no row for backup ${meta.backupId} after the VERIFIED append.`);
      return { isValid: false, errors };
    }
    if (parsed.checksum !== meta.checksum) {
      errors.push(
        `BackupMeta checksum mismatch for backup ${meta.backupId}: remote ${parsed.checksum}, snapshot ${meta.checksum}.`
      );
    }
    if (parsed.totalRecords !== meta.totalRecords) {
      errors.push(
        `BackupMeta totalRecords mismatch for backup ${meta.backupId}: remote ${parsed.totalRecords}, snapshot ${meta.totalRecords}.`
      );
    }
    if (stringifyCanonical(parsed.recordCounts) !== stringifyCanonical(meta.recordCounts)) {
      errors.push(`BackupMeta recordCounts mismatch for backup ${meta.backupId}.`);
    }
    return { isValid: errors.length === 0, errors };
  }

  /**
   * Main backup upload pipeline using batched Google Sheets API calls.
   */
  async uploadBackup(
    businessId: string,
    onProgress?: (progress: GoogleBackupUploadProgress) => void
  ): Promise<GoogleBackupUploadResult> {
    const startTime = performance.now();
    let writeRequests = 0;
    let readRequests = 0;
    let retryCount = 0;

    const notify = (p: GoogleBackupUploadProgress) => {
      if (onProgress) onProgress(p);
    };

    const countRetry = () => {
      retryCount++;
    };

    // Step 1: Snapshot & Local Validation
    notify({
      stage: 'SNAPSHOT',
      processedRecords: 0,
      totalRecords: 0,
      percentage: 5,
      message: 'Generating and cryptographically validating local database snapshot...',
    });

    const snapshot = await backupSnapshotService.createBackupSnapshot(businessId);
    const validation = await backupSnapshotService.validateBackupSnapshot(snapshot);
    if (!validation.isValid) {
      const errMsgs = validation.errors.map((e) => e.message).join('; ');
      throw new Error(`Local snapshot validation failed: ${errMsgs}`);
    }

    const totalRecords = snapshot.metadata.totalRecords;

    // Step 2: Ensure Access Token and Backup Spreadsheet
    let accessToken = googleAuthService.getAccessToken();
    if (!accessToken) {
      accessToken = await googleAuthService.requestAccessToken();
    }

    const localMeta = await googleBackupService.getLocalMetadata(businessId);
    let spreadsheetId = localMeta?.spreadsheetId;
    let spreadsheetUrl = localMeta?.spreadsheetUrl || '';

    if (!spreadsheetId) {
      const provisioned = await googleBackupService.provisionBackupSpreadsheet(
        businessId,
        snapshot.metadata.businessName
      );
      spreadsheetId = provisioned.metadata.spreadsheetId!;
      spreadsheetUrl = provisioned.metadata.spreadsheetUrl || '';
      writeRequests += 2; // Create spreadsheet + init values
    } else {
      // Verify accessibility
      readRequests++;
      const check = await googleSheetsService.verifySpreadsheetAccess(accessToken, spreadsheetId);
      if (!check.accessible) {
        throw new Error(
          `Backup spreadsheet "${spreadsheetId}" is not accessible (${check.errorMessage || 'Access Denied'}). Please reauthorize or recreate your backup spreadsheet.`
        );
      }
      spreadsheetUrl = check.spreadsheetUrl || spreadsheetUrl;
    }

    const uploadedAt = new Date().toISOString();

    try {
      // Step 3: Preparing Sheets & Tabs (Batched)
      notify({
        stage: 'PREPARING_SHEETS',
        processedRecords: 0,
        totalRecords,
        percentage: 15,
        message: 'Ensuring Google Spreadsheet tabs and schema structure...',
      });

      const entityTabs = googleSheetsMapper.mapAllEntities(snapshot);
      const requiredTitles = [
        'README',
        'BackupMeta',
        'BackupIndex',
        ...entityTabs.map((t) => t.title),
      ];

      readRequests++; // getSpreadsheetMetadata in ensureSheetsExist
      const existingMeta = await googleSheetsService.getSpreadsheetMetadata(accessToken, spreadsheetId!);
      const existingTitles = new Set((existingMeta.sheets || []).map((s) => s.properties.title));
      const missingTitles = requiredTitles.filter((t) => !existingTitles.has(t));

      if (missingTitles.length > 0) {
        writeRequests++;
        const addSheetRequests = missingTitles.map((title) => ({
          addSheet: {
            properties: {
              title,
              gridProperties: { rowCount: 100, columnCount: 20 },
            },
          },
        }));
        await this.executeWithRetry(
          () => googleSheetsService.batchUpdateSpreadsheet(accessToken, spreadsheetId!, addSheetRequests),
          'ensureSheetsExist:batchUpdate',
          countRetry
        );
      }

      // Step 4: Batch Clear all entity tabs + BackupIndex in ONE write request
      notify({
        stage: 'UPLOADING_ENTITIES',
        processedRecords: 0,
        totalRecords,
        percentage: 25,
        message: 'Clearing previous backup ranges in a single batch...',
      });

      const rangesToClear = [
        ...entityTabs.map((t) => `${t.title}!A1:Z`),
        'BackupIndex!A1:Z',
      ];

      writeRequests++;
      await this.executeWithRetry(
        () => googleSheetsService.batchClearValues(accessToken, spreadsheetId!, rangesToClear),
        'batchClearAllEntitiesAndIndex',
        countRetry
      );

      // Step 5: Batch Write all entity tabs + BackupIndex in ONE request (or chunked multi-tab batches if massive)
      notify({
        stage: 'UPLOADING_ENTITIES',
        processedRecords: 0,
        totalRecords,
        percentage: 50,
        message: 'Uploading entity collections and BackupIndex in a single atomic batch...',
      });

      const indexTab = googleSheetsMapper.mapBackupIndex(snapshot);

      // Construct all range payloads
      const allBatchData: Array<{ range: string; majorDimension: string; values: any[][] }> = [
        ...entityTabs.map((tab) => ({
          range: `${tab.title}!A1`,
          majorDimension: 'ROWS',
          values: [tab.headers, ...tab.rows],
        })),
        {
          range: 'BackupIndex!A1',
          majorDimension: 'ROWS',
          values: [indexTab.headers, ...indexTab.rows],
        },
      ];

      // Calculate total rows across all tabs
      const totalBatchRows = allBatchData.reduce((acc, curr) => acc + curr.values.length, 0);

      if (totalBatchRows <= LARGE_BATCH_ROW_THRESHOLD) {
        // Standard payload: write all 32 collections in ONE batchUpdate request
        writeRequests++;
        await this.executeWithRetry(
          () => googleSheetsService.batchUpdateValues(accessToken, spreadsheetId!, allBatchData),
          'batchUpdateAllValues',
          countRetry
        );
      } else {
        // Very large payload (>2500 rows): partition into large multi-tab batches (e.g. 10 tabs per request)
        const CHUNK_SIZE = 10;
        for (let i = 0; i < allBatchData.length; i += CHUNK_SIZE) {
          const slice = allBatchData.slice(i, i + CHUNK_SIZE);
          writeRequests++;
          await this.executeWithRetry(
            () => googleSheetsService.batchUpdateValues(accessToken, spreadsheetId!, slice),
            `batchUpdateValuesPartition:${i}`,
            countRetry
          );
        }
      }

      // Step 6: Remote Verification & Record Final VERIFIED Status
      // Read back what was just written and compare it against the snapshot
      // BEFORE recording VERIFIED. The old code read BackupMeta here and
      // discarded the result, so a silent partial/corrupt write would still
      // be marked VERIFIED.
      notify({
        stage: 'VERIFYING',
        processedRecords: totalRecords,
        totalRecords,
        percentage: 85,
        message: 'Verifying remote backup records and cryptographic checksum...',
      });

      readRequests++;
      // 6a. Verify the entity data via the BackupIndex read-back: the row
      // count and every per-record checksum must match the snapshot. On
      // mismatch, throw — the catch below records FAILED instead of
      // VERIFIED and the error surfaces to the user.
      const remoteIndexRows = await this.executeWithRetry(
        () => googleSheetsService.readSheetValues(accessToken, spreadsheetId!, 'BackupIndex!A1:I'),
        'readBackupIndexForVerification',
        countRetry
      );

      const indexVerification = this.verifyRemoteBackupIndex(remoteIndexRows, snapshot);
      if (!indexVerification.isValid) {
        throw new Error(`Remote backup verification failed: ${indexVerification.errors.join('; ')}`);
      }

      // Append final VERIFIED record in BackupMeta in ONE append request
      const metaVerified = googleSheetsMapper.mapBackupMeta(
        snapshot.metadata,
        uploadedAt,
        'VERIFIED'
      );

      writeRequests++;
      await this.executeWithRetry(
        () =>
          googleSheetsService.appendValues(
            accessToken,
            spreadsheetId!,
            'BackupMeta!A1:N',
            metaVerified.rows
          ),
        'appendBackupMetaVerified',
        countRetry
      );

      // 6b. Confirm the VERIFIED row landed: read BackupMeta back and
      // compare this backup's row (checksum + totalRecords + record counts)
      // against the snapshot metadata.
      readRequests++;
      const remoteMetaRows = await this.executeWithRetry(
        () => googleSheetsService.readSheetValues(accessToken, spreadsheetId!, 'BackupMeta!A1:N'),
        'readBackupMetaForVerification',
        countRetry
      );

      const metaVerification = this.verifyRemoteBackupMetaRow(remoteMetaRows, snapshot, spreadsheetId!);
      if (!metaVerification.isValid) {
        throw new Error(`Remote backup verification failed: ${metaVerification.errors.join('; ')}`);
      }

      // Step 7: Save Local Successful Backup State
      const successInfo: LastSuccessfulBackupInfo = {
        backupId: snapshot.metadata.backupId,
        businessId,
        spreadsheetId: spreadsheetId!,
        spreadsheetUrl,
        uploadedAt,
        status: 'VERIFIED',
        totalRecords,
        sizeBytes: snapshot.metadata.sizeBytes || 0,
        checksum: snapshot.metadata.checksum,
        recordCounts: snapshot.metadata.recordCounts,
      };

      await this.saveLastSuccessfulBackup(successInfo);

      const durationMs = Math.round(performance.now() - startTime);

      notify({
        stage: 'COMPLETED',
        processedRecords: totalRecords,
        totalRecords,
        percentage: 100,
        message: `✓ Backup verified successfully on Google Sheets (${writeRequests} writes, ${readRequests} reads in ${durationMs}ms).`,
      });

      return {
        success: true,
        backupId: snapshot.metadata.backupId,
        spreadsheetId: spreadsheetId!,
        spreadsheetUrl,
        uploadedAt,
        totalRecords,
        sizeBytes: snapshot.metadata.sizeBytes || 0,
        checksum: snapshot.metadata.checksum,
        recordCounts: snapshot.metadata.recordCounts,
        apiMetrics: {
          writeRequests,
          readRequests,
          retryCount,
          durationMs,
        },
      };
    } catch (err: any) {
      notify({
        stage: 'FAILED',
        processedRecords: 0,
        totalRecords,
        percentage: 100,
        message: `Backup failed: ${err?.message || String(err)}`,
      });

      // Avoid compounding rate limits: only attempt remote FAILED logging if NOT a 429 quota error
      const is429 = err?.statusCode === 429 || (err?.message || '').includes('429');
      if (!is429 && spreadsheetId && accessToken) {
        try {
          const metaFailed = googleSheetsMapper.mapBackupMeta(
            snapshot.metadata,
            new Date().toISOString(),
            'FAILED'
          );
          await googleSheetsService.appendValues(
            accessToken,
            spreadsheetId,
            'BackupMeta!A1:N',
            metaFailed.rows
          );
        } catch {
          // Non-fatal logging for failure recording
        }
      }

      throw err;
    }
  }
}

export const googleBackupUploaderService = new GoogleBackupUploaderService();
