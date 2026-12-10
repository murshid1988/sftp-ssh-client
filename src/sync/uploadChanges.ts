import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { ConnectionConfig } from '../connections/connectionConfig';
import { FILE_TRANSFER_TIMEOUT_MS, SFTP_NO_SUCH_FILE, ResilientSftp, joinRemote, matchesIgnorePattern, mkdirpRemote, statRemote, uploadFile } from '../ssh/sftpService';
import { StatEntry, Manifest, SyncManifestStore } from './syncManifest';
import { hasUnexpectedChange } from './conflictDetector';
import { SyncingTracker } from './syncingTracker';
import { DOWNLOAD_STAGING_PREFIX, forceDownloadOneFile } from './downloadWorkspace';
import { TransferController } from './transferController';
import { ManifestFlusher } from './manifestFlusher';

export interface UploadResult {
  uploaded: number;
  skippedConflicts: string[];
  downloadedInstead: string[];
  failed: string[];
}

export function walkLocalFiles(root: string, ignorePatterns?: string[]): string[] {
  const results: string[] = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith(DOWNLOAD_STAGING_PREFIX) || matchesIgnorePattern(name, ignorePatterns)) {
        continue;
      }
      const full = path.join(dir, name);
      const stat = fs.statSync(full);
      if (stat.isDirectory()) {
        stack.push(full);
      } else if (stat.isFile()) {
        results.push(full);
      }
    }
  }
  return results;
}

function toStatEntry(stats: { size: number; mtime: number }): StatEntry {
  return { size: stats.size, mtimeMs: stats.mtime * 1000 };
}

async function tryStatRemote(resilientSftp: ResilientSftp, remotePath: string): Promise<StatEntry | undefined> {
  try {
    return toStatEntry(await resilientSftp.run((sftp) => statRemote(sftp, remotePath)));
  } catch (error) {
    if ((error as { code?: unknown } | undefined)?.code !== SFTP_NO_SUCH_FILE) {
      throw error;
    }
    return undefined;
  }
}

type UploadOutcome = 'uploaded' | 'skipped' | 'unchanged' | 'downloadedInstead';

async function uploadOneFile(
  resilientSftp: ResilientSftp,
  conn: ConnectionConfig,
  localFilePath: string,
  manifest: Manifest,
  tracker: SyncingTracker | undefined,
  controller?: TransferController,
  log?: (message: string) => void,
): Promise<UploadOutcome> {
  const relativePath = path.relative(conn.localPath, localFilePath).split(path.sep).join('/');
  const stat = fs.statSync(localFilePath);
  const localEntry: StatEntry = { size: stat.size, mtimeMs: Math.floor(stat.mtimeMs / 1000) * 1000 };
  const existingEntry = manifest[relativePath];

  if (existingEntry && !hasUnexpectedChange(existingEntry.local, localEntry)) {
    return 'unchanged';
  }

  const remotePath = joinRemote(conn.remotePath, relativePath);
  const currentRemote = await tryStatRemote(resilientSftp, remotePath);
  // Compare the server's CURRENT file against what we actually downloaded/
  // uploaded last time (entry.remote) — not against our local write time,
  // which is a different clock and would look "changed" on every sync.
  if (currentRemote && hasUnexpectedChange(existingEntry?.remote, currentRemote)) {
    const choice = await vscode.window.showWarningMessage(
      `"${relativePath}" changed on the server since the last sync. What would you like to do?`,
      { modal: true },
      'Overwrite Remote',
      'Get Latest From Server',
      'Skip',
    );
    if (choice === 'Get Latest From Server') {
      if (controller?.cancelled) {
        return 'unchanged';
      }
      await forceDownloadOneFile(resilientSftp, conn, remotePath, manifest, tracker);
      return 'downloadedInstead';
    }
    if (choice !== 'Overwrite Remote') {
      return 'skipped';
    }
  }

  await controller?.waitIfPaused();
  if (controller?.cancelled) {
    return 'unchanged';
  }
  await resilientSftp.run((sftp) => mkdirpRemote(sftp, path.posix.dirname(remotePath)));
  tracker?.start(localFilePath);
  log?.(`Uploading ${remotePath}`);
  try {
    await resilientSftp.run((sftp) => uploadFile(sftp, localFilePath, remotePath), { timeoutMs: FILE_TRANSFER_TIMEOUT_MS });
  } finally {
    tracker?.finish(localFilePath);
  }

  // The server may adjust mtime on write (or round precision), so re-stat
  // rather than assuming it now matches the local file exactly.
  const remoteAfterUpload = (await tryStatRemote(resilientSftp, remotePath)) ?? {
    size: localEntry.size,
    mtimeMs: localEntry.mtimeMs,
  };
  manifest[relativePath] = { local: localEntry, remote: remoteAfterUpload };
  return 'uploaded';
}

export async function uploadChanges(
  resilientSftp: ResilientSftp,
  conn: ConnectionConfig,
  manifestStore: SyncManifestStore,
  tracker?: SyncingTracker,
  controller?: TransferController,
  log?: (message: string) => void,
): Promise<UploadResult> {
  return uploadLocalPath(resilientSftp, conn, conn.localPath, manifestStore, tracker, controller, log);
}

/**
 * Uploads a single local file, or a local folder and everything under it,
 * to the matching location under conn.remotePath. Used both for "Sync Now"
 * (localTargetPath === conn.localPath) and for syncing an individual
 * file/folder picked from the Explorer.
 */
export async function uploadLocalPath(
  resilientSftp: ResilientSftp,
  conn: ConnectionConfig,
  localTargetPath: string,
  manifestStore: SyncManifestStore,
  tracker?: SyncingTracker,
  controller?: TransferController,
  log?: (message: string) => void,
): Promise<UploadResult> {
  const manifest = manifestStore.get(conn.id);
  const skippedConflicts: string[] = [];
  const downloadedInstead: string[] = [];
  const failed: string[] = [];
  let uploaded = 0;

  const targets = fs.statSync(localTargetPath).isDirectory()
    ? walkLocalFiles(localTargetPath, conn.ignorePatterns)
    : [localTargetPath];

  const manifestFlusher = new ManifestFlusher(manifestStore, conn.id, manifest);
  try {
    for (const localFilePath of targets) {
      await controller?.waitIfPaused();
      if (controller?.cancelled) {
        break;
      }
      const relativePath = path.relative(conn.localPath, localFilePath).split(path.sep).join('/');
      try {
        const result = await uploadOneFile(resilientSftp, conn, localFilePath, manifest, tracker, controller, log);
        if (result === 'uploaded') {
          uploaded++;
          manifestFlusher.markDirty();
        } else if (result === 'skipped') {
          skippedConflicts.push(relativePath);
        } else if (result === 'downloadedInstead') {
          downloadedInstead.push(relativePath);
          manifestFlusher.markDirty();
        }
      } catch (error) {
        failed.push(relativePath);
        log?.(`Failed to upload ${relativePath}: ${(error as Error).message}`);
      }
    }
  } finally {
    await manifestFlusher.stop();
  }

  return { uploaded, skippedConflicts, downloadedInstead, failed };
}
