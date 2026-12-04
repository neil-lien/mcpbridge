/** Shared types for MCPBridge. */

export type JsonSchema = Record<string, unknown>;

export interface CallContext {
  /** Base URL of the upstream API for this operation. */
  upstreamBaseUrl: string;
  /** Credential forwarded upstream, usually as `Authorization: Bearer ...`. */
  credential?: string;
  /** Header template used to forward `credential`. Defaults to `Authorization: Bearer {token}`. */
  credentialHeader?: string;
  signal?: AbortSignal;
  /** Per-call timeout in ms. */
  timeoutMs?: number;
}

export interface ToolSpec {
  name: string;
  title?: string;
  description: string;
  /** JSON Schema for the tool input (already flattened for MCP). */
  inputSchema: JsonSchema;
  /** True when the operation is a non-idempotent write. */
  destructive: boolean;
  execute: (args: Record<string, unknown>, ctx: CallContext) => Promise<unknown>;
}

export interface ServeOptions {
  /** Public base URL of this server, e.g. https://mcp.example.com */
  baseUrl: string;
  port: number;
  host: string;
  tools: ToolSpec[];
  /** Tools returned per `tools/list` page. 0 or undefined disables paging. */
  pageSize?: number;
  /** Token used when a caller does not supply its own upstream credential. */
  defaultCredential?: string;
  /** Header template for forwarding the upstream credential. */
  credentialHeader?: string;
  /** Auto-approve the OAuth consent screen. Demo/single-user only. */
  autoApprove: boolean;
  /** Product name shown in the consent screen and MCP server info. */
  productName: string;
  /** Contact shown on the consent screen. */
  supportEmail: string;
  /**
   * HMAC key for stateless signed tokens. Set it on serverless platforms, where
   * per-instance memory cannot hold the OAuth state. Leave unset for the
   * in-memory provider with a real consent screen.
   */
  oauthSecret?: string;
}
