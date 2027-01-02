import Database = require('./better.cjs');

type LocalOptions = {
  readonly?: boolean;
  fileMustExist?: boolean;
  syncUrl?: string;
  offline?: boolean;
  encryptionKey?: string;
  remoteEncryptionKey?: string;
  authToken?: string;
};

// This binding is used only by libsql's local SQLite transport. Keep remote
// clients on their original HTTP and WebSocket implementations.
function LocalDatabase(
  path: string,
  options: LocalOptions = {},
): ReturnType<typeof Database> & { sync(): Promise<never> } {
  if (
    options.syncUrl ||
    options.offline ||
    options.encryptionKey ||
    options.remoteEncryptionKey ||
    options.authToken
  )
    throw new Error('Local libsql replicas and encryption are unavailable in Workers');
  const filename = path === 'file::memory:' ? ':memory:' : path;
  const db = Database(filename, {
    readonly: options.readonly,
    fileMustExist: options.fileMustExist,
  });
  return Object.assign(db, {
    async sync(): Promise<never> {
      throw new Error('Local libsql replication is unavailable in Workers');
    },
  });
}

Object.defineProperty(LocalDatabase, 'prototype', { value: Database.prototype });
export = Object.assign(LocalDatabase, { SqliteError: Database.SqliteError });
