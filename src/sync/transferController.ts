import * as vscode from 'vscode';

/**
 * Lets a running download/upload be paused, resumed, or stopped from the UI.
 * Queues (AsyncQueue, the directory walk) check `paused`/the cancellation
 * token before starting each new unit of work — anything already in flight
 * finishes normally, nothing new starts until resumed or the operation ends.
 */
export class TransferController {
  private readonly cts = new vscode.CancellationTokenSource();
  private readonly pausedEmitter = new vscode.EventEmitter<boolean>();
  readonly onDidChangePaused = this.pausedEmitter.event;
  private _paused = false;

  get paused(): boolean {
    return this._paused;
  }

  get token(): vscode.CancellationToken {
    return this.cts.token;
  }

  get cancelled(): boolean {
    return this.cts.token.isCancellationRequested;
  }

  pause(): void {
    if (!this._paused) {
      this._paused = true;
      this.pausedEmitter.fire(true);
    }
  }

  resume(): void {
    if (this._paused) {
      this._paused = false;
      this.pausedEmitter.fire(false);
    }
  }

  cancel(): void {
    this.cts.cancel();
    this.resume(); // unblock anything waiting on waitIfPaused()
  }

  /** Resolves once unpaused (immediately if not currently paused, or if cancelled). */
  async waitIfPaused(): Promise<void> {
    if (!this._paused || this.cancelled) {
      return;
    }
    await new Promise<void>((resolve) => {
      const sub = this.onDidChangePaused((paused) => {
        if (!paused) {
          sub.dispose();
          resolve();
        }
      });
    });
  }

  dispose(): void {
    this.cts.dispose();
    this.pausedEmitter.dispose();
  }
}
