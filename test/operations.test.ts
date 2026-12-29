import { assertEquals, assertThrows } from '@std/assert';
import { DatabaseSync } from 'node:sqlite';

import { type Args, compile, run, split } from '../src/operations.ts';

function database(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(`create table t (a integer primary key, b any) strict; create table _operations (name text);
    create virtual table words using fts5(body)`);
  return db;
}

const execute = (sql: string, args: Args = {}, db = database()) =>
  JSON.parse(run(db, compile(db, sql), args));

Deno.test('split finds parameters and ends of statements, but not inside quotes and comments', () => {
  const sql = `select ':no;' as "a:no;", [b:no;], \`c:no;\`, 'it''s :no' -- :no;
    /* :no; */ from t where a = :yes; ; -- only a comment
    select x$y, '$.path' from é where b=:b2;/* open :no`;
  assertEquals(split(sql).map((s) => s.params), [['yes'], ['b2']]);
  assertEquals(split(' \n -- nothing \n ; /* here */ ;'), []);
});

Deno.test('only :name parameters are accepted', () => {
  for (
    const sql of [
      'select ?',
      'select ?1',
      'select @a',
      'select $a',
      'select :a::b',
      'select :a(b)',
      'select #a',
    ]
  ) {
    assertThrows(() => split(sql), Error, 'write parameters as :name');
  }
});

Deno.test('SQLite agrees with the lexer about parameters', () => {
  // Binding a name that SQLite does not know throws, so this fails if the lexer ever invents one.
  assertEquals(execute('select :a as a, :_b1 as b, :a || 1 as c', { a: 'x', _b1: null }), [{
    a: 'x',
    b: null,
    c: 'x1',
  }]);
});

Deno.test('whether an operation writes is worked out from what it does', () => {
  const db = database();
  const writes = (sql: string) => compile(db, sql).writes;
  assertEquals(writes('select * from t'), false);
  assertEquals(
    writes('with recursive n(i) as (select 1 union all select i + 1 from n limit 3) select i from n'),
    false,
  );
  assertEquals(writes('select body from words where words match :q'), false);
  assertEquals(writes('with x as (select 1 as a) insert into t (a) select a from x returning a'), true);
  assertEquals(writes('select 1 as one; delete from t'), true);
});

Deno.test('an operation cannot do anything but read and write rows', () => {
  const db = database();
  for (
    const sql of [
      'create table x (a)',
      'drop table t',
      'pragma user_version = 1',
      'attach ":memory:" as x',
      'commit',
      'insert into t (a) values (1); commit',
      'savepoint x',
      'vacuum',
      'select name from _operations',
      'delete from _operations',
      'insert into t (b) select name from _operations',
      '',
      '-- nothing',
      'select 1 as a; select 2 as b',
      'select 1 as a, 2 as a',
      'select nope from t',
      "select 'unfinished",
      'select load_extension(1)',
      "select name from pragma_table_info('t')",
      "select name from PRAGMA_table_info('t')",
      'select 1 as a;\0 delete from t',
    ]
  ) assertThrows(() => run(db, compile(db, sql), {}), Error, undefined, sql);
  assertEquals(db.isTransaction, false);
});

Deno.test('arguments must match the parameters exactly', () => {
  assertThrows(() => execute('select :a as a', { a: 1, b: 2, c: 3 }), Error, 'it does not use: b, c');
  assertThrows(() => execute('select :a as a, :b as b', { a: 1 }), Error, 'it also needs: b');
  assertThrows(() => execute('select :a as a', { constructor: 1 }), Error, 'does not use: constructor');
  assertThrows(() => execute('select :toString as a'), Error, 'also needs: toString');
});

Deno.test('JSON values keep their type', () => {
  const types = 'select typeof(:i) i, typeof(:r) r, typeof(:t) t, typeof(:n) n, :yes yes, :list ->> 1 second';
  const args = { i: 3e9, r: 1.5, t: 'x', n: null, yes: true, list: ['a', 'b'] };
  assertEquals(execute(types, args), [{
    i: 'integer',
    r: 'real',
    t: 'text',
    n: 'null',
    yes: 1,
    second: 'b',
  }]);
});

Deno.test('results that JSON cannot hold are refused, not mangled', () => {
  assertThrows(() => execute("select x'00' as picture"), Error, 'use hex(picture)');
  assertThrows(() => execute('select 9e999 as endless'), Error, 'endless is infinite');
  const many =
    'with recursive n(i) as (select 1 union all select i + 1 from n limit 1000000) select i from n';
  assertThrows(() => execute(many), Error, 'add a limit');
});

Deno.test('a multi-statement write returns the rows of its last statement', () => {
  const sql =
    'insert into t (a, b) values (:a, :b); update t set b = b + 1 where a = :a; select b from t where a = :a';
  assertEquals(execute(sql, { a: 1, b: 41 }), [{ b: 42 }]);
});

Deno.test('full-text search works', () => {
  const db = database();
  execute('insert into words (body) values (:body)', { body: 'hello there' }, db);
  assertEquals(execute('select body from words where words match :q', { q: 'hello' }, db), [{
    body: 'hello there',
  }]);
});

Deno.test('arguments that would be stored as something else are refused', () => {
  const add = (b: unknown) => execute('insert into t (b) values (:b) returning b', { b });
  for (const b of [2 ** 53, 2 ** 53 + 2, -(2 ** 53), 1e20]) {
    assertThrows(() => add(b), Error, 'send it as text');
  }
  assertThrows(() => add('before\0after'), Error, 'NUL');
  for (const b of [2 ** 53 - 1, -1, 0.1, 'é🎿', '', null]) assertEquals(add(b), [{ b }]);
  for (const b of [['a\0b'], { deep: [{ n: 2 ** 53 + 2 }] }]) assertThrows(() => add(b), Error);
  assertThrows(() => add(JSON.parse('1e999')), Error, 'beyond 2^53');
});

Deno.test('an operation that was found to read cannot write when it runs', () => {
  const db = database();
  const lying = { ...compile(db, 'insert into t (a) values (1)'), writes: false };
  assertThrows(() => run(db, lying, {}), Error, 'can only select');
  assertEquals(execute('select count(*) as n from t', {}, db), [{ n: 0 }]);
});

Deno.test('whole numbers beyond 2^53 come back as text, with every digit', () => {
  const db = database();
  const b = '9007199254740993';
  execute('insert into t (a, b) values (:b, 1)', { b }, db);
  assertEquals(execute('select a, b, -9007199254740991 as c from t', {}, db), [{
    a: b,
    b: 1,
    c: -9007199254740991,
  }]);
});
