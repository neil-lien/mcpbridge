import { randomBytes } from 'node:crypto';
import type { Response } from 'express';
import type { OAuthServerProvider, AuthorizationParams } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';

const CODE_TTL_MS = 5 * 60 * 1000;
const ACCESS_TTL_MS = 60 * 60 * 1000;
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;

interface CodeRecord {
  clientId: string;
  scopes: string[];
  codeChallenge: string;
  redirectUri: string;
  expiresAt: number;
  upstreamToken?: string;
}

interface TokenRecord {
  clientId: string;
  scopes: string[];
  expiresAt: number;
  refreshToken?: string;
  upstreamToken?: string;
}

interface RefreshRecord {
  clientId: string;
  scopes: string[];
  expiresAt: number;
  upstreamToken?: string;
}

export interface PendingConsent {
  id: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  scopes: string[];
  params: AuthorizationParams;
  createdAt: number;
}

export interface ProviderOptions {
  autoApprove: boolean;
  productName: string;
  supportEmail: string;
  /** Optional upstream credential supplied by the operator for demo deployments. */
  defaultUpstreamToken?: string;
}

function token(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * In-memory OAuth 2.1 authorization server: dynamic client registration,
 * authorization-code + PKCE, refresh token rotation, and bearer verification.
 *
 * State lives in process memory, so a restart invalidates every grant. That is
 * the right trade-off for a single-container deployment; swap in a Redis or
 * Postgres implementation before running more than one replica.
 */
export class MemoryOAuthProvider implements OAuthServerProvider {
  private readonly clients = new Map<string, OAuthClientInformationFull>();
  private readonly codes = new Map<string, CodeRecord>();
  private readonly accessTokens = new Map<string, TokenRecord>();
  private readonly refreshTokens = new Map<string, RefreshRecord>();
  private readonly pending = new Map<string, PendingConsent>();

  readonly clientsStore: OAuthRegisteredClientsStore = {
    getClient: (clientId: string) => this.clients.get(clientId),
    registerClient: (client) => {
      const issued: OAuthClientInformationFull = {
        ...client,
        client_id: `mcpc_${token(16)}`,
        client_id_issued_at: Math.floor(Date.now() / 1000),
      };
      this.clients.set(issued.client_id, issued);
      return issued;
    },
  };

  constructor(private readonly options: ProviderOptions) {}

  // ---------------------------------------------------------------- consent

  createPending(client: OAuthClientInformationFull, params: AuthorizationParams): PendingConsent {
    const id = token(18);
    const record: PendingConsent = {
      id,
      clientId: client.client_id,
      clientName: client.client_name || client.client_id,
      redirectUri: params.redirectUri,
      scopes: params.scopes ?? [],
      params,
      createdAt: Date.now(),
    };
    this.pending.set(id, record);
    return record;
  }

  takePending(id: string): PendingConsent | undefined {
    const record = this.pending.get(id);
    this.pending.delete(id);
    if (!record) return undefined;
    if (Date.now() - record.createdAt > CODE_TTL_MS) return undefined;
    return record;
  }

  renderConsent(record: PendingConsent): string {
    const { productName, supportEmail } = this.options;
    const scopeList =
      record.scopes.length > 0
        ? `<ul>${record.scopes.map((s) => `<li><code>${escapeHtml(s)}</code></li>`).join('')}</ul>`
        : '<p>This client will be able to call the tools exposed by this server.</p>';
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Authorize ${escapeHtml(record.clientName)} — ${escapeHtml(productName)}</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { margin:0; min-height:100vh; display:grid; place-items:center;
         font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;
         background:#0f1216; color:#e8edf3; padding:24px; }
  .card { width:100%; max-width:440px; background:#171c23; border:1px solid #262e39;
          border-radius:14px; padding:28px; }
  h1 { font-size:1.15rem; margin:0 0 6px; }
  .sub { color:#8d9bab; font-size:.86rem; margin:0 0 20px; }
  .client { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:.82rem;
            background:#0f1216; border:1px solid #262e39; border-radius:8px;
            padding:10px 12px; word-break:break-all; margin:0 0 18px; }
  h2 { font-size:.78rem; text-transform:uppercase; letter-spacing:.08em;
       color:#8d9bab; margin:0 0 8px; }
  ul { margin:0 0 18px; padding-left:18px; color:#b9c6d4; font-size:.9rem; }
  label { display:block; font-size:.8rem; color:#8d9bab; margin:0 0 6px; }
  input[type=password], input[type=text] { width:100%; padding:10px 12px; border-radius:8px;
      border:1px solid #2c3542; background:#0f1216; color:#e8edf3; font-size:.9rem; }
  .hint { font-size:.76rem; color:#6f7d8c; margin:6px 0 18px; }
  .row { display:flex; gap:10px; margin-top:20px; }
  button { flex:1; padding:11px 16px; border-radius:8px; font-size:.9rem; font-weight:600;
           cursor:pointer; border:1px solid #2c3542; background:transparent; color:#b9c6d4; }
  button.primary { background:#3b82f6; border-color:#3b82f6; color:#fff; }
  footer { margin-top:22px; font-size:.76rem; color:#6f7d8c; text-align:center; }
  a { color:#7aa7e8; }
</style></head><body>
<div class="card">
  <h1>Authorize ${escapeHtml(record.clientName)}</h1>
  <p class="sub">wants to connect to ${escapeHtml(productName)}, a remote MCP server.</p>
  <p class="client">${escapeHtml(record.redirectUri)}</p>
  <h2>Requested access</h2>
  ${scopeList}
  <form method="POST" action="/consent">
    <input type="hidden" name="pending" value="${escapeHtml(record.id)}">
    <label for="upstream">Upstream API credential (optional)</label>
    <input id="upstream" name="upstream" type="password" autocomplete="off"
           placeholder="Bearer token or API key for the API behind this server">
    <p class="hint">Leave empty to use the server's configured credential.
       Stored only with your access token, never logged.</p>
    <div class="row">
      <button type="submit" name="decision" value="deny">Deny</button>
      <button type="submit" name="decision" value="approve" class="primary">Approve</button>
    </div>
  </form>
  <footer>${escapeHtml(productName)} · <a href="mailto:${escapeHtml(supportEmail)}">${escapeHtml(supportEmail)}</a></footer>
</div></body></html>`;
  }

  // ------------------------------------------------------- OAuth endpoints

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    if (this.options.autoApprove) {
      this.completeAuthorization(client, params, this.options.defaultUpstreamToken, res);
      return;
    }
    const record = this.createPending(client, params);
    res.status(200).type('html').send(this.renderConsent(record));
  }

  completeAuthorization(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    upstreamToken: string | undefined,
    res: Response,
  ): void {
    const code = token(32);
    this.codes.set(code, {
      clientId: client.client_id,
      scopes: params.scopes ?? [],
      codeChallenge: params.codeChallenge,
      redirectUri: params.redirectUri,
      expiresAt: Date.now() + CODE_TTL_MS,
      upstreamToken,
    });

    const redirect = new URL(params.redirectUri);
    redirect.searchParams.set('code', code);
    if (params.state !== undefined) redirect.searchParams.set('state', params.state);
    res.redirect(302, redirect.toString());
  }

  async challengeForAuthorizationCode(_client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    const record = this.codes.get(authorizationCode);
    if (!record) throw new InvalidTokenError('Unknown authorization code');
    if (record.expiresAt < Date.now()) {
      this.codes.delete(authorizationCode);
      throw new InvalidTokenError('Authorization code expired');
    }
    return record.codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
  ): Promise<OAuthTokens> {
    const record = this.codes.get(authorizationCode);
    if (!record) throw new InvalidTokenError('Unknown authorization code');
    this.codes.delete(authorizationCode);
    if (record.expiresAt < Date.now()) throw new InvalidTokenError('Authorization code expired');
    if (record.clientId !== client.client_id) throw new InvalidTokenError('Authorization code was issued to another client');
    return this.issueTokens(client.client_id, record.scopes, record.upstreamToken);
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
  ): Promise<OAuthTokens> {
    const record = this.refreshTokens.get(refreshToken);
    if (!record) throw new InvalidTokenError('Unknown refresh token');
    if (record.expiresAt < Date.now()) {
      this.refreshTokens.delete(refreshToken);
      throw new InvalidTokenError('Refresh token expired');
    }
    if (record.clientId !== client.client_id) throw new InvalidTokenError('Refresh token was issued to another client');
    this.refreshTokens.delete(refreshToken);
    return this.issueTokens(record.clientId, record.scopes, record.upstreamToken);
  }

  async verifyAccessToken(tokenValue: string): Promise<AuthInfo> {
    const record = this.accessTokens.get(tokenValue);
    if (!record) throw new InvalidTokenError('Invalid access token');
    if (record.expiresAt < Date.now()) {
      this.accessTokens.delete(tokenValue);
      throw new InvalidTokenError('Access token expired');
    }
    return {
      token: tokenValue,
      clientId: record.clientId,
      scopes: record.scopes,
      expiresAt: Math.floor(record.expiresAt / 1000),
      extra: { upstreamToken: record.upstreamToken },
    };
  }

  async revokeToken(_client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    this.accessTokens.delete(request.token);
    this.refreshTokens.delete(request.token);
  }

  private issueTokens(clientId: string, scopes: string[], upstreamToken?: string): OAuthTokens {
    const access = token(32);
    const refresh = token(32);
    const now = Date.now();

    this.accessTokens.set(access, {
      clientId,
      scopes,
      expiresAt: now + ACCESS_TTL_MS,
      refreshToken: refresh,
      upstreamToken,
    });
    this.refreshTokens.set(refresh, {
      clientId,
      scopes,
      expiresAt: now + REFRESH_TTL_MS,
      upstreamToken,
    });

    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: Math.floor(ACCESS_TTL_MS / 1000),
      refresh_token: refresh,
      scope: scopes.join(' '),
    };
  }

  /** Test/ops helper: drop expired records. */
  sweep(): void {
    const now = Date.now();
    for (const [key, value] of this.codes) if (value.expiresAt < now) this.codes.delete(key);
    for (const [key, value] of this.accessTokens) if (value.expiresAt < now) this.accessTokens.delete(key);
    for (const [key, value] of this.refreshTokens) if (value.expiresAt < now) this.refreshTokens.delete(key);
    for (const [key, value] of this.pending) if (now - value.createdAt > CODE_TTL_MS) this.pending.delete(key);
  }
}
