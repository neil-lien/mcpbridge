#!/usr/bin/env node
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { buildTools, parseSpec, SpecError } from './openapi.js';
import { createApp, SERVER_VERSION } from './http.js';

const HELP = `mcpbridge v${SERVER_VERSION}

Turn an OpenAPI document into a remote MCP server.

Usage:
  mcpbridge serve --spec <file|url> [options]
  mcpbridge tools --spec <file|url> [--json]

Options:
  --spec <path>              OpenAPI 3.x document (local path or http(s) URL)   [required]
  --port <n>                 Port to listen on                        [default: 3000]
  --host <addr>              Address to bind                           [default: 0.0.0.0]
  --base-url <url>           Public base URL of this server  [default: http://localhost:PORT]
  --upstream-base <url>      Base URL for specs using relative servers entries
  --upstream-token <token>   Credential forwarded to the upstream API
  --credential-header <hdr>  Header template for the credential  [default: Authorization]
                             Use "Authorization" for a bearer token, or "X-Api-Key: {token}"
  --auto-approve             Skip the OAuth consent screen (demo/self-hosted only)
  --product-name <name>      Name shown on the consent screen  [default: MCPBridge]
  --support-email <email>    Contact shown on the consent screen
  --include <regex>          Only expose operations matching this pattern
  --page-size <n>            Max tools per tools/list page, 0 = all   [default: 0]
  -h, --help                 Show this help

Examples:
  mcpbridge serve --spec examples/open-meteo.json --port 3000
  mcpbridge serve --spec ./api.yaml --upstream-token $API_KEY --credential-header "X-Api-Key: {token}"
`;

function parseCli(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      spec: { type: 'string' },
      port: { type: 'string' },
      host: { type: 'string' },
      'base-url': { type: 'string' },
      'upstream-base': { type: 'string' },
      'upstream-token': { type: 'string' },
      'credential-header': { type: 'string' },
      'auto-approve': { type: 'boolean' },
      'product-name': { type: 'string' },
      'support-email': { type: 'string' },
      include: { type: 'string' },
      'page-size': { type: 'string' },
      'oauth-secret': { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  return { values, positionals };
}

async function loadSpec(source: string): Promise<{ text: string; label: string }> {
  if (/^https?:\/\//i.test(source)) {
    const response = await fetch(source, { headers: { Accept: 'application/json, application/yaml, text/yaml, */*' } });
    if (!response.ok) {
      throw new SpecError(`Could not download spec: ${response.status} ${response.statusText} (${source})`);
    }
    return { text: await response.text(), label: source };
  }
  return { text: await readFile(source, 'utf8'), label: source };
}

async function main(): Promise<void> {
  const { values, positionals } = parseCli(process.argv.slice(2));
  const command = positionals[0] ?? (values.help ? 'help' : 'help');

  if (command === 'help' || values.help) {
    process.stdout.write(HELP);
    return;
  }

  if (command !== 'serve' && command !== 'tools') {
    process.stderr.write(`Unknown command: ${command}\n\n${HELP}`);
    process.exitCode = 2;
    return;
  }

  const specSource = values.spec ?? process.env.SPEC_URL ?? process.env.SPEC;
  if (!specSource) {
    process.stderr.write(`Missing required option --spec (or SPEC_URL env)\n\n${HELP}`);
    process.exitCode = 2;
    return;
  }

  const { text, label } = await loadSpec(specSource);
  const spec = parseSpec(text);
  const { tools, skipped } = buildTools(spec, {
    upstreamBaseUrl: values['upstream-base'],
    include: values.include
      ? new RegExp(
          values.include
            .split(',')
            .map((part) => part.trim())
            .filter(Boolean)
            .map((part) => `(?:${part})`)
            .join('|'),
        )
      : undefined,
  });

  if (tools.length === 0) {
    process.stderr.write(
      `No operations were converted into tools. Skipped: ${JSON.stringify(skipped, null, 2)}\n`,
    );
    process.exitCode = 1;
    return;
  }

  if (command === 'tools') {
    if (values.json) {
      process.stdout.write(
        `${JSON.stringify(
          tools.map((t) => ({
            name: t.name,
            title: t.title,
            description: t.description,
            inputSchema: t.inputSchema,
            destructive: t.destructive,
          })),
          null,
          2,
        )}\n`,
      );
      return;
    }
    process.stdout.write(`${tools.length} tool(s) generated from ${label}\n\n`);
    for (const tool of tools) {
      const props = Object.keys((tool.inputSchema.properties as Record<string, unknown>) ?? {});
      process.stdout.write(
        `  ${tool.name}${tool.destructive ? '  [write]' : ''}\n    ${tool.description.split('\n')[0]}\n    args: ${props.length > 0 ? props.join(', ') : '(none)'}\n\n`,
      );
    }
    if (skipped.length > 0) {
      process.stdout.write(`Skipped ${skipped.length} operation(s):\n`);
      for (const item of skipped) process.stdout.write(`  - ${item.operation}: ${item.reason}\n`);
    }
    return;
  }

  // serve
  const port = Number(values.port ?? process.env.PORT ?? 3000);
  const host = values.host ?? process.env.HOST ?? '0.0.0.0';
  const baseUrl =
    values['base-url'] ??
    process.env.BASE_URL ??
    detectPublicBaseUrl() ??
    `http://localhost:${port}`;

  const app = createApp({
    baseUrl,
    port,
    host,
    tools,
    pageSize: Number(values['page-size'] ?? process.env.PAGE_SIZE ?? 0),
    defaultCredential: values['upstream-token'] ?? process.env.UPSTREAM_TOKEN,
    credentialHeader: values['credential-header'] ?? process.env.CREDENTIAL_HEADER ?? 'Authorization',
    autoApprove: Boolean(values['auto-approve'] ?? process.env.AUTO_APPROVE === '1'),
    productName: values['product-name'] ?? 'MCPBridge',
    supportEmail: values['support-email'] ?? process.env.SUPPORT_EMAIL ?? 'support@mcpbridge.dev',
    oauthSecret: values['oauth-secret'] ?? process.env.OAUTH_SECRET,
  });

  const server = createServer(app);
  server.listen(port, host, () => {
    process.stdout.write(
      [
        '',
        `  MCPBridge v${SERVER_VERSION}`,
        `  spec      ${label}`,
        `  tools     ${tools.length}${skipped.length > 0 ? ` (${skipped.length} skipped)` : ''}`,
        `  endpoint  ${new URL('/mcp', baseUrl).href}`,
        `  consent   ${values['auto-approve'] ? 'auto-approved' : new URL('/authorize', baseUrl).href}`,
        '',
      ].join('\n'),
    );
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

/**
 * Free hosts hand us a public URL in an env var; use it so `--base-url` is
 * optional. Order matters: most specific platform first.
 */
function detectPublicBaseUrl(): string | undefined {
  const { env } = process;
  if (env.RENDER_EXTERNAL_URL) return env.RENDER_EXTERNAL_URL.replace(/\/$/, '');
  if (env.SPACE_HOST) return `https://${env.SPACE_HOST}`;
  if (env.VERCEL_PROJECT_PRODUCTION_URL) return `https://${env.VERCEL_PROJECT_PRODUCTION_URL}`;
  if (env.VERCEL_URL) return `https://${env.VERCEL_URL}`;
  if (env.KOYEB_PUBLIC_DOMAIN) return `https://${env.KOYEB_PUBLIC_DOMAIN}`;
  if (env.FLY_APP_NAME) return `https://${env.FLY_APP_NAME}.fly.dev`;
  if (env.RAILWAY_PUBLIC_DOMAIN) return `https://${env.RAILWAY_PUBLIC_DOMAIN}`;
  return undefined;
}

main().catch((err) => {
  const message = err instanceof SpecError ? err.message : (err as Error).stack ?? String(err);
  process.stderr.write(`mcpbridge: ${message}\n`);
  process.exitCode = 1;
});
