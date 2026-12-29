import { assertEquals, assertRejects } from '@std/assert';

import { NOTES, startServer } from './helpers.ts';

async function withNotes(
  work: (server: Awaited<ReturnType<typeof startServer>>) => Promise<void>,
  holdMs = 300,
) {
  const server = await startServer(holdMs);
  try {
    await server.admin('migrate', NOTES);
    await work(server);
  } finally {
    await server.stop();
  }
}

const files = (dir: string) => [...Deno.readDirSync(dir)].map((file) => file.name).sort();

Deno.test('query, mutate and the tool each operation belongs to', () =>
  withNotes(async ({ query, mutate }) => {
    assertEquals(await mutate('notes', 'add', { id: 'a', body: 'x' }), { changes: 1, data: [] });
    assertEquals(await mutate('notes', 'add', { id: 'a', body: 'again' }), { changes: 0, data: [] });
    assertEquals((await query('notes', 'list')).data, [{ id: 'a', body: 'x' }]);
    assertEquals(await mutate('notes', 'remove', { id: 'a' }), { changes: 1, data: [{ id: 'a' }] });
    await assertRejects(() => query('notes', 'add', { id: 'b', body: '' }), Error, 'call it with mutate');
    await assertRejects(() => mutate('notes', 'list'), Error, 'call it with query');
    await assertRejects(() => query('notes', 'nope'), Error, 'no operation "nope"');
    await assertRejects(() => query('nope', 'list'), Error, 'no app "nope"');
    await assertRejects(() => query('../snapshots/notes/1', 'list'), Error, 'no app');
    await assertRejects(() => query('notes', 'list', { extra: 1 }), Error, 'list: it does not use: extra');
  }));

Deno.test('a failing write leaves nothing behind', () =>
  withNotes(async ({ admin, query, mutate }) => {
    const two = `insert into note (id, body) values (:id, 'first');
      insert into note (id, body) values (:id, 'second') returning id`;
    await admin('migrate', { app: 'notes', base: 1, note: 'Two', ops: { two } });
    await assertRejects(() => mutate('notes', 'two', { id: 'a' }), Error, 'UNIQUE');
    const long = `insert into note (id, body) values ('long', printf('%200000d', 1)) returning body`;
    await admin('migrate', { app: 'notes', base: 2, note: 'Long', ops: { long } });
    await assertRejects(() => mutate('notes', 'long'), Error, 'limit');
    assertEquals((await query('notes', 'count')).data, [{ n: 0 }]);
    await mutate('notes', 'add', { id: 'b', body: 'still works' });
  }));

Deno.test('a failed migration changes nothing', () =>
  withNotes(async ({ admin, query, mutate, dir }) => {
    await mutate('notes', 'add', { id: 'a', body: 'x' });
    const before = await admin('describe', { app: 'notes' });
    const failures: [unknown, string][] = [
      [{ sql: 'alter table note add column z any; insert into nope values (1)' }, 'no such table: nope'],
      [{ sql: 'alter table note rename column body to text' }, 'add: '],
      [{ sql: 'drop table note' }, 'list: no such table'],
      [{ ops: { bad: 'select nope from note' } }, 'bad: no such column: nope'],
      [{ ops: { bad: 'drop table note' } }, 'bad: an operation can only'],
      [{ ops: { bad: '-- nothing' } }, 'bad: it has no SQL'],
      [{ ops: { bad: 1 } }, 'must be SQL, or null'],
      [{ ops: { '1x': 'select 1 as a' } }, 'an operation name is'],
      [{ ops: { nope: null } }, 'no operation "nope" to remove'],
      [{ sql: 'delete from note; commit; begin' }, 'not available'],
      [{ sql: 'pragma writable_schema = on' }, 'pragma writable_schema is not available'],
      [{ sql: "attach 'x.db' as x" }, 'not available'],
      [{ sql: 'delete from _versions' }, 'reserved'],
      [{ sql: 'create table _mine (a)' }, 'reserved'],
      [
        { sql: "create trigger x after insert on _versions begin update _versions set note = 'forged'; end" },
        'x: names starting with _',
      ],
      [
        { sql: 'create temp table scratch (a)', ops: { bad: 'select a from scratch' } },
        'scratch is temporary',
      ],
      [{ sql: 'create table one (a);\0 create table two (a)' }, 'NUL'],
      [{ sql: 'alter table note rename to _note; create table note (id, body)' }, 'reserved'],
      [
        { sql: 'create table child (n text references note) strict; insert into child values (1)' },
        'a row in child',
      ],
      [{ note: 'x'.repeat(1001) }, 'a note is up to 1000'],
      [{ base: 0 }, 'exists, at version 1'],
      [{ base: 2 }, 'is at version 1, not 2'],
    ];
    for (const [change, reason] of failures) {
      const attempt = { app: 'notes', base: 1, note: 'Broken', ...change as object };
      await assertRejects(() => admin('migrate', attempt), Error, reason, JSON.stringify(change));
      await assertRejects(() => admin('migrate', { ...attempt, dryRun: true }), Error, reason);
    }
    assertEquals(await admin('describe', { app: 'notes' }), before);
    assertEquals((await query('notes', 'list')).data, [{ id: 'a', body: 'x' }]);
    await mutate('notes', 'add', { id: 'b', body: 'y' });
    assertEquals(files(`${dir}/tmp`), []);
  }));

Deno.test('a migration cannot change what an operation it does not mention returns', () =>
  withNotes(async ({ admin, query }) => {
    const all = 'select * from note';
    await admin('migrate', { app: 'notes', base: 1, note: 'All', ops: { all } });
    const change = { app: 'notes', base: 2, note: 'Color', sql: 'alter table note add column color text' };
    const reason = 'all would return id, body, color instead of id, body';
    await assertRejects(() => admin('migrate', change), Error, reason);
    await admin('migrate', { ...change, ops: { all } });
    assertEquals((await query('notes', 'all')).data, []);
    const { operations } = await admin('describe', { app: 'notes' });
    assertEquals(operations.find((o: { name: string }) => o.name === 'all').columns, ['id', 'body', 'color']);
  }));

Deno.test('a dry run reports and changes nothing, also for a new app', () =>
  withNotes(async ({ admin, dir }) => {
    const change = { app: 'notes', base: 1, note: 'Drop', sql: 'drop table note', dryRun: true };
    const ops = { list: null, count: null, add: null, remove: null, one: 'select 1 as one' };
    const report = await admin('migrate', { ...change, ops });
    assertEquals(report.operations, [{ name: 'one', tool: 'query', args: [], columns: ['one'] }]);
    assertEquals((await admin('describe', { app: 'notes' })).version, 1);
    await admin('migrate', { ...NOTES, app: 'other', dryRun: true });
    assertEquals(files(`${dir}/apps`).filter((name) => name.endsWith('.db')), ['notes.db']);
    assertEquals(files(dir), ['apps', 'tmp']);
  }));

Deno.test('creating an app: bad names, bad SQL and existing apps are refused', () =>
  withNotes(async ({ admin, dir }) => {
    for (const app of ['../x', 'A', '', 'a b', 'a.db', '-a', 'x'.repeat(49)]) {
      await assertRejects(() => admin('migrate', { ...NOTES, app }), Error, 'an app name is');
    }
    await assertRejects(() => admin('migrate', { ...NOTES, app: 'broken', sql: 'nope' }), Error, 'syntax');
    await assertRejects(() => admin('migrate', { ...NOTES, app: 'new', base: 1 }), Error, 'no app "new"');
    assertEquals((await admin('describe')).map((app: { app: string }) => app.app), ['notes']);
    assertEquals(files(`${dir}/tmp`), [], 'a failed first migration leaves no file');
    await admin('migrate', { ...NOTES, app: 'broken' });
    assertEquals(files(`${dir}/apps`).includes('broken.db'), true);
  }));

Deno.test('rebuilding a parent table keeps the rows that cascade from it', () =>
  withNotes(async ({ admin, mutate, query }) => {
    const sql = 'create table tag (note text not null references note on delete cascade, name text) strict';
    const ops = {
      tag: 'insert into tag (note, name) values (:note, :name)',
      tags: 'select note, name from tag',
    };
    await admin('migrate', { app: 'notes', base: 1, note: 'Tags', sql, ops });
    await mutate('notes', 'add', { id: 'a', body: 'x' });
    await mutate('notes', 'tag', { note: 'a', name: 'red' });
    const rebuild = `create table new (id text primary key, body text not null default '') strict;
      insert into new select id, body from note; drop table note; alter table new rename to note`;
    await admin('migrate', { app: 'notes', base: 2, note: 'Rebuild', sql: rebuild });
    assertEquals((await query('notes', 'tags')).data, [{ note: 'a', name: 'red' }]);
    await assertRejects(() => mutate('notes', 'tag', { note: 'nope', name: '' }), Error, 'FOREIGN KEY');
    await mutate('notes', 'remove', { id: 'a' });
    assertEquals((await query('notes', 'tags')).data, []);
  }));

Deno.test('restore brings back data and operations, and can be undone', () =>
  withNotes(async ({ admin, query, mutate, dir }) => {
    await mutate('notes', 'add', { id: 'a', body: 'one' });
    const change = {
      sql: 'alter table note add column color text',
      ops: { count: null, colors: 'select color from note' },
    };
    await admin('migrate', { app: 'notes', base: 1, note: 'Color', ...change });
    await mutate('notes', 'add', { id: 'b', body: 'two' });

    for (const version of [0, 2, 3, -1]) {
      await assertRejects(() => admin('restore', { app: 'notes', version }), Error, 'these can: 1');
    }
    assertEquals(await admin('restore', { app: 'notes', version: 1 }), {
      app: 'notes',
      version: 3,
      restored: 1,
    });
    assertEquals((await query('notes', 'list')).data, [{ id: 'a', body: 'one' }]);
    assertEquals((await query('notes', 'count')).data, [{ n: 1 }]);
    await assertRejects(() => query('notes', 'colors'), Error, 'no operation');
    const { history } = await admin('describe', { app: 'notes' });
    assertEquals(history.map((v: { version: number; note: string }) => [v.version, v.note]), [
      [3, 'Restore version 1'],
      [2, 'Color'],
      [1, 'Create'],
    ]);

    await admin('restore', { app: 'notes', version: 2 });
    assertEquals((await query('notes', 'colors')).data, [{ color: null }, { color: null }]);
    assertEquals((await admin('describe', { app: 'notes' })).version, 4);
    await admin('migrate', { app: 'notes', base: 4, note: 'Goes on' });
    assertEquals(files(`${dir}/tmp`), []);
  }));

Deno.test('old snapshots are pruned, and the oldest one left can still be restored', () =>
  withNotes(async ({ admin, dir }) => {
    for (let base = 1; base <= 23; base++) {
      await admin('migrate', { app: 'notes', base, note: `v${base + 1}` });
    }
    assertEquals(files(`${dir}/snapshots/notes`).length, 20);
    const failing = { app: 'notes', base: 24, note: 'Broken', sql: 'nope' };
    await assertRejects(() => admin('migrate', failing), Error, 'syntax');
    await assertRejects(() => admin('restore', { app: 'notes', version: 3 }), Error, 'cannot be restored');
    await admin('restore', { app: 'notes', version: 4 });
    assertEquals((await admin('describe', { app: 'notes' })).version, 25);
  }));

Deno.test('a snapshot has exactly the writes that came before its migration', () =>
  withNotes(async ({ admin, query, mutate }) => {
    let next = 0;
    const add = () => mutate('notes', 'add', { id: `n${next++}`, body: '' });
    // The migration itself records how many rows it found.
    const change = {
      sql: 'create table found as select count(*) as n from note',
      ops: { found: 'select n from found' },
    };
    const [, ...writes] = await Promise.all([
      admin('migrate', { app: 'notes', base: 1, note: 'Meanwhile', ...change }),
      ...Array.from({ length: 40 }, async (_, i) => {
        await new Promise((resolve) => setTimeout(resolve, i / 2));
        return add();
      }),
    ]);
    assertEquals(writes.filter((r) => r.changes === 1).length, 40);
    assertEquals((await query('notes', 'count')).data, [{ n: 40 }]);
    const { data: found } = await query('notes', 'found');
    await admin('restore', { app: 'notes', version: 1 });
    assertEquals((await query('notes', 'count')).data, found);
    await admin('restore', { app: 'notes', version: 2 });
    assertEquals(
      (await query('notes', 'count')).data,
      [{ n: 40 }],
      'undoing the restore brings back every write',
    );
  }));

Deno.test('of two migrations from the same base, one wins', () =>
  withNotes(async ({ admin }) => {
    const attempt = (note: string) => admin('migrate', { app: 'notes', base: 1, note });
    const results = await Promise.allSettled([attempt('a'), attempt('b'), attempt('c')]);
    assertEquals(results.map((r) => r.status).sort(), ['fulfilled', 'rejected', 'rejected']);
    const creates = await Promise.allSettled(
      ['d', 'e'].map((note) => admin('migrate', { ...NOTES, app: 'two', note })),
    );
    assertEquals(creates.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  }));

Deno.test('inspect reads anything and changes nothing', () =>
  withNotes(async ({ admin, mutate, query }) => {
    await mutate('notes', 'add', { id: 'a', body: 'x' });
    const inspect = (sql: string) => admin('inspect', { app: 'notes', sql });
    assertEquals(await inspect('select body from note; -- done'), [{ body: 'x' }]);
    assertEquals((await inspect('select name from _operations')).length, 4);
    await assertRejects(() => inspect('select 1 as a, 2 as a'), Error, 'two columns are named a');
    assertEquals((await inspect('PRAGMA TABLE_INFO(note)')).length, 2);
    assertEquals((await inspect('explain query plan select * from note')).length, 1);
    const byId = { app: 'notes', sql: 'select body from note where id = :id' };
    assertEquals(await admin('inspect', { ...byId, args: { id: 'a' } }), [{ body: 'x' }]);
    await assertRejects(() => admin('inspect', byId), Error, 'also needs: id');
    for (
      const sql of [
        'delete from note',
        "insert into note values ('b', '') returning id",
        'pragma journal_mode = delete',
        'pragma user_version = 3',
        "attach 'x' as x",
        'begin',
        'create table x (a)',
        'vacuum',
        "vacuum into '/tmp/stolen.db'",
        'select 1; delete from note',
        '',
      ]
    ) await assertRejects(() => inspect(sql), Error, undefined, sql);
    assertEquals((await query('notes', 'count')).data, [{ n: 1 }]);
  }));

Deno.test('an app too big to describe in full is described without its SQL', () =>
  withNotes(async ({ admin }) => {
    const ops = Object.fromEntries(
      Array.from({ length: 60 }, (_, i) => [`op${i}`, `select id from note -- ${'x'.repeat(2500)}`]),
    );
    const { operations } = await admin('migrate', { app: 'notes', base: 1, note: 'Many', ops });
    assertEquals(operations.length, 60, 'only the changed ones');
    const described = await admin('describe', { app: 'notes' });
    assertEquals([described.operations.length, described.operations[0].sql], [64, undefined]);

    const tooMany = Object.fromEntries(
      Array.from({ length: 2800 }, (_, i) => [`x${i}`, 'select id from note']),
    );
    await assertRejects(
      () => admin('migrate', { app: 'notes', base: 2, note: 'x', ops: tooMany }),
      Error,
      'over',
    );
    assertEquals(
      (await admin('describe', { app: 'notes' })).version,
      2,
      'refused before the commit, not after',
    );
  }));

Deno.test('a new app does not inherit the snapshots of a deleted one', () =>
  withNotes(async ({ admin, dir }) => {
    Deno.mkdirSync(`${dir}/snapshots/old`, { recursive: true });
    Deno.writeTextFileSync(`${dir}/snapshots/old/7.db`, '');
    await assertRejects(
      () => admin('migrate', { ...NOTES, app: 'old' }),
      Error,
      'snapshots of an earlier "old"',
    );
  }));

Deno.test('the log says what failed, but nothing of what is in the app', () =>
  withNotes(async ({ query, mutate }) => {
    const lines: unknown[] = [];
    const warn = console.warn;
    console.warn = (line) => lines.push(line);
    try {
      await assertRejects(() => mutate('notes', 'add', { secret: 1 }), Error, 'secret');
      await assertRejects(() => query('notes', 'a secret\nname'), Error);
    } finally {
      console.warn = warn;
    }
    assertEquals(lines, ['mutate notes add failed', 'query notes failed']);
  }));

Deno.test('after going back to a backup, newer snapshots do not crowd out new ones', () =>
  withNotes(async ({ admin, dir }) => {
    // What a restore from the replica leaves: the app at an old version, and snapshots from its lost future.
    Deno.mkdirSync(`${dir}/snapshots/notes`, { recursive: true });
    for (let version = 4; version < 24; version++) {
      Deno.writeTextFileSync(`${dir}/snapshots/notes/${version}.db`, '');
    }
    await admin('migrate', { app: 'notes', base: 1, note: 'On again' });
    assertEquals(files(`${dir}/snapshots/notes`), ['1.db']);
    await admin('restore', { app: 'notes', version: 1 });
  }));
