# Design

Litehouse is a backend for Joel's Claude artifact apps: a house for SQLite files. Artifact pages cannot reach
the internet, only the viewer's claude.ai connectors, so the backend is a remote MCP server: one process, one
SQLite file per app, two endpoints.

| endpoint | who calls it              | tools                                       |
| -------- | ------------------------- | ------------------------------------------- |
| `/apps`  | the pages                 | `query`, `mutate`                           |
| `/admin` | Claude, in a conversation | `describe`, `inspect`, `migrate`, `restore` |

Compared with the prototype, `describe` without an app lists the apps, `mutate` also says how many rows
changed, and an operation's kind is worked out from its SQL.

## Decisions

**Deno, not Python.** The other services here are Deno, and it has the HTTP server, SQLite (with an authorizer
and the backup API), and a permission sandbox built in. Python would need a web framework and a virtualenv.
What Python does better is stopping a runaway query: its `sqlite3` has a progress handler and Deno's has none.
The systemd watchdog covers that (see "What can go wrong").

**Its own private repo, pinned as a submodule**, like gameofkings, bible and ikonic. The code has its own
tests and its own pace, and `infra/` stays units, Caddy snippets and scripts. The cost is a second commit to
deploy a change.

**Litestream at the `infra/` level.** One process already replicates every database on the host, and a second
would cost another ~20 MB on a machine that swaps. Litestream can watch a directory, so a new app is
replicated without a config change. The project's part is to keep live databases, and nothing else, in one
directory.

**No dependencies.** The MCP layer is by hand because the server needs five methods of it. The tests drive it
with the official client.

## Files

```
/root/data/litehouse/
  apps/<app>.db                 the live databases, and only those: Litestream watches this directory
  snapshots/<app>/<version>.db  the app as it was when that version was replaced
  tmp/                          files being prepared; emptied at start
```

An app's file holds everything about it: its tables, its operations (`_operations`) and its history
(`_versions`). Copying one file moves an app. Names starting with `_` are reserved for the server and
Litestream; neither operations nor migrations can touch them.

## Operations

An operation is a name and some SQL with `:named` parameters:

    todos   select id, title, done from todo where list = :list order by created
    add     insert into todo (id, list, title) values (:id, :list, :title) on conflict (id) do nothing

They are the permission layer: a page can run a named operation and nothing else. So the server decides what
one is allowed to be, both when it is saved and every time it runs:

- **Reading or writing is worked out, not declared.** SQLite's authorizer reports what a statement does.
  `query` refuses an operation that writes, and `mutate` refuses one that does not.
- **Reads are one statement; writes may be several**, run in one transaction. The rows of the last one are
  returned.
- **Arguments must match exactly.** An unused one is refused: a page still sending a renamed argument would
  otherwise lose data in silence. So is a missing one. Binding it as NULL relies on NOT NULL to catch it,
  which does nothing for an optional column or a `where`, and a page can always send null when it means it.
- **No DDL, PRAGMA, ATTACH or transaction control**, and no reserved tables.
- **Column names must be unique**, because rows are JSON objects and a duplicate would vanish silently.

JSON values bind as you would expect: whole numbers as INTEGER, booleans as 0/1, arrays and objects as JSON
text for `json_each`. Nothing is changed in silence on the way. A whole number beyond 2^53 comes back as text
and must be sent as text, since JSON numbers lose its digits. Blobs, infinity, and text with a NUL character,
which Deno would cut short, are refused.

## Waiting for a change

`query` returns `{etag, data}`; the etag is a hash of the data. Called with an etag that still matches, it
waits, and if nothing changes it returns `{etag}` alone.

Each app has a counter that goes up after every commit. A waiting query is a loop: note the counter, run the
operation, return if the result differs from the etag, else sleep until the counter is no longer the one
noted. The sleep compares before it registers, so a write that lands between reading and sleeping ends the
sleep at once. After 25 seconds it answers either way, and the page asks again.

This relies on every write going through this process. A write from the `sqlite3` shell is seen within 25
seconds, not at once.

## Migrations

`migrate(app, base, note, sql, ops, dryRun)`. `base` is the version the caller last saw; anything else is
refused, so two conversations cannot overwrite each other. Base 0 with a new name creates the app.

1. Snapshot the live file. (A dry run skips this.)
2. In one transaction: run `sql`, apply `ops` (a name to SQL, or to null to remove it), check foreign keys,
   check **every** operation against the new schema, not only the changed ones, and record the version. An
   operation that `ops` does not mention must also return the same columns, or a `select *` would change under
   open pages. Temporary tables must be gone by then, since operations run on another connection and would not
   find them.
3. Commit, or roll back if anything failed or it is a dry run.

It runs on its own connection with foreign keys off until the check, as SQLite's documentation asks for. With
them on, dropping a table to rebuild it would delete the rows that cascade from it.

A new app is built in `tmp/` and renamed into `apps/`, so a half-made one never exists.

## Restore

`restore(app, version)` is a move forward: restoring 3 while at 5 snapshots 5 and creates 6 with the contents
of 3. Version numbers are never reused, so `base` stays meaningful, and a restore can be undone by
restoring 5.

The snapshot is copied to `tmp/`, given its new version and history there, checked, and then written over the
live database with SQLite's backup API. That is one ordinary transaction in the WAL: it happens completely or
not at all, even with `kill -9`, and Litestream just sees a write. Swapping the file would pull it out from
under both.

The last 20 snapshots per app are kept, and older ones go only once a change has committed, so a failed one
costs nothing. They are on this disk only; Litestream's 30 days are the off-site copy.

## Who gets in

Each endpoint has its own key, which claude.ai stores with the connector and sends as `Authorization: Bearer`.
The key for pages does nothing on `/admin`, so the Litehouse connector can never migrate or restore. The
boundary is the connector, not the page: claude.ai has both keys, and a page could declare the Litehouse Admin
connector and use it once Joel allows that. So never allow it. The server does not start if a key is missing,
shorter than 32 characters or equal to the other.

This replaces OAuth through Pocket ID, which Joel does not run and may never. For one person, OAuth would add
a second public service to keep alive and change nothing about who gets in. What it would add is keys that
expire by themselves; here, one is changed by hand (see the README). The check is `src/auth.ts` and nothing
else, so it can be swapped later.

A refusal is a 401 with a bare `WWW-Authenticate: Bearer`, and there are no OAuth documents, so Claude does
not start looking for a place to sign in.

As a second layer, Caddy only admits the addresses that
[Anthropic publishes](https://platform.claude.com/docs/en/api/ip-addresses) for connectors. All of Anthropic's
customers share those, so it reduces noise and does not replace the keys.

## Protocol

Streamable HTTP, answering each POST with one JSON object. There are no sessions, so a restart loses nothing.
It speaks both the 2025 revisions, which open with `initialize`, and 2026-07-28, which has no handshake.

Results are one JSON text block. A page gets it parsed as `payload`; adding `structuredContent` would send
everything twice against a limit of about 150,000 characters. A larger result is refused with advice, not cut
short.

## What can go wrong

- **A page's write fails with "unavailable".** It may still have run. Have the page make the row's `id` and
  the operation say `on conflict (id) do nothing`; then repeating it is safe.
- **SQL that never ends** blocks the process, and Deno cannot interrupt it. The process pings systemd's
  watchdog; when the pings stop for 30 seconds systemd kills and restarts it, and SQLite rolls back what was
  open.
- **`kill -9` or a crash.** Every commit is synced to disk before it is acknowledged (`synchronous = full`).
- **Deno 2.9 crashes on an empty SQL statement.** Operations are split by a small lexer that drops empty ones,
  so SQLite never sees one.
- **Deno's `iterate()` swallows errors**: a failing write looks like one that returned no rows. Only `all()`
  is used, which throws.
- **A query with a huge result** is held in memory before its size is known. The unit's `MemoryMax` ends the
  process and systemd restarts it, about 8 seconds in all when tried with an endless one.
- **`litestream restore` with the config file does not know databases found by watching a directory.**
  Restoring one takes the replica's URL; the README has the command.
- **`backup()` hangs if its connection has a transaction open**, so a snapshot is always taken before `begin`.

## Left out on purpose

- Other users, sharing, roles: one user.
- Deleting an app as a tool: it is a command in the README.
- Per-operation descriptions or types: SQL comments and `strict` tables do both.
- Waking only the queries whose tables changed: rerunning a handful of small queries costs less than the code.
