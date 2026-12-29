// Parts of node:sqlite that Deno 2.9 has but its bundled types do not. Delete this once `deno check` passes without.
import 'node:sqlite';

declare module 'node:sqlite' {
  interface DatabaseSyncOptions {
    defensive?: boolean;
  }
  interface DatabaseSync {
    setAuthorizer(
      callback: ((action: number, subject: string | null, target: string | null) => number) | null,
    ): void;
  }
  namespace constants {
    const SQLITE_OK: number;
    const SQLITE_DENY: number;
    const SQLITE_ALTER_TABLE: number;
    const SQLITE_ATTACH: number;
    const SQLITE_DELETE: number;
    const SQLITE_DETACH: number;
    const SQLITE_FUNCTION: number;
    const SQLITE_INSERT: number;
    const SQLITE_PRAGMA: number;
    const SQLITE_READ: number;
    const SQLITE_RECURSIVE: number;
    const SQLITE_SAVEPOINT: number;
    const SQLITE_SELECT: number;
    const SQLITE_TRANSACTION: number;
    const SQLITE_UPDATE: number;
  }
}
