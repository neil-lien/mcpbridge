import type { CallContext } from './types.js';

export interface ParamRef {
  argName: string;
  wireName: string;
  location: 'path' | 'query' | 'header';
  /** `false` means array values are comma-joined instead of repeated. */
  explode?: boolean;
}

export interface OperationPlan {
  method: string;
  path: string;
  serverUrl: string;
  pathParams: ParamRef[];
  queryParams: ParamRef[];
  headerParams: ParamRef[];
}

export interface BodyInfo {
  plan: OperationPlan;
  paramArgNames: Set<string>;
  bodyArgNames: Map<string, string>;
  flatten: boolean;
  hasBody: boolean;
  contentType?: string;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 60_000;

export class UpstreamError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly body?: string,
  ) {
    super(message);
    this.name = 'UpstreamError';
  }
}

function applyCredential(headers: Record<string, string>, ctx: CallContext): void {
  const token = ctx.credential;
  if (!token) return;
  const template = ctx.credentialHeader || 'Authorization';
  if (template.toLowerCase() === 'authorization' && !/^bearer\s/i.test(token) && !/^basic\s/i.test(token)) {
    headers['Authorization'] = `Bearer ${token}`;
  } else if (template.includes('{token}')) {
    const [name, value] = template.replace('{token}', token).split(':');
    headers[name.trim()] = value.trim();
  } else {
    headers[template] = token;
  }
}

export async function executeOperation(
  plan: OperationPlan,
  args: Record<string, unknown>,
  ctx: CallContext,
  bodyInfo?: BodyInfo | null,
): Promise<unknown> {
  const base = (plan.serverUrl || ctx.upstreamBaseUrl || '').replace(/\/+$/, '');
  if (!base) {
    throw new UpstreamError('No upstream base URL configured for this operation');
  }

  let path = plan.path;
  const query = new URLSearchParams();
  const headers: Record<string, string> = { Accept: 'application/json' };

  const paramArgNames = bodyInfo?.paramArgNames ?? new Set<string>();

  for (const param of plan.pathParams) {
    const value = args[param.argName];
    if (value === undefined || value === null || value === '') {
      throw new UpstreamError(`Missing required path parameter: ${param.wireName}`);
    }
    path = path.replace(`{${param.wireName}}`, encodeURIComponent(String(value)));
  }

  for (const param of plan.queryParams) {
    const value = args[param.argName];
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      if (param.explode === false) {
        query.append(param.wireName, value.map((item) => String(item)).join(','));
      } else {
        for (const item of value) query.append(param.wireName, String(item));
      }
    } else if (typeof value === 'object') {
      query.append(param.wireName, JSON.stringify(value));
    } else {
      query.append(param.wireName, String(value));
    }
  }

  for (const param of plan.headerParams) {
    const value = args[param.argName];
    if (value === undefined || value === null) continue;
    headers[param.wireName] = String(value);
  }

  applyCredential(headers, ctx);

  let bodyInit: string | undefined;
  if (bodyInfo?.hasBody) {
    let payload: any;
    if (bodyInfo.flatten) {
      payload = {};
      for (const [argName, wireName] of bodyInfo.bodyArgNames) {
        if (args[argName] === undefined) continue;
        payload[wireName] = args[argName];
      }
    } else {
      for (const [argName, wireName] of bodyInfo.bodyArgNames) {
        if (wireName === '\u0000root') payload = args[argName];
      }
      if (payload === undefined) payload = {};
    }
    const contentType = bodyInfo.contentType || 'application/json';
    if (contentType.includes('x-www-form-urlencoded')) {
      const form = new URLSearchParams();
      for (const [key, value] of Object.entries(payload ?? {})) {
        if (value === undefined || value === null) continue;
        form.append(key, Array.isArray(value) ? value.join(',') : String(value));
      }
      bodyInit = form.toString();
      headers['Content-Type'] = contentType;
    } else {
      bodyInit = JSON.stringify(payload);
      headers['Content-Type'] = 'application/json';
    }
  }

  // Drop args that were only informational (e.g. flattened body keys already consumed).
  void paramArgNames;

  const url = `${base}${path}${query.toString() ? `?${query.toString()}` : ''}`;
  const timeoutMs = ctx.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  ctx.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const response = await fetch(url, {
      method: plan.method,
      headers,
      body: bodyInit,
      signal: controller.signal,
      redirect: 'follow',
    });

    const contentType = response.headers.get('content-type') ?? '';
    const raw = await response.text();
    const clipped = raw.length > MAX_RESPONSE_BYTES ? `${raw.slice(0, MAX_RESPONSE_BYTES)}\n...[truncated]` : raw;

    if (!response.ok) {
      throw new UpstreamError(
        `Upstream responded ${response.status} ${response.statusText} for ${plan.method} ${url}`,
        response.status,
        clipped,
      );
    }

    if (contentType.includes('json')) {
      try {
        return JSON.parse(raw);
      } catch {
        return clipped;
      }
    }
    return clipped;
  } catch (err) {
    if ((err as Error).name === 'AbortError') {
      throw new UpstreamError(`Upstream request timed out after ${timeoutMs}ms: ${plan.method} ${url}`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    ctx.signal?.removeEventListener('abort', onAbort);
  }
}
