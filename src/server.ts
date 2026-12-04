import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import type { CallContext, ToolSpec } from './types.js';

export interface ServerMeta {
  name: string;
  version: string;
  /** Tools per `tools/list` page. 0/undefined returns everything in one page. */
  pageSize?: number;
}

function toMcpTool(tool: ToolSpec) {
  return {
    name: tool.name,
    ...(tool.title ? { title: tool.title } : {}),
    description: tool.description,
    inputSchema: tool.inputSchema as any,
    annotations: tool.destructive
      ? { readOnlyHint: false, destructiveHint: true, idempotentHint: false }
      : { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  };
}

function parseCursor(cursor: string | undefined, total: number): number {
  if (!cursor) return 0;
  if (!/^\d+$/.test(cursor)) {
    throw new McpError(ErrorCode.InvalidParams, `Invalid cursor: ${cursor}`);
  }
  const offset = Number(cursor);
  if (offset >= total) {
    throw new McpError(ErrorCode.InvalidParams, `Cursor out of range: ${cursor}`);
  }
  return offset;
}

/**
 * Build one MCP `Server` bound to a fixed tool list.
 *
 * A fresh instance is created per HTTP request (stateless transport), so the
 * only cross-request state is whatever the tools' closures and the OAuth
 * provider hold.
 */
export function createMcpServer(
  tools: ToolSpec[],
  baseContext: Omit<CallContext, 'credential' | 'signal'>,
  meta: ServerMeta,
): Server {
  const server = new Server(
    { name: meta.name, version: meta.version },
    { capabilities: { tools: { listChanged: false } } },
  );

  const byName = new Map(tools.map((tool) => [tool.name, tool]));

  // Big specs (GitHub: 1196 tools, ~1.9 MB of JSON) blow past every client's
  // context window in one shot, so page by default; small specs still fit on
  // page one and never see a cursor.
  const pageSize = meta.pageSize && meta.pageSize > 0 ? meta.pageSize : 0;

  server.setRequestHandler(ListToolsRequestSchema, async (request) => {
    const total = tools.length;
    if (!pageSize || total <= pageSize) {
      return { tools: tools.map(toMcpTool) };
    }
    const start = parseCursor(request.params?.cursor, total);
    const page = tools.slice(start, start + pageSize);
    const next = start + page.length;
    return {
      tools: page.map(toMcpTool),
      ...(next < total ? { nextCursor: String(next) } : {}),
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const { name, arguments: args } = request.params;
    const tool = byName.get(name);
    if (!tool) {
      throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${name}`);
    }

    const upstreamToken = (extra.authInfo?.extra as Record<string, unknown> | undefined)?.upstreamToken;
    const credential = typeof upstreamToken === 'string' && upstreamToken.length > 0 ? upstreamToken : undefined;

    try {
      const result = await tool.execute(args ?? {}, {
        ...baseContext,
        credential,
        signal: extra.signal,
      });
      const text = typeof result === 'string' ? result : JSON.stringify(result, null, 2);
      return {
        content: [{ type: 'text' as const, text: text ?? '' }],
        isError: false,
      };
    } catch (err) {
      const error = err as { message?: string; status?: number; body?: string };
      const detail = error.body ? `${error.message}\n\n${error.body}` : (error.message ?? String(err));
      return {
        content: [{ type: 'text' as const, text: `Error: ${detail}` }],
        isError: true,
      };
    }
  });

  return server;
}
