// Vercel entry point: the whole server (OAuth + MCP) behind one function.
// Rewrites in vercel.json send every path here.
import { createApp } from '../dist/http.js';
import { buildTools } from '../dist/openapi.js';
import spec from './spec.mjs';

const specPath = process.env.SPEC_URL || 'examples/open-meteo.json';

let tools = [];
try {
  const { tools: built } = buildTools(spec, { upstreamBaseUrl: '' });
  tools = built;
} catch (err) {
  console.error('Failed to build tools from the bundled spec:', err);
}

if (!process.env.OAUTH_SECRET) {
  console.warn('OAUTH_SECRET is not set: tokens will not verify across instances.');
}

const baseUrl =
  process.env.BASE_URL ||
  (process.env.VERCEL_PROJECT_PRODUCTION_URL
    ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
    : process.env.VERCEL_URL
      ? `https://${process.env.VERCEL_URL}`
      : 'http://localhost:3000');

const app = createApp({
  baseUrl,
  port: 3000,
  host: '0.0.0.0',
  tools,
  pageSize: 0,
  autoApprove: false,
  productName: 'MCPBridge',
  supportEmail: process.env.SUPPORT_EMAIL || 'support@mcpbridge.dev',
  oauthSecret: process.env.OAUTH_SECRET,
  credentialHeader: process.env.CREDENTIAL_HEADER || 'Authorization',
  defaultCredential: process.env.UPSTREAM_TOKEN,
});

if (!process.env.VERCEL && process.env.MCPBRIDGE_QUIET !== '1') {
  console.log(`MCPBridge serving ${tools.length} tools from ${specPath} at ${baseUrl}`);
}

export default app;
