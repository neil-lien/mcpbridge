import YAML from 'yaml';
import type { JsonSchema, ToolSpec, CallContext } from './types.js';
import { executeOperation, type OperationPlan } from './upstream.js';

const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const;
type Method = (typeof HTTP_METHODS)[number];

export class SpecError extends Error {}

/** Parse an OpenAPI document from JSON or YAML text. */
export function parseSpec(text: string): any {
  const trimmed = text.trim();
  if (trimmed.length === 0) throw new SpecError('OpenAPI document is empty');
  try {
    return JSON.parse(trimmed);
  } catch {
    // Not JSON; fall through to YAML.
  }
  try {
    const parsed = YAML.parse(trimmed);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch (err) {
    throw new SpecError(`Could not parse document as JSON or YAML: ${(err as Error).message}`);
  }
  throw new SpecError('Could not parse document as JSON or YAML');
}

function resolvePointer(root: any, ref: string): any {
  if (!ref.startsWith('#/')) return undefined;
  const parts = ref
    .slice(2)
    .split('/')
    .map((p) => decodeURIComponent(p.replace(/~1/g, '/').replace(/~0/g, '~')));
  let cur = root;
  for (const part of parts) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

/** Inline local `$ref`s. Recursive references degrade to a permissive object schema. */
function deref(node: any, root: any, seen: Set<string> = new Set(), depth = 0): any {
  if (depth > 60 || node === null || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map((n) => deref(n, root, seen, depth + 1));

  if (typeof node.$ref === 'string') {
    if (seen.has(node.$ref)) {
      return { type: 'object', additionalProperties: true, description: 'recursive reference' };
    }
    const target = resolvePointer(root, node.$ref);
    if (target === undefined) {
      return { type: 'object', additionalProperties: true, description: `unresolved ref ${node.$ref}` };
    }
    const nextSeen = new Set(seen);
    nextSeen.add(node.$ref);
    const resolved = { ...deref(target, root, nextSeen, depth + 1) };
    for (const [key, value] of Object.entries(node)) {
      if (key !== '$ref') resolved[key] = deref(value, root, seen, depth + 1);
    }
    return resolved;
  }

  const out: any = {};
  for (const [key, value] of Object.entries(node)) {
    out[key] = deref(value, root, seen, depth + 1);
  }
  return out;
}

const NOT_JSON_SCHEMA = new Set([
  'xml',
  'externalDocs',
  'discriminator',
  'example',
  'nullable',
  'deprecated',
  'readOnly',
  'writeOnly',
]);

/** Coerce an OpenAPI schema fragment into plain JSON Schema. */
function toJsonSchema(node: any): JsonSchema {
  if (node === null || typeof node !== 'object') return {};
  if (Array.isArray(node)) return { type: 'array', items: node.map(toJsonSchema) } as JsonSchema;

  const out: Record<string, any> = {};
  for (const [key, value] of Object.entries(node)) {
    if (NOT_JSON_SCHEMA.has(key)) continue;
    if (key === 'type' && typeof value === 'string' && node.nullable === true) {
      out.type = [value, 'null'];
      continue;
    }
    if (key === 'properties' && value && typeof value === 'object') {
      const props: Record<string, any> = {};
      for (const [name, sub] of Object.entries(value as Record<string, any>)) {
        props[name] = toJsonSchema(sub);
      }
      out.properties = props;
      continue;
    }
    if (key === 'items' || key === 'additionalProperties') {
      out[key] = typeof value === 'object' ? toJsonSchema(value) : value;
      continue;
    }
    if ((key === 'anyOf' || key === 'oneOf' || key === 'allOf') && Array.isArray(value)) {
      out[key] = value.map(toJsonSchema);
      continue;
    }
    out[key] = value;
  }
  return out as JsonSchema;
}

export function sanitizeToolName(raw: string): string {
  const cleaned = raw
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/_{2,}/g, '_')
    .replace(/^_+|_+$/g, '');
  const name = cleaned.length > 0 ? cleaned : 'tool';
  return name.slice(0, 64);
}

export interface BuildOptions {
  /** Base URL override for relative `servers` entries. */
  upstreamBaseUrl?: string;
  /** Only expose operations whose tags/methods match. */
  include?: RegExp;
}

export interface BuildResult {
  tools: ToolSpec[];
  skipped: Array<{ operation: string; reason: string }>;
}

export function buildTools(spec: any, options: BuildOptions = {}): BuildResult {
  if (!spec || typeof spec !== 'object') throw new SpecError('Spec is not an object');
  if (spec.swagger && String(spec.swagger).startsWith('2.')) {
    throw new SpecError('Swagger 2.0 is not supported. Convert to OpenAPI 3.x first (e.g. `npx swagger2openapi`).');
  }
  if (!spec.paths || typeof spec.paths !== 'object') {
    throw new SpecError('Spec has no `paths` object; is this an OpenAPI 3.x document?');
  }

  const root = spec;
  const servers: any[] = Array.isArray(spec.servers) ? spec.servers : [];
  const globalServer = pickServerUrl(servers, options.upstreamBaseUrl);

  const tools: ToolSpec[] = [];
  const skipped: Array<{ operation: string; reason: string }> = [];
  const usedNames = new Map<string, number>();

  for (const [rawPath, rawItem] of Object.entries(spec.paths as Record<string, any>)) {
    if (!rawItem || typeof rawItem !== 'object') continue;
    const pathItem: any = deref(rawItem, root);

    for (const method of HTTP_METHODS) {
      const rawOp = pathItem[method];
      if (!rawOp || typeof rawOp !== 'object') continue;

      const op: any = deref(rawOp, root);
      const label = op.operationId || `${method.toUpperCase()} ${rawPath}`;
      // Match against the tool name users actually see in tools/list, not just
      // the raw operationId (GitHub uses `repos/get`, the tool is `repos_get`).
      const proposedName = sanitizeToolName(op.operationId || `${method}_${rawPath.replace(/[{}]/g, '')}`);

      if (
        options.include &&
        !options.include.test(label) &&
        !options.include.test(rawPath) &&
        !options.include.test(proposedName)
      ) {
        continue;
      }
      if (op.deprecated === true && op['x-mcpbridge-include-deprecated'] !== true) {
        skipped.push({ operation: label, reason: 'deprecated' });
        continue;
      }

      try {
        const baseName = proposedName;
        const count = usedNames.get(baseName) ?? 0;
        usedNames.set(baseName, count + 1);
        const name = count === 0 ? baseName : `${baseName.slice(0, 60)}_${count + 1}`;

        const plan = buildPlan(method, rawPath, op, pathItem, root, options);
        const { schema, bodyInfo } = buildInputSchema(plan);

        const description = buildDescription(method, rawPath, op, plan);

        tools.push({
          name,
          title: op.summary ? String(op.summary).slice(0, 120) : undefined,
          description,
          inputSchema: schema,
          destructive: method !== 'get' && method !== 'head' && method !== 'options',
          execute: (args, ctx) =>
            executeOperation(plan, args, { ...ctx, upstreamBaseUrl: plan.serverUrl }, bodyInfo),
        });
      } catch (err) {
        skipped.push({ operation: label, reason: (err as Error).message });
      }
    }
  }

  return { tools, skipped };
}

function pickServerUrl(servers: any[], fallback?: string): string {
  for (const server of servers) {
    if (!server || typeof server.url !== 'string') continue;
    let url = server.url;
    for (const [varName, varDef] of Object.entries((server.variables ?? {}) as Record<string, any>)) {
      const value = (varDef && varDef.default) ?? '';
      url = url.replace(new RegExp(`\\{${varName}\\}`, 'g'), String(value));
    }
    if (/^https?:\/\//i.test(url)) return url.replace(/\/+$/, '');
    if (url.startsWith('/') && fallback) return (fallback.replace(/\/+$/, '') + url).replace(/\/+$/, '');
  }
  if (fallback) return fallback.replace(/\/+$/, '');
  return '';
}

interface ParamInfo {
  argName: string;
  wireName: string;
  location: 'path' | 'query' | 'header';
  required: boolean;
  description?: string;
  schema: JsonSchema;
  /** `false` when the spec asks for comma-joined array values. */
  explode?: boolean;
}

interface PlanWithBody {
  plan: OperationPlan;
  params: ParamInfo[];
  body?: { contentType: string; schema: JsonSchema; flatten: boolean; props?: Record<string, any>; required: string[] };
}

function buildPlan(
  method: Method,
  rawPath: string,
  op: any,
  pathItem: any,
  root: any,
  options: BuildOptions,
): OperationPlan & { _meta: PlanWithBody } {
  const serverUrl =
    pickServerUrl(Array.isArray(op.servers) ? op.servers : [], options.upstreamBaseUrl) ||
    pickServerUrl(Array.isArray(pathItem.servers) ? pathItem.servers : [], options.upstreamBaseUrl) ||
    pickServerUrl(Array.isArray(root.servers) ? root.servers : [], options.upstreamBaseUrl);

  const declared: any[] = [
    ...(Array.isArray(pathItem.parameters) ? pathItem.parameters : []),
    ...(Array.isArray(op.parameters) ? op.parameters : []),
  ].map((p) => deref(p, root));

  const byKey = new Map<string, ParamInfo>();
  for (const raw of declared) {
    if (!raw || typeof raw !== 'object' || !raw.name) continue;
    const location = raw.in;
    if (location !== 'path' && location !== 'query' && location !== 'header') continue;
    const wireName = String(raw.name);
    const argName =
      location === 'header'
        ? `header_${sanitizeToolName(wireName).toLowerCase()}`
        : sanitizeToolName(wireName);
    const schema = toJsonSchema(raw.schema ?? {});
    if (raw.description && !schema.description) schema.description = String(raw.description);
    byKey.set(`${location}:${wireName}`, {
      argName,
      wireName,
      location,
      required: location === 'path' ? true : raw.required === true,
      description: raw.description ? String(raw.description) : undefined,
      schema,
      explode: raw.explode === false ? false : undefined,
    });
  }

  // Path params that appear in the template but were never declared.
  for (const match of rawPath.matchAll(/\{([^}]+)\}/g)) {
    const wireName = match[1];
    const key = `path:${wireName}`;
    if (!byKey.has(key)) {
      byKey.set(key, {
        argName: sanitizeToolName(wireName),
        wireName,
        location: 'path',
        required: true,
        schema: { type: 'string' },
      });
    }
  }

  const params = [...byKey.values()];

  // Request body
  let body: PlanWithBody['body'];
  const requestBody = op.requestBody ? deref(op.requestBody, root) : undefined;
  if (requestBody && typeof requestBody === 'object') {
    const content = requestBody.content ?? {};
    const contentType = pickContentType(content);
    if (contentType && content[contentType]?.schema) {
      const schema = toJsonSchema(deref(content[contentType].schema, root));
      const isObject = schema.type === 'object' || (schema.properties && !schema.type);
      const props = isObject ? ((schema.properties as Record<string, any>) ?? {}) : undefined;
      const required = isObject && Array.isArray(schema.required) ? (schema.required as string[]) : [];
      body = {
        contentType,
        schema,
        flatten: Boolean(isObject && props && Object.keys(props).length > 0),
        props,
        required,
      };
    }
  }

  const planMeta: PlanWithBody = { plan: {} as OperationPlan, params, body };
  const plan: OperationPlan & { _meta: PlanWithBody } = {
    method: method.toUpperCase(),
    path: rawPath,
    serverUrl,
    pathParams: params.filter((p) => p.location === 'path'),
    queryParams: params.filter((p) => p.location === 'query'),
    headerParams: params.filter((p) => p.location === 'header'),
    _meta: planMeta,
  };
  planMeta.plan = plan;
  return plan;
}

function pickContentType(content: Record<string, any>): string | undefined {
  const keys = Object.keys(content);
  if (keys.length === 0) return undefined;
  const json = keys.find((k) => k.includes('json'));
  if (json) return json;
  const form = keys.find((k) => k.includes('x-www-form-urlencoded'));
  if (form) return form;
  return keys[0];
}

function buildInputSchema(plan: OperationPlan & { _meta: PlanWithBody }): {
  schema: JsonSchema;
  bodyInfo: { plan: OperationPlan; paramArgNames: Set<string>; bodyArgNames: Map<string, string>; flatten: boolean; hasBody: boolean } | null;
} {
  const { params, body } = plan._meta;
  const properties: Record<string, any> = {};
  const required: string[] = [];
  const used = new Set<string>();

  for (const param of params) {
    let name = param.argName;
    if (used.has(name)) name = `${param.location}_${name}`;
    used.add(name);
    properties[name] = param.schema;
    if (param.description && !(properties[name] as any).description) {
      (properties[name] as any).description = param.description;
    }
    if (param.required) required.push(name);
  }

  const bodyArgNames = new Map<string, string>();
  if (body) {
    if (body.flatten && body.props) {
      for (const [wireName, subSchema] of Object.entries(body.props)) {
        let name = wireName;
        if (used.has(name)) name = `body_${wireName}`;
        used.add(name);
        properties[name] = subSchema;
        bodyArgNames.set(name, wireName);
        if (body.required.includes(wireName)) required.push(name);
      }
    } else {
      const name = 'body';
      used.add(name);
      properties[name] = body.schema;
      bodyArgNames.set(name, '\u0000root');
      if (body.required.length > 0) required.push(name);
    }
  }

  const schema: JsonSchema = {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  };

  const bodyInfo = body
    ? {
        plan,
        paramArgNames: used,
        bodyArgNames,
        flatten: body.flatten,
        hasBody: true,
        contentType: body.contentType,
      }
    : {
        plan,
        paramArgNames: used,
        bodyArgNames: new Map<string, string>(),
        flatten: false,
        hasBody: false,
        contentType: 'application/json',
      };

  return { schema, bodyInfo };
}

function buildDescription(method: Method, path: string, op: any, plan: OperationPlan): string {
  const parts: string[] = [];
  const text = op.description || op.summary;
  if (text) parts.push(String(text).trim());
  parts.push(`HTTP: ${method.toUpperCase()} ${path}`);
  if (plan.serverUrl) parts.push(`Upstream: ${plan.serverUrl}`);
  if (method !== 'get' && method !== 'head') parts.push('This operation can modify remote data.');
  return parts.join('\n\n').slice(0, 4000);
}
