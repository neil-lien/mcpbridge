import express, { type Request, type Response, type NextFunction } from 'express';
import {
  getOAuthProtectedResourceMetadataUrl,
  mcpAuthRouter,
} from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { MemoryOAuthProvider } from './oauth.js';
import { StatelessOAuthProvider } from './oauth-stateless.js';
import { createMcpServer } from './server.js';
import type { ServeOptions } from './types.js';

export const SERVER_VERSION = '0.1.0';

/** Build the Express application. Exported separately so tests can mount it. */
export function createApp(options: ServeOptions): express.Express {
  const app = express();
  app.disable('x-powered-by');
  // One reverse-proxy hop in front of us (Fly/Render/nginx). A blanket `true`
  // trips express-rate-limit's permissive-trust-proxy guard.
  app.set('trust proxy', 1);

  const baseUrl = new URL(options.baseUrl);
  const mcpUrl = new URL('/mcp', baseUrl.origin);
  // Serverless platforms run each request on a fresh instance, so stateful
  // consent cannot survive between the authorize and token legs.
  const memoryProvider = options.oauthSecret
    ? null
    : new MemoryOAuthProvider({
        autoApprove: options.autoApprove,
        productName: options.productName,
        supportEmail: options.supportEmail,
        defaultUpstreamToken: options.defaultCredential,
      });
  const provider = memoryProvider
    ? memoryProvider
    : new StatelessOAuthProvider({
        secret: options.oauthSecret!,
        defaultUpstreamToken: options.defaultCredential,
      });

  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID',
    );
    res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, WWW-Authenticate');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  // OAuth 2.1 authorization server endpoints (/.well-known, /authorize, /token, /register, /revoke).
  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: baseUrl,
      baseUrl,
      scopesSupported: ['mcp'],
      resourceName: options.productName,
      resourceServerUrl: mcpUrl,
    }),
  );

  // Consent form submission for the non-auto-approve flow. Stateless providers
  // approve inline during /authorize, so they have no form to handle.
  if (memoryProvider) {
    const stateful = memoryProvider;
    app.post('/consent', express.urlencoded({ extended: false }), (req: Request, res: Response) => {
      const body = req.body as Record<string, unknown>;
      const pendingId = typeof body.pending === 'string' ? body.pending : '';
      const decision = typeof body.decision === 'string' ? body.decision : 'deny';

      const record = stateful.takePending(pendingId);
      if (!record) {
        res
          .status(400)
          .type('html')
          .send('<p>This authorization request has expired. Return to your MCP client and start over.</p>');
        return;
      }

      if (decision !== 'approve') {
        const denied = new URL(record.redirectUri);
        denied.searchParams.set('error', 'access_denied');
        denied.searchParams.set('error_description', 'The user denied the request');
        if (record.params.state !== undefined) denied.searchParams.set('state', record.params.state);
        res.redirect(302, denied.toString());
        return;
      }

      const client = stateful.clientsStore.getClient(record.clientId) as
        | { client_id: string; client_name?: string }
        | undefined;
      if (!client) {
        res.status(400).send('Unknown client');
        return;
      }

      const submitted = typeof body.upstream === 'string' ? body.upstream.trim() : '';
      stateful.completeAuthorization(
        client as any,
        record.params,
        submitted || options.defaultCredential,
        res,
      );
    });
  }

  const bearer = requireBearerAuth({
    verifier: provider,
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl),
  });

  const jsonBody = express.json({ limit: '4mb' });

  // Stateless Streamable HTTP: one server + transport per request.
  app.post('/mcp', bearer, jsonBody, async (req: Request, res: Response) => {
    const server = createMcpServer(
      options.tools,
      {
        upstreamBaseUrl: '',
        credentialHeader: options.credentialHeader,
      },
      { name: options.productName, version: SERVER_VERSION, pageSize: options.pageSize },
    );

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    let closed = false;
    const shutdown = () => {
      if (closed) return;
      closed = true;
      void transport.close().catch(() => {});
      void server.close().catch(() => {});
    };
    res.on('close', shutdown);

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: `Internal error: ${(err as Error).message}` },
          id: null,
        });
      }
      shutdown();
    }
  });

  const methodNotAllowed = (_req: Request, res: Response) => {
    res.setHeader('Allow', 'POST');
    res.status(405).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed. This stateless MCP endpoint accepts POST only.' },
      id: null,
    });
  };
  app.get('/mcp', methodNotAllowed);
  app.delete('/mcp', methodNotAllowed);

  app.get('/healthz', (_req: Request, res: Response) => {
    res.json({
      status: 'ok',
      version: SERVER_VERSION,
      tools: options.tools.length,
      mcpEndpoint: mcpUrl.href,
      uptimeSeconds: Math.round(process.uptime()),
    });
  });

  app.get('/', (_req: Request, res: Response) => {
    const shown = Math.min(options.tools.length, 50);
    const more =
      options.tools.length > shown
        ? `<p>Showing the first ${shown}. Call <code>tools/list</code> to enumerate all ${options.tools.length}.</p>`
        : '';
    const rows = options.tools
      .slice(0, shown)
      .map((tool) => `<tr><td><code>${escapeHtml(tool.name)}</code></td><td>${escapeHtml(tool.description.split('\n')[0] ?? '')}</td></tr>`)
      .join('');
    res.type('html').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(options.productName)} — MCP server</title>
<style>
  body{font:16px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;max-width:760px;margin:48px auto;padding:0 20px;color:#1a1f26}
  code{background:#f1f4f8;padding:2px 6px;border-radius:5px;font-size:.9em}
  pre{background:#0f1216;color:#e8edf3;padding:14px 16px;border-radius:10px;overflow-x:auto;font-size:.85rem}
  table{border-collapse:collapse;width:100%;font-size:.9rem;margin-top:12px}
  td,th{border-bottom:1px solid #e4e9f0;padding:8px 6px;text-align:left;vertical-align:top}
  .tag{display:inline-block;background:#e8f0fe;color:#1a56db;border-radius:999px;padding:2px 10px;font-size:.75rem;font-weight:600}
</style></head><body>
<h1>${escapeHtml(options.productName)}</h1>
<p><span class="tag">remote MCP server</span></p>
<p>This endpoint exposes <strong>${options.tools.length}</strong> tools generated from an OpenAPI document.
It speaks MCP over Streamable HTTP and requires an OAuth 2.1 bearer token.</p>
<h2>Connect</h2>
<pre>{
  "mcpServers": {
    "${escapeHtml(options.productName)}": {
      "type": "http",
      "url": "${escapeHtml(mcpUrl.href)}"
    }
  }
}</pre>
<h2>Tools</h2>
<table><thead><tr><th>Name</th><th>Description</th></tr></thead><tbody>${rows}</tbody></table>
${more}
</body></html>`);
  });

  app.use((req: Request, res: Response) => {
    res.status(404).json({ error: 'not_found', path: req.path });
  });

  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return;
    const status = (err as any).status ?? (err as any).statusCode ?? 500;
    res.status(status).json({ error: 'request_failed', message: err.message });
  });

  return app;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
