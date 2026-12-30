# Litehouse

A backend for Claude artifact apps. Artifact pages can only reach the outside through claude.ai connectors, so
this is a remote MCP server: one Deno process and one SQLite file per app.

| connector       | URL                                 | tools                                       |
| --------------- | ----------------------------------- | ------------------------------------------- |
| Litehouse       | `https://litehouse.joelw.xyz/apps`  | `query`, `mutate`: what pages call          |
| Litehouse Admin | `https://litehouse.joelw.xyz/admin` | `describe`, `inspect`, `migrate`, `restore` |

[DESIGN.md](DESIGN.md) says why it is the way it is.

## Making an app

Ask Claude, in a conversation that has the Litehouse Admin connector. It creates the app with one call:

```json
{
  "app": "todos",
  "base": 0,
  "note": "Create",
  "sql": "create table todo (id text primary key, title text not null, done integer not null default 0) strict",
  "ops": {
    "list": "select id, title, done from todo order by rowid",
    "add": "insert into todo (id, title) values (:id, :title) on conflict (id) do nothing",
    "check": "update todo set done = :done where id = :id"
  }
}
```

A page can run those three operations and nothing else. To change an app, `describe` it, then `migrate` with
its current version as `base`. `dryRun: true` tries a migration and undoes it.

## In a page

Declare the Litehouse connector, by the name it has in claude.ai, with the tools `query` and `mutate`. Then:

```js
const mcp = await claude.use('mcp'); // null where connectors are not available
const call = async (tool, input) => (await mcp.callTool('Litehouse', tool, input, { cache: false })).payload;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Calls show(rows) now and after every change, until it fails for good. */
async function follow(app, name, args, show) {
  let etag, failures = 0;
  while (true) {
    if (document.hidden) {
      await new Promise((r) => document.addEventListener('visibilitychange', r, { once: true }));
    }
    try {
      const result = await call('query', { app, name, args, ...(etag && { etag }) });
      if (result.etag !== etag) show(result.data);
      etag = result.etag;
      failures = 0;
    } catch (error) {
      if (!error.retryable || ++failures > 1) throw error;
      await sleep(error.retryAfterMs ?? 1000 + Math.random() * 2000);
    }
  }
}

follow('todos', 'list', {}, render).catch(showProblemWithRetryButton);
await call('mutate', { app: 'todos', name: 'add', args: { id: crypto.randomUUID(), title: 'Milk' } });
```

- Leave out `etag` on the first call; it cannot be null.
- A `mutate` that fails with `server_unavailable` or `upstream_error` may still have run. If the page made the
  id and the operation says `on conflict (id) do nothing`, trying again with the **same** id is safe.
- `cache: false` matters: a cached answer would not wait.
- Never allow a page to use the Litehouse Admin connector. Claude uses that in conversations; a page that asks
  for it could change or roll back any app.

## Developing

```sh
deno task ok     # format, lint, types and all tests, about half a minute; needs litestream installed
```

The tests start real servers on loopback. `crash.test.ts` kills the real process with `kill -9`, and
`litestream.test.ts` replicates to a local folder and restores from it.

To deploy, commit and push here, then in `infra/`:

```sh
git submodule update --remote submodules/litehouse
services/litehouse/install.sh
systemctl restart litehouse
```

## Running it

The unit, the Caddy site and the Litestream entry are in `infra/services/`. Everything is in
`/root/data/litehouse`.

| setting     | meaning                                  |
| ----------- | ---------------------------------------- |
| `HOST`      | address to listen on                     |
| `PORT`      | port to listen on                        |
| `DATA_DIR`  | where the apps are                       |
| `APPS_KEY`  | what the Litehouse connector sends       |
| `ADMIN_KEY` | what the Litehouse Admin connector sends |

`curl http://127.0.0.1:8789/healthz` says whether it is up. `journalctl --unit=litehouse` shows migrations,
restores, and failures, but no contents and no keys.

### Seeing what is there

```sh
/root/infra/services/litehouse/status.sh         # or with the name of one app
```

It lists each app's size, version, tables with their row counts, and operations. It only reads, straight from
the files, so it also works while the server is down.

### Keys

Both are in `/etc/infra/litehouse.env`, at least 32 characters each and different. To make them:

```sh
install --mode=600 /dev/null /etc/infra/litehouse.env
printf 'APPS_KEY=%s\nADMIN_KEY=%s\n' "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > /etc/infra/litehouse.env
```

In claude.ai, under Customize, Connectors, Add custom connector: enter the URL, choose **API key** as the
sign-in method, paste the key and send it as **Authorization: Bearer**. If the dialog has no API key choice,
choose **No sign-in** and add a request header `authorization` with the value `Bearer <key>`.

To replace a key, change the file and `systemctl restart litehouse`, then remove the connector and add it
again with the new key, under the same name: Claude cannot edit it.

### Undoing something

Ask Claude to `restore` an earlier version. Each migration and restore keeps a snapshot of what it replaced,
the last 20 per app, so this can itself be undone. A restore also takes the data back to that moment.

### Restoring from the backup

For a lost disk, or for a moment between two migrations. This needs the replica's URL, because
`litestream restore` does not know databases it found by watching a directory:

```sh
systemd-run --pipe --wait \
  --property=EnvironmentFile=/etc/infra/backup.env --property=EnvironmentFile=/etc/infra/buckets.env \
  sh -c 'litestream restore -o /root/todos.db \
    "s3://$LITEHOUSE_BUCKET/apps/todos.db?endpoint=$B2_S3_ENDPOINT&region=$AWS_REGION"'
```

Add `-timestamp 2027-01-31T12:00:00Z` for an earlier moment, up to 30 days back. Look at the result, then put
it in place. Local snapshots newer than it go away with the next change to the app.

```sh
systemctl stop litehouse litestream
cd /root/data/litehouse/apps
rm --recursive --force todos.db todos.db-wal todos.db-shm .todos.db-litestream
mv /root/todos.db .
systemctl start litehouse litestream
```

### Deleting an app

```sh
systemctl stop litehouse litestream
cd /root/data/litehouse
rm --recursive --force apps/todos.db apps/todos.db-wal apps/todos.db-shm apps/.todos.db-litestream snapshots/todos
systemctl start litehouse litestream
```

Its replica stays in the bucket.
