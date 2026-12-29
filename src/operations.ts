/// <reference path="./sqlite.d.ts" />
/** What SQL is allowed to do here, and running the operations that are made of it. */

import { constants as sqlite, type DatabaseSync, type StatementSync } from 'node:sqlite';

/** Claude drops tool results over about 150,000 characters. */
export const MAX_RESULT = 140_000;

export type Args = Record<string, unknown>;
type Statement = { sql: string; params: string[] };
type Rule = (action: number, subject: string, target: string) => string | undefined;

export interface Operation {
  writes: boolean;
  params: string[];
  columns: string[];
  statements: Statement[];
}

const WRITES = new Set([sqlite.SQLITE_INSERT, sqlite.SQLITE_UPDATE, sqlite.SQLITE_DELETE]);
const READS = new Set([
  sqlite.SQLITE_SELECT,
  sqlite.SQLITE_READ,
  sqlite.SQLITE_FUNCTION,
  sqlite.SQLITE_RECURSIVE,
]);
const NEVER = new Set([
  sqlite.SQLITE_TRANSACTION,
  sqlite.SQLITE_SAVEPOINT,
  sqlite.SQLITE_ATTACH,
  sqlite.SQLITE_DETACH,
]);
const HARMLESS_PRAGMAS = new Set([
  'data_version',
  'foreign_key_check',
  'foreign_key_list',
  'index_info',
  'index_list',
  'index_xinfo',
  'integrity_check',
  'quick_check',
  'table_info',
  'table_list',
  'table_xinfo',
]);

const ROWS_ONLY = 'an operation can only select, insert, update and delete';

const isReserved = (name: string) => name.startsWith('_');

const operationRule = (mayWrite: boolean): Rule => (action, subject) => {
  if (isReserved(subject)) return `${subject} is reserved for the server`;
  // These read like tables, but ask for permission only once they run.
  if (subject.toLowerCase().startsWith('pragma_')) return ROWS_ONLY;
  if (READS.has(action) || (mayWrite && WRITES.has(action))) return;
  // Full-text search asks for this by itself.
  if (action === sqlite.SQLITE_PRAGMA && subject === 'data_version') return;
  return ROWS_ONLY;
};

export const inspectRule: Rule = (action, subject) => {
  if (NEVER.has(action)) return 'transactions and attach are not available here';
  if (action === sqlite.SQLITE_PRAGMA && !HARMLESS_PRAGMAS.has(subject.toLowerCase())) {
    return `pragma ${subject} is not available here`;
  }
};

export const migrationRule: Rule = (action, subject, target) => {
  if (isReserved(subject)) return `${subject} is reserved for the server`;
  if (action === sqlite.SQLITE_ALTER_TABLE && isReserved(target)) {
    return `${target} is reserved for the server`;
  }
  return inspectRule(action, subject, target);
};

/** Runs `work` with SQLite asking `rule` about everything it does, and explains a refusal. */
export function guarded<T>(db: DatabaseSync, rule: Rule, work: () => T): T {
  let refusal: string | undefined;
  db.setAuthorizer((action, subject, target) => {
    const reason = rule(action, subject ?? '', target ?? '');
    refusal ??= reason;
    return reason ? sqlite.SQLITE_DENY : sqlite.SQLITE_OK;
  });
  try {
    return work();
  } catch (error) {
    throw refusal ? new Error(refusal) : error;
  } finally {
    db.setAuthorizer(null);
  }
}

// Just enough of SQLite's grammar to find parameters and the ends of statements: words, the four kinds of
// quotes, comments, parameters, and anything else one character at a time.
const TOKENS =
  /[\w\u0080-\uffff][\w$\u0080-\uffff]*|'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|--[^\n]*|\/\*[^]*?(?:\*\/|$)|[:@$#](?:[\w$\u0080-\uffff]|::|\([^\s)]*\))+|\?\d*|\s+|[^]/g;

/** Splits SQL into statements, leaving out empty ones, which crash Deno's SQLite. */
export function split(sql: string): Statement[] {
  refuseNul(sql);
  const statements: Statement[] = [];
  let text = '', params = new Set<string>(), empty = true;
  const finish = () => {
    if (!empty) statements.push({ sql: text.trim(), params: [...params] });
    text = '', params = new Set(), empty = true;
  };
  for (const [token] of sql.matchAll(TOKENS)) {
    if (token === ';') {
      finish();
      continue;
    }
    text += token;
    if (/^(\s|--|\/\*)/.test(token)) continue;
    empty = false;
    if (/^(\?|[:@$#].)/.test(token)) {
      if (!/^:[A-Za-z_]\w*$/.test(token)) throw new Error(`write parameters as :name, not ${token}`);
      params.add(token.slice(1));
    }
  }
  finish();
  return statements;
}

/** Works out what an operation does and checks that it is allowed to. */
export function compile(db: DatabaseSync, sql: string): Operation {
  const statements = split(sql);
  if (statements.length === 0) throw new Error('it has no SQL');
  let writes = 0;
  let columns: string[] = [];
  const mayWriteRule = operationRule(true);
  const rule: Rule = (action, subject, target) => {
    if (WRITES.has(action)) writes++;
    return mayWriteRule(action, subject, target);
  };
  guarded(db, rule, () => {
    for (const { sql } of statements) {
      const before = writes;
      columns = columnNames(db.prepare(sql));
      // Such as VACUUM, which only asks for permission once it runs.
      if (writes === before && columns.length === 0) throw new Error(ROWS_ONLY);
    }
  });
  if (writes === 0 && statements.length > 1) {
    throw new Error('an operation that only reads must be one statement');
  }
  const params = [...new Set(statements.flatMap((statement) => statement.params))];
  return { writes: writes > 0, params, columns, statements };
}

/** Runs a compiled operation and returns the rows of its last statement as JSON. */
export function run(db: DatabaseSync, operation: Operation, args: Args): string {
  checkArgs(operation.params, args);
  return guarded(db, operationRule(operation.writes), () => {
    let rows = '[]';
    for (const { sql, params } of operation.statements) {
      rows = fetch(db, { sql, params }, args);
    }
    return rows;
  });
}

/** Refuses arguments that are not used, which would otherwise be lost in silence, and asks for those missing. */
export function checkArgs(params: string[], args: Args): void {
  const unused = Object.keys(args).filter((name) => !params.includes(name));
  if (unused.length) throw new Error(`it does not use: ${unused.join(', ')}`);
  const missing = params.filter((name) => !Object.hasOwn(args, name));
  if (missing.length) throw new Error(`it also needs: ${missing.join(', ')}`);
}

/** Runs one statement to the end and returns its rows as JSON. */
export function fetch(db: DatabaseSync, { sql, params }: Statement, args: Args): string {
  const values = Object.fromEntries(params.map((name) => [name, toSql(args[name])]));
  const statement = db.prepare(sql);
  columnNames(statement);
  statement.setReadBigInts(true);
  // Not iterate(): in Deno 2.9 that ends quietly where all() throws, so a failed write would look like a success.
  return toJson(statement.all(values));
}

/** The names of a statement's columns, which must differ: rows are objects, so one of two would vanish. */
function columnNames(statement: StatementSync): string[] {
  const names = statement.columns().map((column) => column.name);
  const twice = names.find((name, i) => names.indexOf(name) !== i);
  if (twice !== undefined) throw new Error(`two columns are named ${twice}; rename one with "as"`);
  return names;
}

/** Makes JSON of a result, or refuses if it would not arrive as it is. */
export function toJson(result: unknown): string {
  const json = JSON.stringify(result, (column, value) => {
    // Beyond 2^53 JSON would change digits. Text keeps them, and keeps one such number from hiding a whole list.
    if (typeof value === 'bigint') return Number.isSafeInteger(Number(value)) ? Number(value) : String(value);
    if (value instanceof Uint8Array) {
      throw new Error(`${column} is a blob, which JSON cannot hold; use hex(${column})`);
    }
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new Error(`${column} is infinite, which JSON cannot hold`);
    }
    return value;
  });
  if (json.length > MAX_RESULT) {
    throw new Error(`the result is over ${MAX_RESULT} characters; select fewer columns or add a limit`);
  }
  return json;
}

type SqlValue = string | number | bigint | null;

function toSql(value: unknown): SqlValue {
  if (typeof value === 'boolean') return value ? 1n : 0n;
  // Deno binds every number as REAL, so 1 would be stored as 1.0 where the column lets it.
  if (Number.isSafeInteger(value)) return BigInt(value as number);
  if (value !== null && typeof value === 'object') {
    return JSON.stringify(value, (_, inner) => refuseLossy(inner));
  }
  return refuseLossy(value) as SqlValue;
}

/** Refuses what would not be stored as it was sent. In JSON too, as json_each could take it out again. */
function refuseLossy(value: unknown): unknown {
  if (typeof value === 'string') return refuseNul(value);
  if (typeof value === 'number' && (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER)) {
    throw new Error('a number is beyond 2^53, where digits get lost; send it as text');
  }
  return value;
}

/** Deno hands text to and from SQLite in a way that ends at the first NUL character. */
export function refuseNul(text: string): string {
  if (text.includes('\0')) throw new Error('text cannot contain a NUL character');
  return text;
}
