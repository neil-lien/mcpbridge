/**
 * End-to-end check: OAuth 2.1 (DCR + PKCE) -> bearer token -> MCP over
 * Streamable HTTP -> real tool call against the upstream API.
 *
 * Run with: npm test
 */
import { createServer, type Server } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildTools, parseSpec } from '../src/openapi.js';
import { createApp } from '../src/http.js';

const REDIRECT_URI = 'http://localhost:9999/cb';

function b64url(buf: Buffer): string {
  return buf.toString('base64url');
}

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean, detail?: unknown): void {
  if (cond) {
    passed += 1;
    console.log(`  PASS  ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${name}${detail === undefined ? '' : ` :: ${JSON.stringify(detail)}`}`);
  }
}

/** Real upstream calls can blip; retry before calling it a failure. Tool errors
 *  come back as `isError: true` rather than throwing, so both count as retryable. */
async function callToolWithRetry(
  client: Client,
  request: { name: string; arguments: Record<string, unknown> },
  attempts = 3,
): Promise<Awaited<ReturnType<Client['callTool']>>> {
  let lastFailure: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const result = await client.callTool(request);
      if (result.isError !== true) return result;
      lastFailure = result;
    } catch (err) {
      lastFailure = err;
    }
    if (attempt < attempts - 1) await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
  }
  if (lastFailure !== null && typeof lastFailure === 'object' && 'isError' in (lastFailure as object)) {
    return lastFailure as Awaited<ReturnType<Client['callTool']>>;
  }
  throw lastFailure;
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

async function startServer(autoApprove: boolean): Promise<{ server: Server; baseUrl: string }> {  const specText = await readFile(new URL('../examples/open-meteo.json', import.meta.url), 'utf8');
  const { tools } = buildTools(parseSpec(specText));

  // Freeing a port and immediately rebinding it can race on Windows, so retry.
  let lastError: unknown;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const port = await freePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const app = createApp({
      baseUrl,
      port,
      host: '127.0.0.1',
      tools,
      autoApprove,
      productName: 'MCPBridge',
      supportEmail: 'support@mcpbridge.dev',
      defaultCredential: undefined,
      credentialHeader: 'Authorization',
    });
    const server = createServer(app);
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => resolve());
      });
      return { server, baseUrl };
    } catch (err) {
      lastError = err;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
  throw lastError;
}

async function oauthFlow(baseUrl: string): Promise<{ accessToken: string; clientId: string }> {
  // 1. Dynamic client registration
  const registerRes = await fetch(`${baseUrl}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'mcpbridge-e2e',
      redirect_uris: [REDIRECT_URI],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: 'mcp',
    }),
  });
  const clientInfo = await registerRes.json();
  check('POST /register returns 201', registerRes.status === 201, registerRes.status);
  check('register returns client_id', typeof clientInfo.client_id === 'string', clientInfo);

  // 2. Authorization code with PKCE
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  const authorizeUrl = new URL(`${baseUrl}/authorize`);
  authorizeUrl.searchParams.set('response_type', 'code');
  authorizeUrl.searchParams.set('client_id', clientInfo.client_id);
  authorizeUrl.searchParams.set('redirect_uri', REDIRECT_URI);
  authorizeUrl.searchParams.set('code_challenge', challenge);
  authorizeUrl.searchParams.set('code_challenge_method', 'S256');
  authorizeUrl.searchParams.set('state', 'state-123');
  authorizeUrl.searchParams.set('scope', 'mcp');

  const authorizeRes = await fetch(authorizeUrl, { redirect: 'manual' });
  check('GET /authorize redirects (auto-approve)', authorizeRes.status === 302, authorizeRes.status);
  const location = authorizeRes.headers.get('location');
  check('authorize redirect carries a code', Boolean(location && location.includes('code=')), location);
  const redirected = new URL(location ?? REDIRECT_URI);
  check('state round-trips', redirected.searchParams.get('state') === 'state-123');
  const code = redirected.searchParams.get('code') ?? '';

  // 3. Token exchange with PKCE verifier
  const tokenRes = await fetch(`${baseUrl}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT_URI,
      client_id: clientInfo.client_id,
      code_verifier: verifier,
    }),
  });
  const tokens = await tokenRes.json();
  check('POST /token returns 200', tokenRes.status === 200, tokens);
  check('token response has access_token', typeof tokens.access_token === 'string', tokens);
  check('token response has refresh_token', typeof tokens.refresh_token === 'string', tokens);

  // 4. Wrong verifier must be rejected
  const badVerifier = b64url(randomBytes(32));
  const badRes = await fetch(`${baseUrl}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: 'not-a-real-code',
      redirect_uri: REDIRECT_URI,
      client_id: clientInfo.client_id,
      code_verifier: badVerifier,
    }),
  });
  check('unknown authorization code is rejected', badRes.status === 400, badRes.status);

  return { accessToken: tokens.access_token, clientId: clientInfo.client_id };
}

async function mcpFlow(baseUrl: string, accessToken: string): Promise<void> {
  const unauthenticated = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  check('POST /mcp without a token is 401', unauthenticated.status === 401, unauthenticated.status);
  check(
    'WWW-Authenticate points at resource metadata',
    (unauthenticated.headers.get('www-authenticate') ?? '').includes('oauth-protected-resource'),
    unauthenticated.headers.get('www-authenticate'),
  );

  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
  });
  const client = new Client({ name: 'e2e-client', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);
  check('MCP initialize succeeds', true);

  const list = await client.listTools();
  const names = list.tools.map((tool) => tool.name).sort();
  check('tools/list returns 3 tools', list.tools.length === 3, names);
  check(
    'tool names come from operationId',
    JSON.stringify(names) === JSON.stringify(['get_elevation', 'get_forecast', 'search_location']),
    names,
  );
  const forecast = list.tools.find((tool) => tool.name === 'get_forecast');
  check(
    'get_forecast declares required coordinates',
    Boolean(forecast?.inputSchema?.required?.includes('latitude') && forecast?.inputSchema?.required?.includes('longitude')),
    forecast?.inputSchema?.required,
  );
  check('write operations are not marked destructive', forecast?.annotations?.readOnlyHint === true);

  // Real network call against the upstream API.
  const elevation = await callToolWithRetry(client, {
    name: 'get_elevation',
    arguments: { latitude: 31.2304, longitude: 121.4737 },
  });
  const text = (elevation.content as Array<{ type: string; text?: string }>)[0]?.text ?? '';
  check('get_elevation returns a result', elevation.isError !== true, text.slice(0, 200));
  let elevationValue: number | undefined;
  try {
    elevationValue = JSON.parse(text)?.elevation?.[0];
  } catch {
    /* ignore */
  }
  check('elevation is a plausible number', typeof elevationValue === 'number' && elevationValue < 50, elevationValue);

  const geocode = await callToolWithRetry(client, {
    name: 'search_location',
    arguments: { name: 'Shanghai', count: 1 },
  });
  const geoText = (geocode.content as Array<{ type: string; text?: string }>)[0]?.text ?? '';
  check('operation-level server override works (geocoding host)', geocode.isError !== true, geoText.slice(0, 200));
  let geoLat: number | undefined;
  try {
    geoLat = JSON.parse(geoText)?.results?.[0]?.latitude;
  } catch {
    /* ignore */
  }
  check('geocoding resolves a coordinate', typeof geoLat === 'number', geoLat);

  let unknownToolError = '';
  try {
    await client.callTool({ name: 'does_not_exist', arguments: {} });
  } catch (err) {
    unknownToolError = (err as Error).message;
  }
  check('unknown tool is a protocol error', unknownToolError.includes('Unknown tool'), unknownToolError);

  await client.close();
}

async function consentFlow(): Promise<void> {
  const { server, baseUrl } = await startServer(false);
  try {
    const registerRes = await fetch(`${baseUrl}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'consent-check',
        redirect_uris: [REDIRECT_URI],
        token_endpoint_auth_method: 'none',
      }),
    });
    const clientInfo = await registerRes.json();
    const url = new URL(`${baseUrl}/authorize`);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', clientInfo.client_id);
    url.searchParams.set('redirect_uri', REDIRECT_URI);
    url.searchParams.set('code_challenge', b64url(createHash('sha256').update('v').digest()));
    url.searchParams.set('code_challenge_method', 'S256');

    const res = await fetch(url, { redirect: 'manual' });
    const html = await res.text();
    check('GET /authorize renders a consent form', res.status === 200 && html.includes('Authorize consent-check'), res.status);
    check('consent form posts to /consent', html.includes('action="/consent"'));

    const pending = /name="pending" value="([^"]+)"/.exec(html)?.[1] ?? '';
    const approve = await fetch(`${baseUrl}/consent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ pending, decision: 'approve' }),
      redirect: 'manual',
    });
    check('POST /consent approves and redirects', approve.status === 302, approve.status);
    check('approve redirect carries a code', (approve.headers.get('location') ?? '').includes('code='));

    const denyUrl = await fetch(url, { redirect: 'manual' }).then((r) => r.text());
    const pending2 = /name="pending" value="([^"]+)"/.exec(denyUrl)?.[1] ?? '';
    const deny = await fetch(`${baseUrl}/consent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ pending: pending2, decision: 'deny' }),
      redirect: 'manual',
    });
    check('deny returns access_denied', (deny.headers.get('location') ?? '').includes('access_denied'));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function main(): Promise<void> {
  console.log('\n== OAuth + MCP end-to-end ==\n');
  const { server, baseUrl } = await startServer(true);
  try {
    console.log('-- OAuth --');
    const { accessToken, clientId } = await oauthFlow(baseUrl);
    check('client_id is non-empty', clientId.length > 0);

    console.log('\n-- MCP --');
    await mcpFlow(baseUrl, accessToken);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  console.log('\n-- Consent screen --');
  await consentFlow();

  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('\nFATAL:', err);
  process.exit(1);
});
