/**
 * A real OAuth server for tests: `oidc-provider` running in the test process on 127.0.0.1, an OS-assigned port, with its own login and consent pages.
 *
 * Only the provider's own configuration makes it fit MCP: dynamic registration, resource indicators and a resource server that may introspect.
 * `signInAtBrowser` is the person: it keeps cookies, follows redirects and submits those pages' forms over HTTP. No browser is opened.
 */

import assert from 'assert';
import http from 'http';
import { Provider } from 'oidc-provider';
import { listenOnFreePort } from './listen-on-free-port.ts';

/** The MCP server's own credentials at the OAuth server: what it needs to ask whether a token is good. */
export const RESOURCE_SERVER = { client_id: 'mcp-resource-server', client_secret: 'resource-server-secret' };

export interface OidcServerOptions {
  /** The protected resource's canonical URL: the `resource` indicator the client sends, which tokens are bound to. */
  resource: string;
}

export interface OidcServer {
  issuer: string;
  /** What the server saw, counted by the server itself rather than by the test. */
  seen: {
    /** Clients registered through dynamic registration. */
    registrations: number;
    /** Authorization requests the person approved: one per sign-in. */
    authorizations: number;
    /** Token requests answered, by grant type. */
    grants: string[];
  };
  close(): Promise<void>;
}

/** Closes a server and the connections still open on it. */
export function shutdown(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

export async function startOidcServer(options: OidcServerOptions): Promise<OidcServer> {
  const server = http.createServer();
  const issuer = `http://127.0.0.1:${await listenOnFreePort(server, '127.0.0.1')}`;

  const provider = new Provider(issuer, {
    clients: [{ ...RESOURCE_SERVER, redirect_uris: [], grant_types: [], response_types: [], token_endpoint_auth_method: 'client_secret_basic' }],
    pkce: { required: () => true },
    scopes: ['openid', 'email', 'offline_access'],
    claims: { openid: ['sub'], email: ['email'] },
    findAccount: async (_ctx, id) => ({ accountId: id, claims: async () => ({ sub: id, email: id }) }),
    features: {
      registration: { enabled: true },
      introspection: { enabled: true, allowedPolicy: async (_ctx, client) => client.clientId === RESOURCE_SERVER.client_id },
      resourceIndicators: {
        enabled: true,
        defaultResource: async () => options.resource,
        useGrantedResource: async () => true,
        getResourceServerInfo: async (_ctx, resourceIndicator) => {
          assert.strictEqual(resourceIndicator, options.resource);
          return { scope: 'openid email offline_access', audience: options.resource, accessTokenTTL: 3600, accessTokenFormat: 'opaque' };
        },
      },
    },
  });
  server.on('request', provider.callback());

  const seen: OidcServer['seen'] = { registrations: 0, authorizations: 0, grants: [] };
  provider.on('registration_create.success', () => void seen.registrations++);
  provider.on('authorization.success', () => void seen.authorizations++);
  provider.on('grant.success', (ctx) => void seen.grants.push(String(ctx.oidc.params?.grant_type)));

  return { issuer, seen, close: () => shutdown(server) };
}

/**
 * The person at the browser, given the authorization URL the client printed: submits the server's login and consent forms as `email`, follows the
 * redirects, and ends by visiting the client's own callback, exactly where a browser lands.
 */
export async function signInAtBrowser(authorizationUrl: string, email: string): Promise<void> {
  const redirectUri = new URL(authorizationUrl).searchParams.get('redirect_uri');
  assert.ok(redirectUri, 'the authorization URL names where the browser returns');

  const jar = new Map<string, string>();
  let url = authorizationUrl;
  let method = 'GET';
  let body: URLSearchParams | undefined;
  for (let step = 0; step < 20; step++) {
    const res = await fetch(url, { method, ...(body && { body }), redirect: 'manual', headers: { cookie: [...jar].map(([name, value]) => `${name}=${value}`).join('; ') } });
    for (const cookie of res.headers.getSetCookie()) {
      const [name, value = ''] = (cookie.split(';')[0] ?? '').split('=');
      if (name) jar.set(name, value);
    }
    const location = res.headers.get('location');
    if (location) {
      url = new URL(location, url).href;
      method = 'GET';
      body = undefined;
      if (url.startsWith(redirectUri)) {
        const callback = await fetch(url);
        await callback.text();
        assert.ok(callback.ok, `the client's callback answered ${callback.status}`);
        return;
      }
      continue;
    }
    const html = await res.text();
    const action = html.match(/action="([^"]+)"/)?.[1];
    const prompt = html.match(/name="prompt" value="([^"]+)"/)?.[1];
    assert.ok(action && prompt, `unexpected page ${res.status}: ${html.slice(0, 300)}`);
    url = new URL(action, url).href;
    method = 'POST';
    body = new URLSearchParams(prompt === 'login' ? { prompt, login: email, password: 'x' } : { prompt });
  }
  throw new Error('too many sign-in steps');
}
