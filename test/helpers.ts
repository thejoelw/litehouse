import { Apps } from '../src/apps.ts';
import { Auth } from '../src/auth.ts';
import { handler } from '../src/server.ts';

export const KEYS = {
  apps: 'the-apps-key-for-tests-0123456789',
  admin: 'the-admin-key-for-tests-0123456789',
};

/** The whole server in this process, on a free port and an empty directory. */
export function startServer(holdMs?: number) {
  const dir = Deno.makeTempDirSync({ prefix: 'litehouse-' });
  const apps = new Apps(dir, holdMs);
  const http = Deno.serve(
    { port: 0, hostname: '127.0.0.1', onListen: () => {} },
    handler(apps, new Auth(KEYS)),
  );
  const url = `http://127.0.0.1:${http.addr.port}`;
  return {
    ...client(url),
    url,
    dir,
    apps,
    async stop() {
      apps.stop();
      await http.shutdown();
      apps.close();
      Deno.removeSync(dir, { recursive: true });
    },
  };
}

// deno-lint-ignore no-explicit-any
type Json = any;

/** Calls tools the way Claude does, and throws what the tool reports. */
export function client(url: string, keys = KEYS) {
  const call = async (
    endpoint: 'apps' | 'admin',
    name: string,
    args: unknown,
    signal?: AbortSignal,
  ): Promise<Json> => {
    const response = await fetch(`${url}/${endpoint}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${keys[endpoint]}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
      signal,
    });
    const { result, error } = await response.json();
    if (error) throw new Error(error.message ?? error);
    if (result.isError) throw new Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  return {
    query: (app: string, name: string, args = {}, etag?: string, signal?: AbortSignal) =>
      call('apps', 'query', { app, name, args, etag }, signal),
    mutate: (app: string, name: string, args = {}) => call('apps', 'mutate', { app, name, args }),
    admin: (name: string, args: unknown = {}) => call('admin', name, args),
  };
}

export const NOTES = {
  app: 'notes',
  base: 0,
  note: 'Create',
  sql: 'create table note (id text primary key, body text not null) strict;',
  ops: {
    list: 'select id, body from note order by id',
    count: 'select count(*) as n from note',
    add: 'insert into note (id, body) values (:id, :body) on conflict (id) do nothing',
    remove: 'delete from note where id = :id returning id',
  },
};

/** The real thing: main.ts in its own process, with the permissions the service has. */
export async function spawnServer(dir: string, keys = KEYS) {
  const env = {
    DATA_DIR: dir,
    HOST: '127.0.0.1',
    PORT: '0',
    APPS_KEY: keys.apps,
    ADMIN_KEY: keys.admin,
  };
  const process = new Deno.Command(Deno.execPath(), {
    args: [
      'run',
      '--no-prompt',
      '--frozen',
      '--allow-net=127.0.0.1',
      `--allow-read=${dir}`,
      `--allow-write=${dir}`,
      `--allow-env=${Object.keys(env)},NOTIFY_SOCKET`,
      new URL('../src/main.ts', import.meta.url).pathname,
    ],
    env,
    stdout: 'piped',
    stderr: 'null',
  }).spawn();
  const output = process.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let text = '';
  while (!text.includes('\n')) {
    const { value, done } = await output.read();
    if (done) throw new Error('the server did not start');
    text += value;
  }
  const drained = (async () => {
    while (!(await output.read()).done);
  })();
  const url = `http://${text.match(/listening on (\S+)/)![1]}`;
  return {
    ...client(url, keys),
    url,
    async end(signal: Deno.Signal) {
      process.kill(signal);
      const status = await process.status;
      await drained;
      return status;
    },
  };
}
