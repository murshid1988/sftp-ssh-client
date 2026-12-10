import * as vscode from 'vscode';
import * as path from 'path';

export type AuthType = 'password' | 'privateKey' | 'agent' | 'sshConfig';
export type SyncMode = 'manual' | 'auto';

export interface ConnectionConfig {
  id: string;
  host: string;
  port: number;
  username: string;
  authType: AuthType;
  privateKeyPath?: string;
  remotePath: string;
  localPath: string;
  syncMode: SyncMode;
  /** Folder/file names or glob patterns (e.g. "node_modules", "*.log") skipped during download and upload. */
  ignorePatterns?: string[];
}

export const DEFAULT_IGNORE_PATTERNS = ['node_modules', '.git'];

export function getConnections(): ConnectionConfig[] {
  const raw = vscode.workspace.getConfiguration('sftpSsh').get<Partial<ConnectionConfig>[]>('connections', []);
  return raw.map((c) => ({
    id: c.id ?? '',
    host: c.host ?? '',
    port: c.port ?? 22,
    username: c.username ?? '',
    authType: c.authType ?? 'password',
    privateKeyPath: c.privateKeyPath,
    remotePath: c.remotePath ?? '',
    localPath: c.localPath ?? '',
    syncMode: c.syncMode ?? 'manual',
    ignorePatterns: c.ignorePatterns ?? DEFAULT_IGNORE_PATTERNS,
  }));
}

export function getConnectionById(id: string): ConnectionConfig | undefined {
  return getConnections().find((c) => c.id === id);
}

/** Finds the connection whose local folder contains (or equals) the given path, if any. */
export function findConnectionForLocalPath(fsPath: string): ConnectionConfig | undefined {
  return getConnections().find((c) => {
    if (!c.localPath) {
      return false;
    }
    const rel = path.relative(c.localPath, fsPath);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  });
}
