import { Client, SFTPWrapper } from 'ssh2';

export interface RemoteFileInfo {
  path: string;
  isDirectory: boolean;
  size: number;
  mtimeMs: number;
}

export function getSftp(client: Client): Promise<SFTPWrapper> {
  return new Promise((resolve, reject) => {
    client.sftp((err, sftp) => {
      if (err) {
        reject(err);
      } else {
        resolve(sftp);
      }
    });
  });
}

/**
 * Directories are listed with several `readdir` requests in flight at once
 * (bounded by DIR_LISTING_CONCURRENCY) instead of one at a time — a WordPress-style
 * plugins folder can have thousands of nested directories, and each readdir
 * is a network round-trip, so listing them sequentially can take much longer
 * than the actual file transfer.
 */
const DIR_LISTING_CONCURRENCY = 3;

/** Small stagger between dispatching consecutive requests — gentler on hosts that choke on bursts. */
const REQUEST_STAGGER_MS = 120;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * A single SFTP request per file/folder is what stalls on a flaky or
 * resource-constrained host — retrying on the SAME channel just hangs again
 * if that channel is actually dead. ResilientSftp wraps every call with a
 * per-request timeout and, on failure, disconnects and re-establishes the
 * SSH/SFTP session before retrying — so one bad request doesn't need the
 * whole multi-thousand-file operation to be manually restarted.
 */
export interface ResilientSftp {
  run<T>(op: (sftp: SFTPWrapper) => Promise<T>, opts?: { retries?: number; timeoutMs?: number }): Promise<T>;
}

export const FILE_TRANSFER_TIMEOUT_MS = 20 * 60 * 1000;
export const SFTP_NO_SUCH_FILE = 2;

export function createResilientSftp(getSftp: () => Promise<SFTPWrapper>, reconnect: () => Promise<SFTPWrapper>): ResilientSftp {
  let current: Promise<SFTPWrapper> | undefined;

  async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Request timed out')), timeoutMs);
    });
    try {
      return await Promise.race([promise, timeout]);
    } finally {
      clearTimeout(timer!);
    }
  }

  return {
    async run(op, opts = {}) {
      const retries = opts.retries ?? 2;
      const timeoutMs = opts.timeoutMs ?? 45000;
      let lastError: unknown;
      for (let attempt = 0; attempt <= retries; attempt++) {
        const session = current ??= getSftp();
        try {
          const sftp = await withTimeout(session, 45000);
          return await withTimeout(op(sftp), timeoutMs);
        } catch (err) {
          const code = (err as { code?: unknown } | undefined)?.code;
          if (code === SFTP_NO_SUCH_FILE || code === 3 || code === 8) {
            throw err;
          }
          lastError = err;
          if (attempt < retries && current === session) {
            current = delay(1500 * (attempt + 1)).then(reconnect);
          }
        }
      }
      throw lastError;
    },
  };
}

/** Matches a bare file/folder name against simple glob patterns (only `*` is treated as a wildcard). */
export function matchesIgnorePattern(name: string, patterns: string[] | undefined): boolean {
  if (!patterns || patterns.length === 0) {
    return false;
  }
  return patterns.some((pattern) => {
    const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(`^${escaped}$`).test(name);
  });
}

/** Minimal shape of TransferController that sftpService needs, kept decoupled from the vscode-specific class. */
export interface TransferControls {
  readonly cancelled: boolean;
  waitIfPaused(): Promise<void>;
}

export async function listRemoteTree(
  resilientSftp: ResilientSftp,
  remoteRoot: string,
  log?: (message: string) => void,
  onEntry?: (entry: RemoteFileInfo) => void,
  ignorePatterns?: string[],
  controls?: TransferControls,
): Promise<RemoteFileInfo[]> {
  const results: RemoteFileInfo[] = [];
  const pending: string[] = [remoteRoot];
  let active = 0;

  return new Promise((resolve, reject) => {
    let settled = false;
    let dispatching = false;
    let failure: { error: unknown } | undefined;

    const pump = async (): Promise<void> => {
      if (settled || dispatching) {
        return;
      }
      if (active === 0 && (failure || pending.length === 0 || controls?.cancelled)) {
        settled = true;
        if (failure) {
          reject(failure.error);
        } else {
          resolve(results);
        }
        return;
      }
      dispatching = true;
      while (!failure && active < DIR_LISTING_CONCURRENCY && pending.length > 0 && !controls?.cancelled) {
        if (active > 0) {
          await delay(REQUEST_STAGGER_MS);
        }
        await controls?.waitIfPaused();
        if (failure || controls?.cancelled) {
          break;
        }
        const dir = pending.shift()!;
        active++;
        log?.(`Listing ${dir}`);
        resilientSftp
          .run((sftp) => readdir(sftp, dir))
          .then((entries) => {
            if (failure || controls?.cancelled) {
              return;
            }
            log?.(`Listed ${dir} (${entries.length} entries)`);
            for (const entry of entries) {
              if (entry.filename === '.' || entry.filename === '..') {
                continue;
              }
              if (matchesIgnorePattern(entry.filename, ignorePatterns)) {
                continue;
              }
              const fullPath = joinRemote(dir, entry.filename);
              const isDirectory = (entry.attrs.mode & 0o170000) === 0o040000;
              const info: RemoteFileInfo = isDirectory
                ? { path: fullPath, isDirectory: true, size: 0, mtimeMs: entry.attrs.mtime * 1000 }
                : {
                    path: fullPath,
                    isDirectory: false,
                    size: entry.attrs.size,
                    mtimeMs: entry.attrs.mtime * 1000,
                  };
              results.push(info);
              onEntry?.(info);
              if (isDirectory) {
                pending.push(fullPath);
              }
            }
          })
          .catch((err: unknown) => {
            if (!controls?.cancelled) {
              failure ??= { error: err };
            }
          })
          .finally(() => {
            active--;
            void pump();
          });
      }
      dispatching = false;
      if (active === 0 && (failure || controls?.cancelled)) {
        void pump();
      }
    };

    void pump();
  });
}

export function readdir(sftp: SFTPWrapper, dir: string): Promise<import('ssh2').FileEntry[]> {
  return new Promise((resolve, reject) => {
    sftp.readdir(dir, (err, list) => {
      if (err) {
        reject(err);
      } else {
        resolve(list);
      }
    });
  });
}

export function statRemote(sftp: SFTPWrapper, remotePath: string): Promise<import('ssh2').Stats> {
  return new Promise((resolve, reject) => {
    sftp.stat(remotePath, (err, stats) => {
      if (err) {
        reject(err);
      } else {
        resolve(stats);
      }
    });
  });
}

export function mkdirRemote(sftp: SFTPWrapper, remotePath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.mkdir(remotePath, (err) => {
      if (err && !/failure|exist/i.test(err.message)) {
        reject(err);
      } else {
        resolve();
      }
    });
  });
}

export async function mkdirpRemote(sftp: SFTPWrapper, remotePath: string): Promise<void> {
  const parts = remotePath.split('/').filter(Boolean);
  let current = remotePath.startsWith('/') ? '' : '.';
  for (const part of parts) {
    current = current ? `${current}/${part}` : `/${part}`;
    try {
      await statRemote(sftp, current);
    } catch {
      await mkdirRemote(sftp, current);
    }
  }
}

export function downloadFile(sftp: SFTPWrapper, remotePath: string, localPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.fastGet(remotePath, localPath, (err) => {
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    });
  });
}

export function uploadFile(sftp: SFTPWrapper, localPath: string, remotePath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.fastPut(localPath, remotePath, (err) => {
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    });
  });
}

export function joinRemote(...parts: string[]): string {
  return parts
    .join('/')
    .replace(/\/+/g, '/')
    .replace(/\/$/, '') || '/';
}
