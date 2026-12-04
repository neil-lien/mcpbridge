import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Response } from 'express';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import {
  InvalidGrantError,
  InvalidTokenError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';

const CODE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_ACCESS_TTL_MS = 60 * 60 * 1000;
const DEFAULT_REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface StatelessOAuthOptions {
  /** HMAC key for signing codes and tokens. Must be stable across instances. */
  secret: string;
  productName?: string;
  defaultUpstreamToken?: string;
  accessTtlMs?: number;
  refreshTtlMs?: number;
  /** Force this scope list; defaults to whatever the client asked for. */
  scopes?: string[];
}

interface TokenPayload {
  typ: 'code' | 'access' | 'refresh' | 'client';
  cid?: string;
  scopes?: string[];
  cc?: string;
  /** Redirect URIs carried inside a signed client id. */
  ru?: string[];
  exp: number;
}

const CLIENT_TTL_MS = 365 * 24 * 60 * 60 * 1000;

function mac(input: string, secret: string): string {
  return createHmac('sha256', secret).update(input).digest('base64url');
}

function sign(payload: TokenPayload, secret: string): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `${body}.${mac(body, secret)}`;
}

function verify(token: string, secret: string): TokenPayload | null {
  const dot = token.indexOf('.');
  if (dot < 1) return null;
  const body = token.slice(0, dot);
  const given = token.slice(dot + 1);
  const expected = mac(body, secret);
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as TokenPayload;
    if (!payload || typeof payload.exp !== 'number' || payload.exp < Date.now()) return null;
    if (
      payload.typ !== 'code' &&
      payload.typ !== 'access' &&
      payload.typ !== 'refresh' &&
      payload.typ !== 'client'
    ) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

/** PKCE S256: the only transform an OAuth 2.1 client should use. */
function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

/**
 * OAuth 2.1 provider that keeps no server-side state.
 *
 * Every grant is an HMAC-signed string, so any instance can verify a token that
 * another instance issued — the property that makes this safe to run on a
 * serverless platform where requests land on different processes.
 */
export class StatelessOAuthProvider implements OAuthServerProvider {
  /**
   * The SDK would rather validate PKCE itself, but it only forwards the
   * verifier when this flag is set, and the verifier is exactly what the
   * exchange needs. Validation below is equivalent and self-contained.
   */
  readonly skipLocalPkceValidation = true;

  private readonly secret: string;
  private readonly defaultUpstreamToken?: string;
  private readonly accessTtlMs: number;
  private readonly refreshTtlMs: number;
  private readonly scopes?: string[];

  constructor(options: StatelessOAuthOptions) {
    if (!options.secret || options.secret.length < 16) {
      throw new Error('Stateless OAuth needs a signing secret of at least 16 characters');
    }
    this.secret = options.secret;
    this.defaultUpstreamToken = options.defaultUpstreamToken;
    this.accessTtlMs = options.accessTtlMs ?? DEFAULT_ACCESS_TTL_MS;
    this.refreshTtlMs = options.refreshTtlMs ?? DEFAULT_REFRESH_TTL_MS;
    this.scopes = options.scopes;
  }

  /**
   * Clients are never persisted: the signed token carries the client id, and
   * dynamic registration only needs to hand one back.
   */
  get clientsStore(): OAuthRegisteredClientsStore {
    return {
      // The redirect URIs travel inside the signed client id, so a later
      // request on a different instance can still validate them.
      getClient: (clientId: string) => {
        const registered = verify(clientId, this.secret);
        if (!registered || registered.typ !== 'client') return undefined;
        return {
          client_id: clientId,
          client_name: 'MCP client',
          redirect_uris: registered.ru ?? [],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        } as unknown as OAuthClientInformationFull;
      },
      registerClient: (client: OAuthClientInformationFull) => {
        const clientId = sign(
          {
            typ: 'client',
            ru: (client.redirect_uris ?? []).map(String),
            exp: Date.now() + CLIENT_TTL_MS,
          },
          this.secret,
        );
        return {
          ...client,
          client_id: clientId,
          client_id_issued_at: Math.floor(Date.now() / 1000),
        } as OAuthClientInformationFull;
      },
    };
  }

  async authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: Response,
  ): Promise<void> {
    // No server-side consent state exists, so this provider always approves.
    // Self-host mode uses MemoryOAuthProvider when a consent screen is wanted.
    const code = sign(
      {
        typ: 'code',
        cid: client.client_id,
        scopes: this.scopes ?? params.scopes,
        cc: params.codeChallenge,
        exp: Date.now() + CODE_TTL_MS,
      },
      this.secret,
    );
    const target = new URL(params.redirectUri);
    target.searchParams.set('code', code);
    if (params.state !== undefined) target.searchParams.set('state', params.state);
    res.redirect(302, target.toString());
  }

  async challengeForAuthorizationCode(
    _client: OAuthClientInformationFull,
    authorizationCode: string,
  ): Promise<string> {
    const payload = verify(authorizationCode, this.secret);
    if (!payload || payload.typ !== 'code' || !payload.cc) {
      throw new InvalidGrantError('Invalid authorization code');
    }
    return payload.cc;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    codeVerifier?: string,
    _redirectUri?: string,
    _resource?: URL,
  ): Promise<OAuthTokens> {
    const payload = verify(authorizationCode, this.secret);
    if (!payload || payload.typ !== 'code') throw new InvalidGrantError('Invalid authorization code');
    if (payload.cid !== client.client_id) throw new InvalidGrantError('Authorization code was issued to another client');
    if (payload.cc) {
      if (!codeVerifier) throw new InvalidGrantError('Missing code_verifier');
      if (pkceChallenge(codeVerifier) !== payload.cc) throw new InvalidGrantError('PKCE verification failed');
    }
    return this.issue(payload.cid, payload.scopes);
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    _resource?: URL,
  ): Promise<OAuthTokens> {
    const payload = verify(refreshToken, this.secret);
    if (!payload || payload.typ !== 'refresh') throw new InvalidGrantError('Invalid refresh token');
    if (payload.cid !== client.client_id) throw new InvalidGrantError('Refresh token was issued to another client');
    return this.issue(payload.cid, scopes ?? payload.scopes);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const payload = verify(token, this.secret);
    if (!payload || payload.typ !== 'access' || !payload.cid) {
      throw new InvalidTokenError('Invalid or expired access token');
    }
    return {
      token,
      clientId: payload.cid,
      scopes: payload.scopes ?? ['mcp'],
      expiresAt: Math.floor(payload.exp / 1000),
      extra: { upstreamToken: this.defaultUpstreamToken },
    };
  }

  async revokeToken(_client: OAuthClientInformationFull, _request: OAuthTokenRevocationRequest): Promise<void> {
    // Stateless tokens cannot be revoked individually; rotate the signing secret
    // to invalidate every token at once.
  }

  private issue(clientId: string, scopes?: string[]): OAuthTokens {
    const now = Date.now();
    return {
      access_token: sign(
        { typ: 'access', cid: clientId, scopes, exp: now + this.accessTtlMs },
        this.secret,
      ),
      token_type: 'bearer',
      expires_in: Math.floor(this.accessTtlMs / 1000),
      refresh_token: sign(
        { typ: 'refresh', cid: clientId, scopes, exp: now + this.refreshTtlMs },
        this.secret,
      ),
      scope: (scopes ?? ['mcp']).join(' '),
    };
  }
}
