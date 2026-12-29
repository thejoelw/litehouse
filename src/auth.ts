/** Who may use an endpoint: whoever sends its key. Nothing else in the server knows how that is decided. */

import { createHash, timingSafeEqual } from 'node:crypto';

export type Endpoint = 'apps' | 'admin';

export class Auth {
  readonly #digests: Record<Endpoint, Uint8Array>;

  constructor(keys: Record<Endpoint, string>) {
    for (const [endpoint, key] of Object.entries(keys)) {
      if (!/^[\x21-\x7e]{32,}$/.test(key)) {
        throw new Error(`the ${endpoint} key must be at least 32 characters, without spaces`);
      }
    }
    if (keys.apps === keys.admin) throw new Error('the two keys must differ, or pages could use /admin');
    this.#digests = { apps: digest(keys.apps), admin: digest(keys.admin) };
  }

  /** Answers with a refusal, or with nothing when the request may go on. */
  refuse(request: Request, endpoint: Endpoint): Response | undefined {
    const key = request.headers.get('authorization')?.match(/^Bearer +(\S+)$/i)?.[1];
    if (key && timingSafeEqual(digest(key), this.#digests[endpoint])) return;
    return Response.json({ error: `this needs the ${endpoint} key` }, {
      status: 401,
      headers: { 'www-authenticate': 'Bearer' },
    });
  }
}

// Digests have one length, which timingSafeEqual needs, and which hides that of the key.
function digest(key: string): Uint8Array {
  return createHash('sha256').update(key).digest();
}
