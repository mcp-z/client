/**
 * One normal sign-in, start to finish, against a real OAuth server: `oidc-provider`, running in the test process (see test/lib/oidc-server.ts).
 *
 * The MCP server answers 401 with protected-resource metadata until the OAuth server confirms the token by introspection; the client finds the
 * OAuth server, registers itself, signs in with PKCE and calls a tool that returns the account the OAuth server signed in. The other sign-in
 * specs use home-made servers on purpose, because those give odd and unsafe replies a real server will not.
 */

import '../../lib/env-loader.ts';
import type http from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import assert from 'assert';
import express from 'express';
import Keyv from 'keyv';
import { createServerRegistry } from '../../../src/index.ts';
import { listenOnFreePort } from '../../lib/listen-on-free-port.ts';
import { RESOURCE_SERVER, shutdown, signInAtBrowser, startOidcServer } from '../../lib/oidc-server.ts';

const ACCOUNT = 'person@example.com';

/** An MCP server that trusts only what the OAuth server says: each request's token goes to its introspection endpoint. */
async function startMcpServer() {
  const app = express();
  const server: http.Server = app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${await listenOnFreePort(server, '127.0.0.1')}`;
  const mcpUrl = `${base}/mcp`;
  let issuer = '';

  app.get('/.well-known/oauth-protected-resource/mcp', (_req, res) => {
    res.json({ resource: mcpUrl, authorization_servers: [issuer] });
  });

  app.post('/mcp', express.json(), async (req, res) => {
    const token = /^Bearer (.+)$/i.exec(req.headers.authorization ?? '')?.[1];
    const verdict = token
      ? await fetch(`${issuer}/token/introspection`, {
          method: 'POST',
          headers: { authorization: `Basic ${Buffer.from(`${RESOURCE_SERVER.client_id}:${RESOURCE_SERVER.client_secret}`).toString('base64')}` },
          body: new URLSearchParams({ token }),
        }).then((answer) => answer.json() as Promise<{ active: boolean; sub?: string; aud?: string | string[] }>)
      : { active: false };
    const audience = [verdict.aud ?? []].flat();
    if (!verdict.active || !verdict.sub || !audience.includes(mcpUrl)) {
      res.set('WWW-Authenticate', `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`);
      res.status(401).json({ error: 'unauthorized' });
      return;
    }

    const account = verdict.sub;
    const mcp = new McpServer({ name: 'real-sign-in', version: '1.0.0' });
    mcp.registerTool('whoami', { description: 'The account signed in', inputSchema: {} }, async () => ({ content: [{ type: 'text', text: account }] }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => transport.close());
    await mcp.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  app.get('/mcp', (_req, res) => {
    res.status(405).end();
  });

  return {
    mcpUrl,
    /** Where the OAuth server is, once it has started. */
    trust: (url: string) => {
      issuer = url;
    },
    close: () => shutdown(server),
  };
}

/** Marks every saved access token as expired, as time would. */
async function expireSavedTokens(store: Keyv): Promise<number> {
  let expired = 0;
  for await (const [key, value] of store.iterator()) {
    if (!String(key).startsWith('tokens:')) continue;
    await store.set(String(key), { ...(value as object), expiresAt: Date.now() - 1000 });
    expired++;
  }
  return expired;
}

async function savedAccessTokens(store: Keyv): Promise<string[]> {
  const tokens: string[] = [];
  for await (const [key, value] of store.iterator()) if (String(key).startsWith('tokens:')) tokens.push((value as { accessToken: string }).accessToken);
  return tokens;
}

describe('integration/auth/real-sign-in', () => {
  it('signs in to oidc-provider, calls a tool as the account, and reuses and renews the sign-in', async () => {
    const mcp = await startMcpServer();
    const oauth = await startOidcServer({ resource: mcp.mcpUrl });
    mcp.trust(oauth.issuer);

    const pending: Promise<void>[] = [];
    let logins = 0;
    const logger = {
      debug: () => {},
      warn: () => {},
      error: () => {},
      // Headless: the client prints the authorization URL, and the person at the browser follows it.
      info: (message: unknown) => {
        if (typeof message === 'string' && message.startsWith(`${oauth.issuer}/auth`)) {
          logins++;
          pending.push(signInAtBrowser(message, ACCOUNT));
        }
      },
    };
    const store = new Keyv();

    async function whoami(): Promise<string> {
      const registry = createServerRegistry({ srv: { type: 'http', url: mcp.mcpUrl } }, { oauth: { tokenStore: store, headless: true, logger } });
      try {
        const client = await registry.connect('srv');
        const result = await client.callTool({ name: 'whoami', arguments: {} });
        await Promise.all(pending);
        return (result.content as { text: string }[])[0]?.text ?? '';
      } finally {
        await registry.close();
      }
    }

    try {
      // 1. Find the OAuth server, register, sign in with PKCE, call a tool: the account comes from the OAuth server.
      assert.strictEqual(await whoami(), ACCOUNT);
      assert.strictEqual(oauth.seen.registrations, 1);
      assert.strictEqual(oauth.seen.authorizations, 1);
      assert.deepStrictEqual(oauth.seen.grants, ['authorization_code']);
      assert.strictEqual(logins, 1);
      const [signedIn] = await savedAccessTokens(store);
      assert.ok(signedIn);

      // 2. A second connect with the same store reuses the sign-in: no new registration, no new login.
      assert.strictEqual(await whoami(), ACCOUNT);
      assert.strictEqual(oauth.seen.registrations, 1);
      assert.strictEqual(oauth.seen.authorizations, 1);
      assert.strictEqual(logins, 1);
      assert.deepStrictEqual(await savedAccessTokens(store), [signedIn]);

      // 3. The saved access token has expired: one renewal with the refresh token, and still no new login.
      assert.strictEqual(await expireSavedTokens(store), 1);
      assert.strictEqual(await whoami(), ACCOUNT);
      assert.deepStrictEqual(oauth.seen.grants, ['authorization_code', 'refresh_token']);
      assert.strictEqual(oauth.seen.registrations, 1);
      assert.strictEqual(oauth.seen.authorizations, 1);
      assert.strictEqual(logins, 1);
      const [renewed] = await savedAccessTokens(store);
      assert.ok(renewed && renewed !== signedIn, 'a new access token was saved');
    } finally {
      await Promise.allSettled([oauth.close(), mcp.close()]);
    }
  });
});
