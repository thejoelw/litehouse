/** The tools of the two endpoints. Claude reads the descriptions; nothing else tells it how this works. */

import type { Apps, Migration } from './apps.ts';
import type { Args } from './operations.ts';

type Property = { type: 'string' | 'integer' | 'boolean' | 'object'; description: string };

export interface Tool {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, Property>;
    required: string[];
    additionalProperties: false;
  };
  annotations: Record<string, boolean>;
  /** Returns JSON text. */
  // deno-lint-ignore no-explicit-any
  call: (input: any, signal: AbortSignal) => string | Promise<string>;
}

const READS = { readOnlyHint: true, openWorldHint: false };
const WRITES = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };

const app: Property = { type: 'string', description: 'The app, such as "chores".' };
const operation: Property = { type: 'string', description: 'The operation, as listed by describe.' };
const args: Property = {
  type: 'object',
  description:
    'A value for each of its parameters, no more and no fewer. Arrays and objects arrive as JSON text. Send whole numbers beyond 2^53 as text; they come back as text too.',
};

export function tools(apps: Apps): { apps: Tool[]; admin: Tool[] } {
  return {
    apps: [
      {
        name: 'query',
        description:
          'Run an operation that reads. Returns {etag, data}, where data is the rows. Pass the etag back ' +
          'to wait: the call then holds until the result changes, or for 25 seconds, after which it returns {etag} alone.',
        inputSchema: schema({ app, name: operation, args, etag: text('The etag of the result you have.') }, [
          'app',
          'name',
        ]),
        annotations: READS,
        call: (input: { app: string; name: string; args?: Args; etag?: string }, signal) =>
          apps.query(input.app, input.name, input.args ?? {}, input.etag, signal),
      },
      {
        name: 'mutate',
        description:
          'Run an operation that writes, in one transaction. Returns {changes, data}: how many rows ' +
          'changed, triggers included, and the rows its last statement returned. If the call fails without an answer ' +
          'it may still have run.',
        inputSchema: schema({ app, name: operation, args }, ['app', 'name']),
        annotations: WRITES,
        call: (input: { app: string; name: string; args?: Args }) =>
          apps.mutate(input.app, input.name, input.args ?? {}),
      },
    ],
    admin: [
      {
        name: 'describe',
        description:
          'Without an app, list the apps. With one, return its version, schema, operations and history. ' +
          'Do this before migrating.',
        inputSchema: schema({ app }, []),
        annotations: READS,
        call: (input: { app?: string }) => apps.describe(input.app),
      },
      {
        name: 'inspect',
        description:
          "Run one read-only SQL statement on an app's database. Besides its own tables there are " +
          '_operations (name, sql) and _versions (version, at, note, sql, ops).',
        inputSchema: schema({
          app,
          sql: text('One select, explain or informational pragma, with :named parameters if you like.'),
          args,
        }, [
          'app',
          'sql',
        ]),
        annotations: READS,
        call: (input: { app: string; sql: string; args?: Args }) =>
          apps.inspect(input.app, input.sql, input.args ?? {}),
      },
      {
        name: 'migrate',
        description:
          `Change an app's schema, data and operations in one transaction, after a snapshot. With base 0 \
and a new name, create the app. Nothing is changed if any part fails, any operation no longer works, or one that is not in ops would return other columns.

Artifact pages can only run the app's operations, so together these are what a page may do. An operation is SQL with \
:named parameters. If it only reads, pages call it with query and it is one statement. If it writes, they call it with \
mutate, it may be several statements, and the rows of the last are returned. Give every column of a result its own name.

Make tables strict. Let the page create ids (crypto.randomUUID()) and insert with "on conflict (id) do nothing", so \
that it can safely repeat a write whose answer was lost. Pass the time in as a parameter instead of using "now" in a \
query, whose result would otherwise change by itself.`,
        inputSchema: schema({
          app,
          base: {
            type: 'integer',
            description: 'The version this builds on, from describe. 0 creates the app.',
          },
          note: text('What this changes and why, for the history.'),
          sql: text('Schema and data changes: any statements except transactions, attach and most pragmas.'),
          ops: {
            type: 'object',
            description: 'Operations to add or replace, as {name: SQL}. null removes one. The others stay.',
          },
          dryRun: { type: 'boolean', description: 'Try all of it and then undo it.' },
        }, ['app', 'base', 'note']),
        annotations: WRITES,
        call: (input: Migration) => apps.migrate(input),
      },
      {
        name: 'restore',
        description:
          'Bring back an app, with its data and operations, as it was when the given version was ' +
          'replaced. Everything written since is lost from the app but kept in a snapshot: this creates a new ' +
          'version, and restoring the one before it undoes the restore. describe says which versions are restorable.',
        inputSchema: schema(
          { app, version: { type: 'integer', description: 'The version to bring back.' } },
          ['app', 'version'],
        ),
        annotations: WRITES,
        call: (input: { app: string; version: number }) => apps.restore(input.app, input.version),
      },
    ],
  };
}

function text(description: string): Property {
  return { type: 'string', description };
}

function schema(properties: Record<string, Property>, required: string[]): Tool['inputSchema'] {
  return { type: 'object', properties, required, additionalProperties: false };
}

/** Checks a tool's input against its schema. */
export function validate(
  { properties, required }: Tool['inputSchema'],
  input: Record<string, unknown>,
): void {
  for (const name of required) {
    if (input[name] === undefined) throw new Error(`${name} is required`);
  }
  for (const [name, value] of Object.entries(input)) {
    if (!Object.hasOwn(properties, name)) throw new Error(`there is no input "${name}"`);
    if (typeOf(value) !== properties[name].type) {
      throw new Error(`${name} must be of type ${properties[name].type}`);
    }
  }
}

function typeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return Number.isSafeInteger(value) ? 'integer' : typeof value;
}
