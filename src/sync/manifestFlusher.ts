import { Manifest, SyncManifestStore } from './syncManifest';

/**
 * Periodically persists the manifest while a download/upload is in progress,
 * instead of only once at the very end — so if a huge transfer dies partway
 * through (a dropped connection, say), files that already finished are
 * recorded as synced and won't need re-transferring on retry. Debounced
 * rather than saved per-file since a full manifest write for thousands of
 * files each would be excessive disk I/O.
 */
export class ManifestFlusher {
  private timer?: ReturnType<typeof setInterval>;
  private dirty = false;
  private pending?: Promise<void>;
  private failure?: { error: unknown };

  constructor(
    private readonly manifestStore: SyncManifestStore,
    private readonly connectionId: string,
    private readonly manifest: Manifest,
    intervalMs = 3000,
  ) {
    this.timer = setInterval(() => this.flushIfDirty(), intervalMs);
  }

  markDirty(): void {
    this.dirty = true;
  }

  private flushIfDirty(): void {
    if (!this.dirty || this.pending) {
      return;
    }
    this.dirty = false;
    this.pending = this.manifestStore.set(this.connectionId, { ...this.manifest }).then(
      () => { this.failure = undefined; },
      (error: unknown) => {
        this.failure = { error };
        this.dirty = true;
      },
    ).finally(() => { this.pending = undefined; });
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    await this.pending;
    this.flushIfDirty();
    await this.pending;
    if (this.failure) {
      throw this.failure.error;
    }
  }
}
