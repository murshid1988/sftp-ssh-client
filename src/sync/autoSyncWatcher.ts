import * as vscode from 'vscode';
import { SFTPWrapper } from 'ssh2';
import { ConnectionConfig } from '../connections/connectionConfig';
import { SyncManifestStore } from './syncManifest';
import { uploadChanges } from './uploadChanges';
import { SyncingTracker } from './syncingTracker';
import { createResilientSftp } from '../ssh/sftpService';

interface WatcherHandle {
  fsWatcher: vscode.FileSystemWatcher;
  debounceTimer?: ReturnType<typeof setTimeout>;
}

export class AutoSyncManager {
  private readonly watchers = new Map<string, WatcherHandle>();

  constructor(
    private readonly manifestStore: SyncManifestStore,
    private readonly getSftp: (conn: ConnectionConfig) => Promise<SFTPWrapper>,
    private readonly log: (message: string) => void,
    private readonly syncingTracker: SyncingTracker,
    private readonly runExclusive: <T>(connectionId: string, operation: () => Promise<T>) => Promise<T>,
    private readonly reconnectSftp: (conn: ConnectionConfig) => Promise<SFTPWrapper>,
  ) {}

  isActive(connectionId: string): boolean {
    return this.watchers.has(connectionId);
  }

  start(conn: ConnectionConfig): void {
    if (this.watchers.has(conn.id)) {
      return;
    }

    const pattern = new vscode.RelativePattern(conn.localPath, '**/*');
    const fsWatcher = vscode.workspace.createFileSystemWatcher(pattern);
    const handle: WatcherHandle = { fsWatcher };

    const scheduleUpload = () => {
      if (handle.debounceTimer) {
        clearTimeout(handle.debounceTimer);
      }
      handle.debounceTimer = setTimeout(() => {
        this.runUpload(conn).catch((err) => this.log(`Auto-sync upload failed for ${conn.id}: ${err.message}`));
      }, 1000);
    };

    fsWatcher.onDidChange(scheduleUpload);
    fsWatcher.onDidCreate(scheduleUpload);

    this.watchers.set(conn.id, handle);
    this.log(`Auto-sync started for "${conn.id}" (upload on save; use Download Workspace to pull remote changes).`);
  }

  stop(connectionId: string): void {
    const handle = this.watchers.get(connectionId);
    if (!handle) {
      return;
    }
    handle.fsWatcher.dispose();
    if (handle.debounceTimer) {
      clearTimeout(handle.debounceTimer);
    }
    this.watchers.delete(connectionId);
    this.log(`Auto-sync stopped for "${connectionId}".`);
  }

  dispose(): void {
    for (const id of [...this.watchers.keys()]) {
      this.stop(id);
    }
  }

  private async runUpload(conn: ConnectionConfig): Promise<void> {
    await this.runExclusive(
      conn.id,
      async () => {
        const resilientSftp = createResilientSftp(
          () => this.getSftp(conn),
          () => this.reconnectSftp(conn),
        );
        const result = await uploadChanges(resilientSftp, conn, this.manifestStore, this.syncingTracker, undefined, this.log);
        if (result.uploaded || result.downloadedInstead.length || result.skippedConflicts.length || result.failed.length) {
          this.log(
            `Auto-sync: "${conn.id}" — ${result.uploaded} uploaded, ` +
              `${result.downloadedInstead.length} pulled from server instead, ${result.skippedConflicts.length} skipped, ${result.failed.length} failed.`,
          );
        }
      },
    );
  }
}
