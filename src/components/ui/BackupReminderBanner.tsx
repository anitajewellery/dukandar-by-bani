import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Download, X } from 'lucide-react';
import {
  backupReminderService,
  type BackupReminderStatus,
} from '../../services/backup/backupReminderService';
import { formatBytes } from '../../services/storagePersistenceService';
import { formatDateTime } from '../../utils/formatters';
import { useToast } from './Toast';
import { Button } from './Button';

interface BackupReminderBannerProps {
  businessId: string;
  businessName: string;
  /**
   * Compact mode renders a single persistent "Backup overdue" line (SYNC
   * tab) with no dismiss button — it stays until a backup is taken. The
   * full banner (Dashboard) follows the snooze rules.
   */
  compact?: boolean;
}

function daysAgoText(lastBackedUpAtMs: number | null): string {
  if (lastBackedUpAtMs === null) return 'No backup taken yet';
  const days = Math.floor((Date.now() - lastBackedUpAtMs) / (24 * 60 * 60 * 1000));
  if (days <= 0) return 'Last backup was today';
  if (days === 1) return 'Last backup was 1 day ago';
  return `Last backup was ${days} days ago`;
}

/**
 * Backup reminder banner (Gap 6). Checked on mount — the Dashboard mounts
 * on app open, so that check IS the app-open check. The reminder is due
 * when neither a local export nor a Sheets backup is within the cadence;
 * dismissing is a snooze, and after the third snooze the banner becomes a
 * persistent strip that still carries the Export button.
 */
export const BackupReminderBanner: React.FC<BackupReminderBannerProps> = ({
  businessId,
  businessName,
  compact = false,
}) => {
  const { showSuccess, showError } = useToast();
  const [status, setStatus] = useState<BackupReminderStatus | null>(null);
  const [exporting, setExporting] = useState(false);
  const [quotaBlock, setQuotaBlock] = useState<{
    neededBytes: number;
    availableBytes: number | null;
    usageBytes?: number;
    quotaBytes?: number;
  } | null>(null);

  const refresh = useCallback(async () => {
    try {
      setStatus(await backupReminderService.getBackupReminderStatus(businessId));
    } catch (err) {
      console.error('Failed to check backup reminder status', err);
    }
  }, [businessId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const handleExport = async () => {
    if (exporting) return;
    setExporting(true);
    setQuotaBlock(null);
    const res = await backupReminderService.exportLocalBackup(businessId, businessName);
    setExporting(false);
    if (res.ok) {
      showSuccess(
        'Full backup exported — every record type, with integrity checksum. ' +
          'Move the file to Google Drive, a pen drive, or another phone — a backup on this device alone does not protect you.',
      );
      await refresh();
    } else if ('quotaBlocked' in res && res.quotaBlocked) {
      setQuotaBlock({
        neededBytes: res.neededBytes,
        availableBytes: res.availableBytes,
        usageBytes: res.usageBytes,
        quotaBytes: res.quotaBytes,
      });
    } else if ('error' in res) {
      showError(res.error || 'Failed to export backup');
      await refresh();
    }
  };

  const handleSnooze = async () => {
    await backupReminderService.snoozeBackupReminder(businessId);
    await refresh();
  };

  if (!status) return null;

  // Compact (SYNC tab): persistent while due, never dismissible.
  if (compact) {
    if (!status.due) return null;
    return (
      <div className="p-4 bg-amber-50 border border-amber-200 rounded-2xl space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 text-sm font-bold text-amber-900">
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
            <span>Backup overdue — {daysAgoText(status.lastBackedUpAtMs)}. Your data exists only on this device.</span>
          </div>
          <Button variant="primary" size="sm" icon={Download} isLoading={exporting} onClick={handleExport}>
            Export backup now
          </Button>
        </div>
        {quotaBlock && (
          <p className="text-xs text-amber-800 leading-relaxed">
            Storage is nearly full — free space before exporting. Needs about{' '}
            <strong>{formatBytes(quotaBlock.neededBytes)}</strong>,{' '}
            <strong>
              {quotaBlock.availableBytes !== null ? formatBytes(quotaBlock.availableBytes) : 'unknown amount'}
            </strong>{' '}
            available.
          </p>
        )}
      </div>
    );
  }

  // Full banner (Dashboard): follows the snooze rules.
  if (!status.visible) return null;

  const title = status.persistent
    ? 'You have put this off 3 times — your data exists only on this device.'
    : 'Back up your data';
  const body = status.lastExportError
    ? `Last export failed — try again. ${status.lastExportError}`
    : status.lastBackedUpAtMs === null
      ? 'No backup has been taken yet. Your data exists only on this device — export one now and move the file somewhere safe.'
      : `${daysAgoText(status.lastBackedUpAtMs)}. Your data exists only on this device — export one now and move the file somewhere safe.`;

  return (
    <div className="p-5 bg-amber-50 border border-amber-200 rounded-3xl shadow-xs space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-2xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-600 shrink-0">
            <AlertTriangle className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-base font-bold text-amber-950">{title}</h2>
            <p className="text-xs text-amber-800 mt-0.5 leading-relaxed">{body}</p>
            {status.lastBackedUpAtMs !== null && (
              <p className="text-[11px] text-amber-700/80 mt-1">
                Last backup: {formatDateTime(new Date(status.lastBackedUpAtMs).toISOString())}
              </p>
            )}
          </div>
        </div>
        {!status.persistent && (
          <button
            type="button"
            onClick={handleSnooze}
            aria-label="Remind me later"
            className="p-1.5 rounded-xl text-amber-700 hover:bg-amber-100 transition-colors shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        )}
      </div>
      {quotaBlock && (
        <p className="text-xs text-amber-800 leading-relaxed">
          Storage is nearly full — free space before exporting. Needs about{' '}
          <strong>{formatBytes(quotaBlock.neededBytes)}</strong>,{' '}
          <strong>
            {quotaBlock.availableBytes !== null ? formatBytes(quotaBlock.availableBytes) : 'unknown amount'}
          </strong>{' '}
          available.
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="primary" size="sm" icon={Download} isLoading={exporting} onClick={handleExport}>
          Export backup now
        </Button>
        {!status.persistent && (
          <Button variant="ghost" size="sm" onClick={handleSnooze}>
            Remind me later
          </Button>
        )}
      </div>
    </div>
  );
};
