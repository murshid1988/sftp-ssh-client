import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { FILE_TRANSFER_TIMEOUT_MS, ResilientSftp, downloadFile, listRemoteTree, statRemote, RemoteFileInfo } from '../ssh/sftpService';
import { ConnectionConfig } from '../connections/connectionConfig';
import { SyncManifestStore, Manifest, StatEntry } from './syncManifest';
import { hasUnexpectedChange } from './conflictDetector';
import { SyncingTracker } from './syncingTracker';
import { TransferController } from './transferController';
import { ManifestFlusher } from './manifestFlusher';

export interface DownloadResult {
  downloaded: number;
  skippedConflicts: string[];
  failed: string[];
}

/**
 * Processes items with at most `concurrency` in flight at once. Unlike a
 * plain concurrency-limited map, items can be `push`ed in after workers have
 * already started — used to begin downloading files as they're discovered
 * by the directory walk, instead of waiting for the whole tree to be listed
 * first (which for a huge tree, e.g. one containing a node_modules folder,
 * can take far longer than the actual downloads).
 *
 * A single item's failure (after its own retries) doesn't abort the rest of
 * the queue — on a flaky/throttled host, one file dying shouldn't sacrifice
 * everything else that's still transferring fine.
 */
const REQUEST_STAGGER_MS = 120;
export const DOWNLOAD_STAGING_PREFIX = '.sftp-download-';

class AsyncQueue<T> {
  private readonly items: T[] = [];
  private activeWorkers = 0;
  private idleResolvers: Array<() => void> = [];
  private dispatching = false;

  constructor(
    private readonly concurrency: number,
    private readonly fn: (item: T) => Promise<void>,
    private readonly onError: (item: T, err: unknown) => void,
    private readonly controller?: TransferController,
  ) {}

  push(item: T): void {
    this.items.push(item);
    void this.pump();
  }

  private async pump(): Promise<void> {
    if (this.dispatching) {
      return;
    }
    this.dispatching = true;
    try {
      while (this.activeWorkers < this.concurrency && this.items.length > 0 && !this.controller?.cancelled) {
        if (this.controller) {
          await this.controller.waitIfPaused();
          if (this.controller.cancelled) {
            break;
          }
        }
        const item = this.items.shift();
        if (item === undefined) {
          break;
        }
        this.activeWorkers++;
        if (this.activeWorkers > 1) {
          await new Promise((resolve) => setTimeout(resolve, REQUEST_STAGGER_MS));
        }
        if (this.controller) {
          await this.controller.waitIfPaused();
          if (this.controller.cancelled) {
            this.activeWorkers--;
            break;
          }
        }
        this.fn(item)
          .catch((err) => this.onError(item, err))
          .finally(() => {
            this.activeWorkers--;
            void this.pump();
            if (this.activeWorkers === 0 && (this.items.length === 0 || this.controller?.cancelled)) {
              this.idleResolvers.splice(0).forEach((resolve) => resolve());
            }
          });
      }
    } finally {
      this.dispatching = false;
    }
    if (this.controller?.cancelled && this.activeWorkers === 0) {
      this.idleResolvers.splice(0).forEach((resolve) => resolve());
    }
  }

  /** Resolves once every pushed item has been processed (or the transfer was cancelled) and no more will be pushed. */
  async drain(): Promise<void> {
    if (this.activeWorkers > 0 || (this.items.length > 0 && !this.controller?.cancelled)) {
      await new Promise<void>((resolve) => this.idleResolvers.push(resolve));
    }
  }
}

function toStatEntry(stats: { size: number; mtime: number }): StatEntry {
  return { size: stats.size, mtimeMs: stats.mtime * 1000 };
}

async function statLocal(filePath: string): Promise<fs.Stats | undefined> {
  try {
    return await fs.promises.stat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
    return undefined;
  }
}

/**
 * Downloads one file, recording BOTH the resulting local stat and the remote
 * stat it came from — so a later upload can compare the server's current
 * mtime against what we actually downloaded, instead of against our own
 * local write time (which is a different clock and would falsely look like
 * the server changed on every single sync).
 */
async function downloadOneFile(
  resilientSftp: ResilientSftp,
  conn: ConnectionConfig,
  remoteFilePath: string,
  remoteStat: StatEntry,
  manifest: Manifest,
  tracker: SyncingTracker | undefined,
  force: boolean,
  log?: (message: string) => void,
  controller?: TransferController,
): Promise<'downloaded' | 'skipped' | 'unchanged'> {
  const relativePath = path.posix.relative(conn.remotePath, remoteFilePath);
  const localFilePath = path.join(conn.localPath, relativePath);

  const localStat = await statLocal(localFilePath);
  if (!force && localStat) {
    const localEntry = { size: localStat.size, mtimeMs: Math.floor(localStat.mtimeMs / 1000) * 1000 };
    const lastSynced = manifest[relativePath];

    // Already downloaded and nothing's changed on either side since — skip
    // the re-transfer. This is what makes re-running a download after a
    // partial failure a cheap "resume" instead of starting from scratch.
    if (
      lastSynced &&
      !hasUnexpectedChange(lastSynced.local, localEntry) &&
      !hasUnexpectedChange(lastSynced.remote, remoteStat)
    ) {
      return 'unchanged';
    }

    if (hasUnexpectedChange(lastSynced?.local, localEntry)) {
      const choice = await vscode.window.showWarningMessage(
        `"${relativePath}" changed locally since the last sync. Overwrite it with the remote version?`,
        { modal: true },
        'Overwrite Local',
        'Skip',
      );
      if (choice !== 'Overwrite Local') {
        return 'skipped';
      }
    }
  }

  await controller?.waitIfPaused();
  if (controller?.cancelled) {
    return 'unchanged';
  }
  const parent = path.dirname(localFilePath);
  await fs.promises.mkdir(parent, { recursive: true });
  const staging = await fs.promises.mkdtemp(path.join(parent, DOWNLOAD_STAGING_PREFIX));
  tracker?.start(localFilePath);
  log?.(`Downloading ${remoteFilePath}`);
  const startedAt = Date.now();
  try {
    let attempt = 0;
    const stagedFile = await resilientSftp.run(async (sftp) => {
      const candidate = path.join(staging, String(++attempt));
      await downloadFile(sftp, remoteFilePath, candidate);
      return candidate;
    }, { timeoutMs: FILE_TRANSFER_TIMEOUT_MS });
    const previous = await statLocal(localFilePath);
    if (previous?.ino !== localStat?.ino || previous?.mtimeMs !== localStat?.mtimeMs || previous?.size !== localStat?.size) {
      throw new Error('Local file changed during download.');
    }
    if (previous) {
      await fs.promises.chmod(stagedFile, previous.mode & 0o777);
    }
    await fs.promises.rename(stagedFile, localFilePath);
    log?.(`Downloaded ${remoteFilePath} (${Date.now() - startedAt}ms)`);
  } finally {
    tracker?.finish(localFilePath);
    await fs.promises.rm(staging, { recursive: true, force: true });
  }

  const newStat = fs.statSync(localFilePath);
  manifest[relativePath] = {
    local: { size: newStat.size, mtimeMs: Math.floor(newStat.mtimeMs / 1000) * 1000 },
    remote: remoteStat,
  };
  return 'downloaded';
}

/**
 * Overwrites the local copy with the remote version without asking — used
 * when the user already explicitly chose "get the latest from the server"
 * while resolving an upload conflict. Mutates the caller's in-memory
 * manifest directly (instead of round-tripping through SyncManifestStore)
 * so it composes safely inside uploadLocalPath's own per-file manifest loop.
 */
export async function forceDownloadOneFile(
  resilientSftp: ResilientSftp,
  conn: ConnectionConfig,
  remoteFilePath: string,
  manifest: Manifest,
  tracker?: SyncingTracker,
  log?: (message: string) => void,
): Promise<void> {
  const stats = await resilientSftp.run((sftp) => statRemote(sftp, remoteFilePath));
  await downloadOneFile(resilientSftp, conn, remoteFilePath, toStatEntry(stats), manifest, tracker, true, log);
}

export async function downloadWorkspace(
  resilientSftp: ResilientSftp,
  conn: ConnectionConfig,
  manifestStore: SyncManifestStore,
  tracker?: SyncingTracker,
  log?: (message: string) => void,
  controller?: TransferController,
): Promise<DownloadResult> {
  return downloadRemotePath(resilientSftp, conn, conn.remotePath, manifestStore, tracker, log, controller);
}

/**
 * Downloads a single remote file, or a remote folder and everything under it,
 * into the matching location under conn.localPath. Used both for "Download
 * Workspace" (remoteTargetPath === conn.remotePath) and for downloading an
 * individual file/folder picked from the remote tree view.
 */
export async function downloadRemotePath(
  resilientSftp: ResilientSftp,
  conn: ConnectionConfig,
  remoteTargetPath: string,
  manifestStore: SyncManifestStore,
  tracker?: SyncingTracker,
  log?: (message: string) => void,
  controller?: TransferController,
): Promise<DownloadResult> {
  const manifest = manifestStore.get(conn.id);
  const skippedConflicts: string[] = [];
  const failed: string[] = [];
  let downloaded = 0;

  await controller?.waitIfPaused();
  if (controller?.cancelled) {
    return { downloaded, skippedConflicts, failed };
  }
  fs.mkdirSync(conn.localPath, { recursive: true });

  const targetStat = await resilientSftp.run((sftp) => statRemote(sftp, remoteTargetPath));
  const isDirectory = (targetStat.mode & 0o170000) === 0o040000;

  if (!isDirectory) {
    const result = await downloadOneFile(
      resilientSftp,
      conn,
      remoteTargetPath,
      toStatEntry(targetStat),
      manifest,
      tracker,
      false,
      log,
      controller,
    );
    if (result === 'downloaded') {
      downloaded++;
    } else if (result === 'skipped') {
      skippedConflicts.push(path.posix.relative(conn.remotePath, remoteTargetPath));
    }
    await manifestStore.set(conn.id, manifest);
    return { downloaded, skippedConflicts, failed };
  }

  // Files are queued for download as soon as they're discovered — waiting for
  // the entire recursive listing to finish first (which a large tree, e.g. a
  // node_modules folder, can take a very long time to complete) would leave
  // the download stuck at "0 downloaded" long after files could've started
  // transferring.
  const subDirRelativePaths: string[] = [];
  const manifestFlusher = new ManifestFlusher(manifestStore, conn.id, manifest);
  const downloadQueue = new AsyncQueue<RemoteFileInfo>(
    3,
    async (remoteFile) => {
      const relativePath = path.posix.relative(conn.remotePath, remoteFile.path);
      const result = await downloadOneFile(
        resilientSftp,
        conn,
        remoteFile.path,
        { size: remoteFile.size, mtimeMs: remoteFile.mtimeMs },
        manifest,
        tracker,
        false,
        log,
        controller,
      );
      if (result === 'downloaded') {
        downloaded++;
        manifestFlusher.markDirty();
      } else if (result === 'skipped') {
        skippedConflicts.push(relativePath);
      }
    },
    (remoteFile, err) => {
      const relativePath = path.posix.relative(conn.remotePath, remoteFile.path);
      failed.push(relativePath);
      log?.(`Failed to download ${remoteFile.path}: ${(err as Error).message}`);
    },
    controller,
  );

  try {
    await listRemoteTree(
      resilientSftp,
      remoteTargetPath,
      log,
      (entry) => {
        const relativePath = path.posix.relative(conn.remotePath, entry.path);
        if (entry.isDirectory) {
          fs.mkdirSync(path.join(conn.localPath, relativePath), { recursive: true });
          subDirRelativePaths.push(relativePath);
        } else {
          downloadQueue.push(entry);
        }
      },
      conn.ignorePatterns,
      controller,
    );
  } finally {
    // Persist whatever was downloaded so far even if listing/downloading was
    // cut short (e.g. the connection dropped, or the user stopped it) —
    // files already on disk shouldn't need re-downloading on the next attempt.
    await downloadQueue.drain();
    await manifestFlusher.stop();
  }

  // Only vouch for "fully downloaded" when nothing was skipped or failed, and
  // the transfer wasn't stopped early — otherwise we can't be sure every file
  // underneath actually made it down.
  if (skippedConflicts.length === 0 && failed.length === 0 && !controller?.cancelled) {
    const targetRelativePath = path.posix.relative(conn.remotePath, remoteTargetPath);
    await manifestStore.markFolderFullyDownloaded(conn.id, targetRelativePath);
    for (const subDir of subDirRelativePaths) {
      await manifestStore.markFolderFullyDownloaded(conn.id, subDir);
    }
  }

  return { downloaded, skippedConflicts, failed };
}
