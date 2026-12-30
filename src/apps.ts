/** The apps: one SQLite file each, holding its tables, its operations and its history. */

import { createHash } from 'node:crypto';
import { backup, DatabaseSync, type DatabaseSyncOptions } from 'node:sqlite';

import {
  type Args,
  checkArgs,
  compile,
  fetch,
  guarded,
  inspectRule,
  MAX_RESULT,
  migrationRule,
  type Operation,
  refuseNul,
  run,
  split,
  toJson,
} from './operations.ts';

const HOLD_MS = 25_000;
const SNAPSHOTS_KEPT = 20;
const MAX_NOTE = 1000;
const SYSTEM_TABLES = `
  create table _operations (name text primary key, sql text not null) strict;
  create table _versions (
    version integer primary key, at text not null, note text not null, sql text not null, ops text not null
  ) strict;`;

export interface Migration {
  app: string;
  base: number;
  note: string;
  sql?: string;
  ops?: Record<string, unknown>;
  dryRun?: boolean;
}

export class Apps {
  readonly #dir: string;
  readonly #holdMs: number;
  readonly #open = new Map<string, App>();
  readonly #stopping = new AbortController();

  constructor(dir: string, holdMs = HOLD_MS) {
    this.#dir = dir;
    this.#holdMs = holdMs;
    Deno.mkdirSync(`${dir}/apps`, { recursive: true });
    remove(`${dir}/tmp`);
    Deno.mkdirSync(`${dir}/tmp`);
  }

  #get(name: string): App {
    let app = this.#open.get(name);
    if (!app) {
      if (!this.#names().includes(name)) throw new Error(`there is no app "${name}"`);
      app = new App(this.#dir, name);
      this.#open.set(name, app);
    }
    return app;
  }

  #names(): string[] {
    return [...Deno.readDirSync(`${this.#dir}/apps`)]
      .filter((file) => file.isFile && file.name.endsWith('.db')).map((file) => file.name.slice(0, -3))
      .sort();
  }

  query(
    app: string,
    name: string,
    args: Args,
    etag: string | undefined,
    signal: AbortSignal,
  ): Promise<string> {
    const hold = AbortSignal.any([signal, this.#stopping.signal, AbortSignal.timeout(this.#holdMs)]);
    return this.#get(app).query(name, args, etag, hold);
  }

  mutate(app: string, name: string, args: Args): Promise<string> {
    return this.#get(app).mutate(name, args);
  }

  describe(app?: string): string {
    return app === undefined
      ? toJson(this.#names().map((name) => this.#get(name).summary()))
      : this.#get(app).describe();
  }

  inspect(app: string, sql: string, args: Args): string {
    return this.#get(app).inspect(sql, args);
  }

  restore(app: string, version: number): Promise<string> {
    return this.#get(app).restore(version);
  }

  async migrate(migration: Migration): Promise<string> {
    if (migration.base === 0) return this.#create(migration);
    return await this.#get(migration.app).migrate(migration);
  }

  /** Builds the app in tmp/ and renames it into place, so a half-made one never exists. */
  #create(migration: Migration): string {
    const { app, dryRun } = migration;
    if (!/^[a-z][a-z0-9-]{0,47}$/.test(app)) {
      throw new Error(
        'an app name is up to 48 lowercase letters, digits and dashes, and starts with a letter',
      );
    }
    if (this.#names().includes(app)) {
      throw new Error(`"${app}" exists, at version ${this.#get(app).version()}`);
    }
    if (snapshotVersions(`${this.#dir}/snapshots/${app}`).length) {
      throw new Error(
        `there are still snapshots of an earlier "${app}"; the README says how to delete an app`,
      );
    }
    if (dryRun) return applyMigration(':memory:', migration);
    const draft = `${this.#dir}/tmp/${app}.db`;
    remove(draft);
    try {
      const report = applyMigration(draft, migration);
      Deno.renameSync(draft, `${this.#dir}/apps/${app}.db`);
      return report;
    } finally {
      remove(draft);
    }
  }

  /** Lets waiting queries answer; call before the last requests are awaited. */
  stop(): void {
    this.#stopping.abort();
  }

  close(): void {
    for (const app of this.#open.values()) app.close();
    this.#open.clear();
  }
}

class App {
  readonly #name: string;
  readonly #path: string;
  readonly #tmp: string;
  readonly #snapshots: string;
  readonly #db: DatabaseSync;
  readonly #sleepers = new Set<() => void>();
  #commits = 0;
  #busy: Promise<void> | undefined;

  constructor(dir: string, name: string) {
    this.#name = name;
    this.#path = `${dir}/apps/${name}.db`;
    this.#tmp = `${dir}/tmp/${name}.db`;
    this.#snapshots = `${dir}/snapshots/${name}`;
    this.#db = open(this.#path);
  }

  close(): void {
    this.#db.close();
  }

  version(): number {
    return latestVersion(this.#db).version;
  }

  /** Returns {etag, data}, but while `etag` still matches, waits for a commit that changes it. If `hold` ends first,
   * there is nothing to tell but {etag}. */
  async query(name: string, args: Args, etag: string | undefined, hold: AbortSignal): Promise<string> {
    while (true) {
      const { seen, rows } = await this.#whenIdle(() => ({
        seen: this.#commits,
        rows: this.#run('query', name, args),
      }));
      const current = createHash('sha256').update(rows).digest('base64url').slice(0, 22);
      if (current !== etag) return `{"etag":"${current}","data":${rows}}`;
      if (hold.aborted) return `{"etag":"${current}"}`;
      await this.#sleepUntilCommit(seen, hold);
    }
  }

  mutate(name: string, args: Args): Promise<string> {
    return this.#whenIdle(() => {
      const before = totalChanges(this.#db);
      const rows = transaction(this.#db, 'commit', () => this.#run('mutate', name, args));
      this.#committed();
      return `{"changes":${totalChanges(this.#db) - before},"data":${rows}}`;
    });
  }

  #run(tool: 'query' | 'mutate', name: string, args: Args): string {
    const found = this.#db.prepare('select sql from _operations where name = ?').get(name);
    if (!found) throw new Error(`"${this.#name}" has no operation "${name}"`);
    try {
      const operation = compile(this.#db, found.sql as string);
      if (toolFor(operation) !== tool) throw new Error(`call it with ${toolFor(operation)}`);
      return run(this.#db, operation, args);
    } catch (error) {
      throw new Error(`${name}: ${message(error)}`);
    }
  }

  inspect(sql: string, args: Args): string {
    const statements = split(sql);
    if (statements.length !== 1) throw new Error('inspect runs exactly one statement');
    checkArgs(statements[0].params, args);
    const db = open(this.#path, { readOnly: true });
    try {
      return guarded(db, inspectRule, () => fetch(db, statements[0], args));
    } finally {
      db.close();
    }
  }

  summary(): unknown {
    return { app: this.#name, ...latestVersion(this.#db), bytes: Deno.statSync(this.#path).size };
  }

  describe(): string {
    const restorable = this.#restorable();
    const description = {
      app: this.#name,
      version: this.version(),
      schema: this.#db.prepare(
        `select sql from sqlite_schema where sql is not null and name not glob '_*' order by rowid`,
      ).all().map((row) => row.sql),
      operations: checkOperations(this.#db),
      history: this.#db.prepare('select version, at, note from _versions order by version desc limit 50')
        .all()
        .map((row) => ({ ...row, restorable: restorable.includes(row.version as number) })),
    };
    if (JSON.stringify(description).length <= MAX_RESULT) return toJson(description);
    const operations = description.operations.map(({ sql: _, ...operation }) => operation);
    return toJson({ ...description, operations, hint: 'too long with SQL; inspect _operations for that' });
  }

  migrate(migration: Migration): Promise<string> {
    return this.#exclusively(async () => {
      const version = this.version();
      if (migration.base !== version) {
        throw new Error(`"${this.#name}" is at version ${version}, not ${migration.base}; describe it first`);
      }
      if (migration.dryRun) return applyMigration(this.#path, migration);
      await this.#snapshot(version);
      const report = applyMigration(this.#path, migration);
      this.#committed();
      this.#prune();
      return report;
    });
  }

  /** Prepares the old contents under a new version number, then writes them over the live ones in one commit. */
  restore(version: number): Promise<string> {
    return this.#exclusively(async () => {
      if (!this.#restorable().includes(version)) {
        throw new Error(
          `version ${version} cannot be restored; these can: ${this.#restorable().join(', ') || 'none'}`,
        );
      }
      const current = this.version();
      const draft = `${this.#tmp}-restore`;
      remove(draft);
      await this.#snapshot(current);
      Deno.copyFileSync(`${this.#snapshots}/${version}.db`, draft);
      const db = open(draft);
      try {
        transaction(db, 'commit', () => {
          const history = this.#db.prepare('select * from _versions where version > ? order by version').all(
            version,
          );
          for (const row of history) addVersion(db, row as unknown as Version);
          addVersion(db, { version: current + 1, note: `Restore version ${version}`, sql: '', ops: '{}' });
          check(db);
        });
        await backup(db, this.#path);
      } finally {
        db.close();
        remove(draft);
      }
      this.#committed();
      this.#prune();
      return toJson({ app: this.#name, version: current + 1, restored: version });
    });
  }

  #restorable(): number[] {
    const version = this.version();
    return snapshotVersions(this.#snapshots).filter((v) => v < version);
  }

  async #snapshot(version: number): Promise<void> {
    remove(this.#tmp);
    await backup(this.#db, this.#tmp);
    Deno.mkdirSync(this.#snapshots, { recursive: true });
    Deno.renameSync(this.#tmp, `${this.#snapshots}/${version}.db`);
  }

  /** Only after a commit: a failed change must not cost an old snapshot. */
  #prune(): void {
    const kept = this.#restorable().slice(-SNAPSHOTS_KEPT);
    for (const version of snapshotVersions(this.#snapshots)) {
      if (!kept.includes(version)) remove(`${this.#snapshots}/${version}.db`);
    }
  }

  /** Keeps everything else out while `work` awaits, so nothing is written between a snapshot and its migration. */
  async #exclusively<T>(work: () => Promise<T>): Promise<T> {
    while (this.#busy) await this.#busy;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.#busy = promise;
    try {
      return await work();
    } finally {
      this.#busy = undefined;
      resolve();
    }
  }

  async #whenIdle<T>(work: () => T): Promise<T> {
    while (this.#busy) await this.#busy;
    return work();
  }

  #committed(): void {
    this.#commits++;
    for (const wake of this.#sleepers) wake();
  }

  /** Returns at once if anything was committed since `seen`, so no write falls between reading and sleeping. */
  async #sleepUntilCommit(seen: number, hold: AbortSignal): Promise<void> {
    if (this.#commits !== seen || hold.aborted) return;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.#sleepers.add(resolve);
    hold.addEventListener('abort', () => resolve(), { once: true });
    await promise;
    this.#sleepers.delete(resolve);
  }
}

function applyMigration(
  path: string,
  { app, base, note, sql = '', ops = {}, dryRun = false }: Migration,
): string {
  refuseNul(sql);
  if (note.length > MAX_NOTE) throw new Error(`a note is up to ${MAX_NOTE} characters`);
  // SQLite's advice for schema changes: with foreign keys on, dropping a table to rebuild it would cascade.
  const db = open(path, { enableForeignKeyConstraints: false });
  try {
    if (base === 0) db.exec('pragma journal_mode = wal');
    return transaction(db, dryRun ? 'rollback' : 'commit', () => {
      if (base === 0) db.exec(SYSTEM_TABLES);
      const before = checkOperations(db);
      guarded(db, migrationRule, () => db.exec(sql));
      for (const [name, value] of Object.entries(ops)) setOperation(db, name, value);
      addVersion(db, { version: base + 1, note, sql, ops: JSON.stringify(ops) });
      const isTouched = ({ name }: CheckedOperation) => Object.hasOwn(ops, name);
      const operations = check(db, before.filter((operation) => !isTouched(operation)));
      const changed = operations.filter(isTouched).map(({ sql: _, ...operation }) => operation);
      return toJson({ app, version: base + 1, dryRun, operations: changed });
    });
  } finally {
    db.close();
  }
}

function setOperation(db: DatabaseSync, name: string, sql: unknown): void {
  if (!/^[A-Za-z][\w-]{0,63}$/.test(name)) {
    throw new Error(
      `"${name}": an operation name is up to 64 letters, digits, _ and -, and starts with a letter`,
    );
  }
  if (sql === null) {
    const { changes } = db.prepare('delete from _operations where name = ?').run(name);
    if (changes === 0) throw new Error(`there is no operation "${name}" to remove`);
  } else if (typeof sql === 'string') {
    db.prepare('insert or replace into _operations (name, sql) values (?, ?)').run(name, sql);
  } else {
    throw new Error(`"${name}" must be SQL, or null to remove it`);
  }
}

/** Everything that must hold before a new version is committed. `untouched` operations must keep their columns. */
function check(db: DatabaseSync, untouched: CheckedOperation[] = []): CheckedOperation[] {
  const reserved = db.prepare(
    `select name from sqlite_schema where sql is not null and (name glob '_*' or tbl_name glob '_*')
       and name not in ('_operations', '_versions') and name not glob '_litestream_*'`,
  ).get();
  if (reserved) {
    throw new Error(`${reserved.name}: names starting with _, and what belongs to them, are reserved`);
  }
  // Operations run on another connection, where these do not exist.
  const temporary = db.prepare('select name from sqlite_temp_schema').get();
  if (temporary) throw new Error(`${temporary.name} is temporary; drop it before the end of the migration`);
  const orphan = db.prepare('pragma foreign_key_check').get();
  if (orphan) {
    throw new Error(`a row in ${orphan.table} refers to a row in ${orphan.parent} that does not exist`);
  }
  const operations = checkOperations(db);
  const broken = operations.filter((operation) => operation.error);
  if (broken.length) throw new Error(broken.map(({ name, error }) => `${name}: ${error}`).join('\n'));
  for (const { name, columns = [] } of untouched) {
    const now = operations.find((operation) => operation.name === name)?.columns ?? [];
    if (now.join() !== columns.join()) {
      throw new Error(
        `${name} would return ${now.join(', ')} instead of ${
          columns.join(', ')
        }; if that is meant, include it in ops`,
      );
    }
  }
  return operations;
}

export interface CheckedOperation {
  name: string;
  sql: string;
  tool?: 'query' | 'mutate';
  args?: string[];
  columns?: string[];
  error?: string;
}

export function checkOperations(db: DatabaseSync): CheckedOperation[] {
  return db.prepare('select name, sql from _operations order by name').all().map((row) => {
    const { name, sql } = row as { name: string; sql: string };
    try {
      const operation = compile(db, sql);
      const { params, columns } = operation;
      return { name, tool: toolFor(operation), args: params, columns, sql };
    } catch (error) {
      return { name, error: message(error), sql };
    }
  });
}

const toolFor = (operation: Operation) => operation.writes ? 'mutate' : 'query';

interface Version {
  version: number;
  at?: string;
  note: string;
  sql: string;
  ops: string;
}

function addVersion(
  db: DatabaseSync,
  { version, at = new Date().toISOString(), note, sql, ops }: Version,
): void {
  db.prepare('insert into _versions (version, at, note, sql, ops) values (?, ?, ?, ?, ?)')
    .run(version, at, note, sql, ops);
}

export function latestVersion(db: DatabaseSync): { version: number; at: string; note: string } {
  return db.prepare('select version, at, note from _versions order by version desc limit 1').get() as never;
}

function totalChanges(db: DatabaseSync): number {
  return db.prepare('select total_changes() as n').get()!.n as number;
}

function transaction<T>(db: DatabaseSync, end: 'commit' | 'rollback', work: () => T): T {
  db.exec('begin immediate');
  try {
    const result = work();
    db.exec(end);
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('rollback');
    throw error;
  }
}

export function open(path: string, options: DatabaseSyncOptions = {}): DatabaseSync {
  return new DatabaseSync(path, { timeout: 5000, defensive: true, ...options });
}

export function snapshotVersions(dir: string): number[] {
  try {
    return [...Deno.readDirSync(dir)].map((file) => parseInt(file.name)).sort((a, b) => a - b);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return [];
    throw error;
  }
}

function remove(path: string): void {
  try {
    Deno.removeSync(path, { recursive: true });
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}

export const message = (error: unknown) => error instanceof Error ? error.message : String(error);
