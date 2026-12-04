// Verifies a deployed (or locally hosted) mcpbridge instance end to end:
// health, OAuth discovery, DCR, authorize, token, MCP tools/list and a real tool call.
//
//   node tools/verify-deploy.mjs https://mcpbridge-demo-neil-lien.vercel.app
//   node tools/verify-deploy.mjs --local          # boots api/index.mjs in-process
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const jsonMode = process.argv.includes('--json');
const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail: detail === undefined ? '' : String(detail).slice(0, 300) });
  if (!jsonMode) {
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${String(detail).slice(0, 180)}` : ''}`);
  }
}

const LOCAL_PORT = 3988;

async function startLocal(app) {
  const server = createServer(app);
  await new Promise((resolve) => server.listen(LOCAL_PORT, '127.0.0.1', resolve));
  return { server, base: `http://127.0.0.1:${LOCAL_PORT}` };
}

process.env.MCPBRIDGE_QUIET = '1';
const arg = process.argv.slice(2).find((a) => !a.startsWith('--'));
let base = arg;
let local = null;
if (!arg || arg === '--local') {
  process.env.OAUTH_SECRET ||= randomBytes(32).toString('hex');
  // The entry reads BASE_URL at import time, so pick the port before importing it.
  process.env.BASE_URL = `http://127.0.0.1:${LOCAL_PORT}`;
  const { default: app } = await import('../api/index.mjs');
  local = await startLocal(app);
  base = local.base;
}
base = base.replace(/\/$/, '');
if (jsonMode) console.error(`target: ${base}`);
else console.log(`target: ${base}`);

const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};

try {
  // --- discovery -------------------------------------------------------------
  const health = await fetch(`${base}/healthz`);
  const healthJson = await health.json().catch(() => ({}));
  check('GET /healthz is 200', health.status === 200, JSON.stringify(healthJson).slice(0, 120));
  check('healthz reports tools', (healthJson.tools ?? 0) > 0, `tools=${healthJson.tools}`);
  check(
    'healthz advertises the public mcp endpoint',
    healthJson.mcpEndpoint === `${base}/mcp`,
    healthJson.mcpEndpoint,
  );

  // RFC 9728 path-insertion form: the resource is /mcp, so metadata lives under it.
  const prm = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`);
  check('resource metadata is 200', prm.status === 200);

  const asm = await fetch(`${base}/.well-known/oauth-authorization-server`);
  const asmJson = await asm.json().catch(() => ({}));
  check('authorization-server metadata is 200', asm.status === 200);
  check('issuer matches base url', asmJson.issuer === `${base}/`, asmJson.issuer);

  const unauthed = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  check('POST /mcp without a token is 401', unauthed.status === 401, `status=${unauthed.status}`);

  // --- oauth ----------------------------------------------------------------
  const redirectUri = 'http://localhost:3919/callback';
  const reg = await fetch(`${base}/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: 'verify-deploy',
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    }),
  });
  const regJson = await reg.json().catch(() => ({}));
  check('POST /register returns 201', reg.status === 201, `status=${reg.status}`);
  check('register returns client_id', typeof regJson.client_id === 'string' && regJson.client_id.length > 0);

  const { verifier, challenge } = pkce();
  const authUrl = new URL(`${base}/authorize`);
  authUrl.search = new URLSearchParams({
    response_type: 'code',
    client_id: regJson.client_id,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'verify-1',
    scope: 'mcp',
  }).toString();
  const authRes = await fetch(authUrl, { redirect: 'manual' });
  const location = authRes.headers.get('location') ?? '';
  check('GET /authorize redirects with a code', authRes.status === 302 && location.includes('code='), location.slice(0, 140));
  const code = new URL(location).searchParams.get('code');

  const tokenRes = await fetch(`${base}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: regJson.client_id,
      code_verifier: verifier,
    }).toString(),
  });
  const tokenJson = await tokenRes.json().catch(() => ({}));
  check('POST /token returns 200', tokenRes.status === 200, JSON.stringify(tokenJson).slice(0, 140));
  check('token response has access_token', typeof tokenJson.access_token === 'string');
  check('token response has refresh_token', typeof tokenJson.refresh_token === 'string');

  // --- mcp ------------------------------------------------------------------
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${tokenJson.access_token}` } },
  });
  const client = new Client({ name: 'verify-deploy', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);
  check('MCP initialize succeeds', true);

  const listed = await client.listTools();
  check('tools/list returns tools', listed.tools.length > 0, `count=${listed.tools.length}`);

  let callOk = false;
  let callDetail = '';
  for (let attempt = 0; attempt < 3 && !callOk; attempt += 1) {
    try {
      const res = await client.callTool({
        name: 'get_forecast',
        arguments: { latitude: 31.2304, longitude: 121.4737, current: 'temperature_2m' },
      });
      callOk = res.isError !== true;
      callDetail = JSON.stringify(res).slice(0, 160);
      if (!callOk) callDetail = JSON.stringify(res).slice(0, 160);
    } catch (err) {
      callDetail = err.message;
    }
  }
  check('tool call against live upstream succeeds', callOk, callDetail);

  await client.close();
} finally {
  if (local) local.server.close();
}

const failed = results.filter((r) => !r.ok);
if (jsonMode) {
  process.stdout.write(
    `${JSON.stringify({ target: base, checkedAt: new Date().toISOString(), passed: results.length - failed.length, failed: failed.length, results }, null, 2)}\n`,
  );
} else {
  console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`);
}
process.exit(failed.length === 0 ? 0 : 1);
