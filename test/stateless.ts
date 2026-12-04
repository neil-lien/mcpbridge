/**
 * Smoke test for the stateless OAuth provider: registration, authorize, token
 * exchange and an authenticated MCP call, with no shared memory between steps.
 */
import { createHash, randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const BASE = process.env.BASE ?? 'http://127.0.0.1:3111';
let failed = 0;

function check(name: string, ok: boolean, detail = ''): void {
  if (ok) {
    console.log(`  PASS  ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${name} ${detail}`);
  }
}

function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

async function main(): Promise<void> {
  console.log('-- stateless oauth --');
  const reg = await fetch(`${BASE}/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: 'stateless smoke',
      redirect_uris: ['https://example.com/callback'],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  });
  const client = (await reg.json()) as { client_id: string };
  check('register returns a client id', reg.status === 201 && !!client.client_id);

  const { verifier, challenge } = pkce();
  const state = randomBytes(8).toString('hex');
  const authUrl = new URL(`${BASE}/authorize`);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('client_id', client.client_id);
  authUrl.searchParams.set('redirect_uri', 'https://example.com/callback');
  authUrl.searchParams.set('code_challenge', challenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('scope', 'mcp');

  const authRes = await fetch(authUrl, { redirect: 'manual' });
  const location = authRes.headers.get('location') ?? '';
  const redirected = new URL(location);
  const code = redirected.searchParams.get('code') ?? '';
  check('authorize redirects with a code', authRes.status === 302 && !!code);
  check('state round-trips', redirected.searchParams.get('state') === state);

  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    code_verifier: verifier,
    client_id: client.client_id,
    redirect_uri: 'https://example.com/callback',
  });
  const tokenRes = await fetch(`${BASE}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  });
  const tokens = (await tokenRes.json()) as { access_token?: string; refresh_token?: string };
  check('token exchange succeeds', tokenRes.status === 200 && !!tokens.access_token);
  check('refresh token issued', !!tokens.refresh_token);

  // Stateless codes carry no replay record; PKCE is what stops a thief, so a
  // replay without the verifier must still fail.
  const noVerifier = new URLSearchParams(form);
  noVerifier.delete('code_verifier');
  const stolen = await fetch(`${BASE}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: noVerifier.toString(),
  });
  check('a replayed code without the verifier is rejected', stolen.status === 400, String(stolen.status));

  const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } },
  });
  const mcp = new Client({ name: 'stateless-smoke', version: '1.0.0' });
  await mcp.connect(transport);
  check('authenticated client connects', true);

  const list = await mcp.listTools();
  check('tools/list returns three tools', list.tools.length === 3, String(list.tools.length));

  const result = await mcp.callTool({ name: 'get_elevation', arguments: { latitude: 31.23, longitude: 121.47 } });
  const text = JSON.stringify(result);
  if (/fetch failed|ENOTFOUND|ETIMEDOUT|ECONNRESET/.test(text)) {
    console.log('  SKIP  tool call — the upstream API is unreachable from this network');
  } else {
    check('tool call reaches the upstream API', text.includes('elevation'), text.slice(0, 200));
  }
  await mcp.close();

  const forged = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Authorization: 'Bearer not-a-real-token' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  });
  check('a forged token is rejected', forged.status === 401, String(forged.status));

  console.log(failed === 0 ? '\nstateless: all checks passed' : `\nstateless: ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
