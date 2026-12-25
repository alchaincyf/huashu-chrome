// Opt-in Claude-Mem worker bridge (http://127.0.0.1:37777).
// Strictly opt-in: performs zero network calls on import or unless explicitly invoked.
// Implements R4 transport safety, pre-save <private>/secret redaction, and fail-closed project isolation.
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';

export const DEFAULT_WORKER_URL = 'http://127.0.0.1:37777';
export const USER_AGENT = 'claude-mem-huashu-chrome/0.1.0';
export const DEFAULT_TIMEOUT_MS = 5000;
export const MIN_RESPONSE_BYTES = 1024;
export const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_RESPONSE_BYTES_LIMIT = 4 * 1024 * 1024; // 4 MiB

export const CLAUDE_MEM_MCP_PRESETS = Object.freeze({
  stdio: Object.freeze({
    command: 'npx',
    args: Object.freeze(['-y', 'claude-mem@17.18.1', 'mcp']),
    requires: 'Node ^20.19.0 || >=22.12.0 and Bun >=1.2.16 (one-time `npx claude-mem install`)',
  }),
  http: Object.freeze({
    type: 'http',
    url: 'https://cmem.ai/api/mcp',
    auth: 'OAuth 2.1 PKCE + RFC 7591 DCR at https://cmem.ai/oauth/register',
  }),
});

export class ClaudeMemError extends Error {
  constructor(message, code = 'CLAUDE_MEM_ERROR') {
    super(message);
    this.name = 'ClaudeMemError';
    this.code = code;
  }
}

export function validateProject(project) {
  if (typeof project !== 'string') {
    throw new ClaudeMemError('Claude-Mem project name must be a non-empty string.', 'INVALID_PROJECT');
  }
  if (/[\r\n]/.test(project)) {
    throw new ClaudeMemError('Claude-Mem project name must not contain CR or LF characters.', 'INVALID_PROJECT');
  }
  const trimmed = project.trim();
  if (!trimmed) {
    throw new ClaudeMemError('Claude-Mem project name must not be empty or whitespace.', 'INVALID_PROJECT');
  }
  return trimmed;
}

export function deriveProjectName(dirPath) {
  const resolved = path.resolve(String(dirPath || process.cwd()));
  const rawBase = path.basename(resolved);
  const safeBase = rawBase.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'workspace';
  const hash8 = crypto.createHash('sha256').update(resolved).digest('hex').slice(0, 8);
  return `${safeBase}-${hash8}`;
}

export function validateToken(token) {
  if (token === undefined || token === null || token === '') return null;
  if (typeof token !== 'string') {
    throw new ClaudeMemError('Claude-Mem token must be a string.', 'INVALID_TOKEN');
  }
  if (/[\r\n]/.test(token)) {
    throw new ClaudeMemError('Claude-Mem token must not contain CR or LF characters.', 'INVALID_TOKEN');
  }
  const trimmed = token.trim();
  return trimmed || null;
}

function expandIpv6(rawHost) {
  const host = rawHost.toLowerCase().split('%')[0];
  if (!net.isIPv6(host)) return null;
  // Handle IPv4-mapped suffix (e.g. ::ffff:127.0.0.1)
  const lastColon = host.lastIndexOf(':');
  let normalized = host;
  if (lastColon !== -1 && host.includes('.')) {
    const ipv4Part = host.slice(lastColon + 1);
    if (!net.isIPv4(ipv4Part)) return null;
    const octets = ipv4Part.split('.').map(Number);
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = `${host.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const sides = normalized.split('::');
  if (sides.length > 2) return null;
  const left = sides[0] ? sides[0].split(':') : [];
  const right = sides.length === 2 && sides[1] ? sides[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (sides.length === 1 && missing !== 0) return null;
  if (sides.length === 2 && missing < 0) return null;
  const groups = [...left, ...Array(Math.max(0, missing)).fill('0'), ...right];
  if (groups.length !== 8) return null;
  return groups.map((g) => parseInt(g || '0', 16));
}

export function isLoopbackHost(hostname) {
  const raw = String(hostname || '').trim().toLowerCase();
  if (!raw) return false;
  const host = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
  if (host === 'localhost' || host === 'localhost.') return true;
  if (net.isIPv4(host)) {
    const firstOctet = Number(host.split('.')[0]);
    return firstOctet === 127;
  }
  const groups = expandIpv6(host);
  if (!groups) return false;
  // ::1
  if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return true;
  // ::ffff:127.0.0.0/8
  const isV4Mapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
  if (isV4Mapped && (groups[6] >> 8) === 127) return true;
  return false;
}

export function validateWorkerUrl(workerUrl, { allowRemote = false } = {}) {
  let parsed;
  try {
    parsed = new URL(String(workerUrl || DEFAULT_WORKER_URL));
  } catch {
    throw new ClaudeMemError('Invalid Claude-Mem worker URL.', 'INVALID_WORKER_URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ClaudeMemError(`Unsupported Claude-Mem worker protocol: ${parsed.protocol}`, 'INVALID_WORKER_URL');
  }
  if (parsed.username || parsed.password) {
    throw new ClaudeMemError('Claude-Mem worker URL must not contain embedded credentials.', 'INVALID_WORKER_URL');
  }
  if (!allowRemote && !isLoopbackHost(parsed.hostname)) {
    throw new ClaudeMemError(
      `Refusing non-loopback Claude-Mem worker host "${parsed.hostname}" without allowRemote: true.`,
      'NON_LOOPBACK_URL'
    );
  }
  return parsed;
}

// Linear-time, quote-aware, fixed-point <private> tag stripping:
// - Case-insensitive
// - Tracks " and ' quotes inside <private ...> attributes so quoted < or > never break tags
// - Innermost-first / depth-balanced for nested tags
// - Normalizes stray </private> inside the fixed-point loop before matching
//   unclosed <private... tags to EOF so reconstructed openers cannot leak
// - Strips any unclosed <private opener (boundary >, /, whitespace, or EOF) to EOF
//   regardless of subsequent < characters
export function stripPrivateTags(input) {
  let cur = String(input ?? '');
  const OPEN_PREFIX = '<private';
  const CLOSE_PREFIX = '</private';
  const isTagBoundary = (ch) => ch === undefined || ch === '>' || ch === '/' || /\s/.test(ch);

  const stripClosed = (str) => {
    const lower = str.toLowerCase();
    const len = str.length;
    let out = '';
    let pos = 0;
    let depth = 0;
    let spanStart = -1;
    let i = 0;

    while (i < len) {
      const nextLt = str.indexOf('<', i);
      if (nextLt === -1) break;

      if (lower.startsWith(CLOSE_PREFIX, nextLt)) {
        let j = nextLt + CLOSE_PREFIX.length;
        while (j < len && /\s/.test(str[j])) j++;
        if (j < len && str[j] === '>') {
          if (depth > 0) {
            depth--;
            if (depth === 0) {
              pos = j + 1;
              spanStart = -1;
            }
          }
          i = j + 1;
          continue;
        }
        i = nextLt + 1;
        continue;
      }

      if (lower.startsWith(OPEN_PREFIX, nextLt) && isTagBoundary(str[nextLt + OPEN_PREFIX.length])) {
        let j = nextLt + OPEN_PREFIX.length;
        let quote = null;
        while (j < len) {
          const ch = str[j];
          if (quote !== null) {
            if (ch === quote) quote = null;
          } else if (ch === '"' || ch === "'") {
            quote = ch;
          } else if (ch === '>') {
            break;
          }
          j++;
        }

        if (j >= len) {
          // Unclosed <private without closing > before EOF; preserve tail so stray
          // </private> normalization runs before unclosed-to-EOF stripping.
          out += depth > 0 && spanStart >= 0 ? str.slice(spanStart) : str.slice(pos);
          return out;
        }

        if (depth === 0) {
          out += str.slice(pos, nextLt);
          spanStart = nextLt;
        }
        depth++;
        i = j + 1;
        continue;
      }

      i = nextLt + 1;
    }

    if (depth > 0 && spanStart >= 0) {
      // Preserve unclosed tail for now so stray </private> normalization runs first
      out += str.slice(spanStart);
    } else {
      out += str.slice(pos);
    }
    return out;
  };

  for (;;) {
    const afterClosed = stripClosed(cur);
    if (afterClosed !== cur) {
      cur = afterClosed;
      continue;
    }
    // Strip stray </private> outside any closed <private>...</private> span
    const afterStray = cur.replace(/<\/private\s*>/gi, '');
    if (afterStray !== cur) {
      cur = afterStray;
      continue;
    }
    break;
  }

  // Strip any remaining unclosed <private opener (boundary >, /, whitespace, or EOF) to EOF
  const unclosedIdx = cur.search(/<private(?=\s|>|\/|$)/i);
  if (unclosedIdx !== -1) {
    return cur.slice(0, unclosedIdx);
  }
  return cur;
}

const SECRET_PATTERNS = [
  // PEM private key blocks (closed or unclosed to EOF)
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi,
  // Case-insensitive Bearer tokens (non-alphanumeric boundaries so _Bearer tok_ is scrubbed)
  /(?<![A-Za-z0-9])bearer\s+[A-Za-z0-9._~+/=-]{2,}[A-Za-z0-9=](?![A-Za-z0-9])/gi,
  // API keys with non-alphanumeric boundaries (covers Markdown _sk-..._, backticks, quotes)
  /(?<![A-Za-z0-9])sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{5,}[A-Za-z0-9](?![A-Za-z0-9])/g,
  /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{5,}[A-Za-z0-9](?![A-Za-z0-9])/g,
  /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9_]{5,}[A-Za-z0-9](?![A-Za-z0-9])/g,
  /(?<![A-Za-z0-9])AIza[A-Za-z0-9_-]{5,}[A-Za-z0-9](?![A-Za-z0-9])/g,
  /(?<![A-Za-z0-9])AKIA[A-Z0-9]{5,}[A-Z0-9](?![A-Za-z0-9])/g,
  /(?<![A-Za-z0-9])xox[bpas]-[A-Za-z0-9-]{5,}[A-Za-z0-9](?![A-Za-z0-9])/g,
];

export function scrubText(input) {
  let text = stripPrivateTags(String(input ?? ''));
  for (const re of SECRET_PATTERNS) {
    re.lastIndex = 0;
    text = text.replace(re, '[REDACTED]');
  }
  return text;
}

export function redactValue(value, seen = new WeakSet()) {
  if (typeof value === 'string') return scrubText(value);
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, seen));
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    const cleanKey = scrubText(k);
    out[cleanKey] = redactValue(v, seen);
  }
  return out;
}

export function filterByProject(items, project) {
  if (!Array.isArray(items)) return [];
  return items.filter((item) => {
    if (!item || typeof item !== 'object') return false;
    if (typeof item.project === 'string' && item.project.trim() !== '') {
      return item.project.trim() === project;
    }
    return true;
  });
}

function extractErrorText(data) {
  if (!data || typeof data !== 'object') return '';
  if (typeof data.error === 'string') return data.error;
  if (typeof data.message === 'string') return data.message;
  if (Array.isArray(data.content)) {
    return data.content
      .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text)
      .join('\n')
      .trim();
  }
  return '';
}

function extractTimelineIds(data, project) {
  const ids = [];
  const seen = new Set();
  const pushId = (val) => {
    const s = String(val ?? '').trim();
    if (!s || !/^\d+$/.test(s) || seen.has(s)) return;
    seen.add(s);
    ids.push(Number(s));
  };

  const structuredLists = [data?.observations, data?.items, data?.results].filter(Array.isArray);
  for (const list of structuredLists) {
    for (const item of filterByProject(list, project)) {
      if (item.type === 'user_prompt' || item.kind === 'prompt' || item.isUserPrompt === true) continue;
      if (item.id !== undefined) pushId(item.id);
      else if (item.observation_id !== undefined) pushId(item.observation_id);
    }
  }

  // Only scan text/markdown if structured lists were absent or yielded nothing
  if (ids.length === 0) {
    const textChunks = [];
    if (typeof data?.text === 'string') textChunks.push(data.text);
    if (typeof data?.timeline === 'string') textChunks.push(data.timeline);
    if (Array.isArray(data?.content)) {
      for (const c of data.content) {
        if (c && c.type === 'text' && typeof c.text === 'string') textChunks.push(c.text);
      }
    }
    if (textChunks.length > 0) {
      // Remove `User Prompt #<n>` headings/references before parsing observation IDs
      const sanitized = textChunks
        .join('\n')
        .replace(/^\s*#*\s*User\s+Prompt\s*#\d+\b.*$/gim, '')
        .replace(/\bUser\s+Prompt\s*#\d+\b/gi, '');
      const obsMatches = sanitized.matchAll(/(?:Observation\s*#|#|\bobs[_:]?\s*|\bid\s*[:=]\s*)(\d+)\b/gi);
      for (const m of obsMatches) pushId(m[1]);
    }
  }

  return ids;
}

function resolveRouteUrl(baseUrl, routePath, queryParams = null) {
  const basePath = baseUrl.pathname.replace(/\/+$/, '');
  const u = new URL(baseUrl.toString());
  u.pathname = `${basePath}${routePath}`;
  u.search = '';
  if (queryParams) {
    for (const [k, v] of Object.entries(queryParams)) {
      if (v !== undefined && v !== null && v !== '') {
        u.searchParams.set(k, String(v));
      }
    }
  }
  return u;
}

export class ClaudeMemClient {
  constructor(options = {}) {
    this.allowRemote = Boolean(options.allowRemote);
    this.allowSave = Boolean(options.allowSave);
    this.workerUrl = validateWorkerUrl(options.workerUrl || DEFAULT_WORKER_URL, {
      allowRemote: this.allowRemote,
    });
    this.token = validateToken(options.token);
    this.project = options.project !== undefined ? validateProject(options.project) : null;
    this.timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.min(options.timeoutMs, 60000)
      : DEFAULT_TIMEOUT_MS;
    const reqMax = Number.isFinite(options.maxResponseBytes)
      ? options.maxResponseBytes
      : DEFAULT_MAX_RESPONSE_BYTES;
    this.maxResponseBytes = Math.max(
      MIN_RESPONSE_BYTES,
      Math.min(reqMax, MAX_RESPONSE_BYTES_LIMIT)
    );
  }

  #resolveProject(projectOverride) {
    return validateProject(projectOverride !== undefined ? projectOverride : this.project);
  }

  #request(method, urlObj, { body = null, includeAuth = true } = {}) {
    return new Promise((resolve) => {
      const transport = urlObj.protocol === 'https:' ? https : http;
      const bodyStr = body !== null ? JSON.stringify(body) : null;

      // Never emit browser Origin, Referer, or Sec-Fetch-* headers.
      // Never send auth headers on /api/health.
      const headers = {
        'User-Agent': USER_AGENT,
        Accept: 'application/json',
      };
      if (includeAuth && this.token) {
        headers['X-Claude-Mem-Token'] = this.token;
        headers.Authorization = `Bearer ${this.token}`;
      }
      if (bodyStr !== null) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = Buffer.byteLength(bodyStr, 'utf8');
      }

      let settled = false;
      const done = (result) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };

      const req = transport.request(
        urlObj,
        {
          method,
          headers,
          agent: false, // No keep-alive pooling, no env proxies, no .netrc
          timeout: this.timeoutMs,
        },
        (res) => {
          const status = res.statusCode || 0;

          // Refuse redirects cleanly
          if (status >= 300 && status < 400) {
            res.destroy();
            return done({
              ok: false,
              offline: false,
              status,
              error: `Redirects are disabled (HTTP ${status})`,
              data: null,
            });
          }

          const chunks = [];
          let totalBytes = 0;
          let complete = false;

          res.on('data', (chunk) => {
            totalBytes += chunk.length;
            if (totalBytes > this.maxResponseBytes) {
              res.destroy();
              req.destroy();
              return done({
                ok: false,
                offline: false,
                status,
                error: `Response exceeded ${this.maxResponseBytes} bytes limit`,
                data: null,
              });
            }
            chunks.push(chunk);
          });

          res.on('end', () => {
            complete = true;
            const rawText = Buffer.concat(chunks).toString('utf8');
            let parsed = null;
            if (rawText.trim() !== '') {
              try {
                parsed = JSON.parse(rawText);
              } catch {
                return done({
                  ok: false,
                  offline: false,
                  status,
                  error: 'Invalid JSON response from Claude-Mem worker',
                  data: null,
                  rawText: rawText.slice(0, 512),
                });
              }
            }
            if (status < 200 || status >= 300) {
              return done({
                ok: false,
                offline: false,
                status,
                error: extractErrorText(parsed) || `HTTP ${status}`,
                data: parsed,
              });
            }
            return done({
              ok: true,
              offline: false,
              status,
              error: null,
              data: parsed,
            });
          });

          res.on('aborted', () => {
            if (!complete) {
              done({
                ok: false,
                offline: false,
                status,
                error: 'Response stream aborted before completion',
                data: null,
              });
            }
          });

          res.on('close', () => {
            if (!complete) {
              done({
                ok: false,
                offline: false,
                status,
                error: 'Response stream closed before completion',
                data: null,
              });
            }
          });

          res.on('error', (err) => {
            done({
              ok: false,
              offline: false,
              status,
              error: err.message,
              data: null,
            });
          });
        }
      );

      req.on('timeout', () => {
        req.destroy();
        done({
          ok: false,
          offline: true,
          status: 0,
          error: `Request timed out after ${this.timeoutMs}ms`,
          data: null,
        });
      });

      req.on('error', (err) => {
        done({
          ok: false,
          offline: true,
          status: 0,
          error: err.message,
          data: null,
        });
      });

      if (bodyStr !== null) {
        req.write(bodyStr);
      }
      req.end();
    });
  }

  async health() {
    const url = resolveRouteUrl(this.workerUrl, '/api/health');
    const res = await this.#request('GET', url, { includeAuth: false });
    return {
      ok: res.ok,
      online: res.ok,
      offline: res.offline,
      status: res.status,
      error: res.error,
      data: res.data,
    };
  }

  async search({ query = '', obsType, obs_type, type, limit, offset, project } = {}) {
    const proj = this.#resolveProject(project);
    const mappedObsType = obsType ?? obs_type;
    const params = {
      format: 'json',
      project: proj,
    };
    if (query !== undefined && query !== null && String(query).trim() !== '') {
      params.query = String(query).trim();
    }
    if (mappedObsType) params.obs_type = String(mappedObsType);
    if (type) params.type = String(type);
    if (Number.isInteger(limit) && limit > 0) params.limit = limit;
    if (Number.isInteger(offset) && offset >= 0) params.offset = offset;

    const url = resolveRouteUrl(this.workerUrl, '/api/search', params);
    const res = await this.#request('GET', url, { includeAuth: true });
    if (!res.ok) {
      return {
        ok: false,
        offline: res.offline,
        status: res.status,
        error: res.error,
        observations: [],
        sessions: [],
        prompts: [],
        results: [],
      };
    }

    const d = res.data;
    const rawObservations = Array.isArray(d)
      ? d
      : Array.isArray(d?.observations)
        ? d.observations
        : Array.isArray(d?.results)
          ? d.results
          : Array.isArray(d?.items)
            ? d.items
            : [];
    const observations = filterByProject(rawObservations, proj);
    const sessions = filterByProject(Array.isArray(d?.sessions) ? d.sessions : [], proj);
    const prompts = filterByProject(Array.isArray(d?.prompts) ? d.prompts : [], proj);
    return {
      ok: true,
      offline: false,
      status: res.status,
      error: null,
      observations,
      sessions,
      prompts,
      results: observations,
      data: d,
    };
  }

  async semanticContext({ query, limit, project } = {}) {
    const proj = this.#resolveProject(project);
    const trimmed = String(query ?? '').trim();

    if (trimmed.length === 0) {
      return {
        ok: true,
        offline: false,
        status: 200,
        error: null,
        observations: [],
        results: [],
        fallback: 'empty_query',
      };
    }

    // Invoke POST /api/context/semantic ONLY when trimmed query length >= 3
    if (trimmed.length < 3) {
      const fb = await this.search({ query: trimmed, limit, project: proj });
      return { ...fb, fallback: 'search' };
    }

    const url = resolveRouteUrl(this.workerUrl, '/api/context/semantic');
    const payload = { query: trimmed, project: proj };
    if (Number.isInteger(limit) && limit > 0) payload.limit = limit;

    const res = await this.#request('POST', url, { body: payload, includeAuth: true });
    if (!res.ok) {
      return {
        ok: false,
        offline: res.offline,
        status: res.status,
        error: res.error,
        observations: [],
        results: [],
      };
    }

    const d = res.data;
    const rawList = Array.isArray(d)
      ? d
      : Array.isArray(d?.observations)
        ? d.observations
        : Array.isArray(d?.results)
          ? d.results
          : Array.isArray(d?.items)
            ? d.items
            : [];
    const observations = filterByProject(rawList, proj);
    return {
      ok: true,
      offline: false,
      status: res.status,
      error: null,
      observations,
      results: observations,
      data: d,
    };
  }

  async timeline({ anchor, query, depthBefore, depthAfter, project } = {}) {
    const proj = this.#resolveProject(project);
    const hasAnchor = anchor !== undefined && anchor !== null && String(anchor).trim() !== '';
    const hasQuery = query !== undefined && query !== null && String(query).trim() !== '';
    if (hasAnchor === hasQuery) {
      throw new ClaudeMemError(
        'timeline requires exactly one of "anchor" or "query" (mutually exclusive).',
        'INVALID_TIMELINE_ARGS'
      );
    }

    const params = { project: proj };
    if (hasAnchor) params.anchor = String(anchor).trim();
    else params.query = String(query).trim();
    if (Number.isInteger(depthBefore) && depthBefore >= 0) params.depth_before = depthBefore;
    if (Number.isInteger(depthAfter) && depthAfter >= 0) params.depth_after = depthAfter;

    const url = resolveRouteUrl(this.workerUrl, '/api/timeline', params);
    const res = await this.#request('GET', url, { includeAuth: true });
    if (!res.ok) {
      return {
        ok: false,
        offline: res.offline,
        status: res.status,
        error: res.error,
        ids: [],
        observations: [],
        data: res.data,
      };
    }

    if (res.data && res.data.isError === true) {
      return {
        ok: false,
        offline: false,
        status: res.status,
        error: extractErrorText(res.data) || 'Timeline returned isError: true',
        ids: [],
        observations: [],
        data: res.data,
      };
    }

    const observations = filterByProject(
      Array.isArray(res.data?.observations)
        ? res.data.observations
        : Array.isArray(res.data?.items)
          ? res.data.items
          : [],
      proj
    );
    const ids = extractTimelineIds(res.data, proj);
    return {
      ok: true,
      offline: false,
      status: res.status,
      error: null,
      ids,
      observations,
      data: res.data,
    };
  }

  async getObservations(ids, { project } = {}) {
    const proj = this.#resolveProject(project);
    const cleanIds = Array.isArray(ids)
      ? ids.filter((id) => id !== undefined && id !== null && String(id).trim() !== '')
      : [];
    if (cleanIds.length === 0) {
      return {
        ok: true,
        offline: false,
        status: 200,
        error: null,
        observations: [],
      };
    }

    const url = resolveRouteUrl(this.workerUrl, '/api/observations/batch');
    const res = await this.#request('POST', url, {
      body: {
        ids: cleanIds,
        countAccess: false,
        project: proj,
      },
      includeAuth: true,
    });

    if (!res.ok) {
      return {
        ok: false,
        offline: res.offline,
        status: res.status,
        error: res.error,
        observations: [],
      };
    }

    const rawList = Array.isArray(res.data)
      ? res.data
      : Array.isArray(res.data?.observations)
        ? res.data.observations
        : [];
    return {
      ok: true,
      offline: false,
      status: res.status,
      error: null,
      observations: filterByProject(rawList, proj),
      data: res.data,
    };
  }

  async saveMemory({ text, title, type, metadata, project, allowSave } = {}) {
    const proj = this.#resolveProject(project);
    const canSave = allowSave !== undefined ? Boolean(allowSave) : this.allowSave;
    if (!canSave) {
      return {
        ok: false,
        offline: false,
        status: 0,
        saved: false,
        skipped: true,
        reason: 'save_disabled',
        error: 'Memory saving is opt-in (pass allowSave: true).',
      };
    }

    const redactedText = scrubText(text ?? '');
    if (!redactedText.trim()) {
      return {
        ok: true,
        offline: false,
        status: 0,
        saved: false,
        skipped: true,
        reason: 'empty_after_redaction',
        error: null,
      };
    }

    const body = {
      text: redactedText,
      project: proj,
    };
    if (title !== undefined && title !== null) {
      const cleanTitle = scrubText(title).trim();
      if (cleanTitle) body.title = cleanTitle;
    }
    if (type !== undefined && type !== null && String(type).trim() !== '') {
      body.type = String(type).trim();
    }
    if (metadata !== undefined && metadata !== null) {
      body.metadata = redactValue(metadata);
    }

    const url = resolveRouteUrl(this.workerUrl, '/api/memory/save');
    const res = await this.#request('POST', url, { body, includeAuth: true });
    if (!res.ok) {
      return {
        ok: false,
        offline: res.offline,
        status: res.status,
        saved: false,
        skipped: false,
        error: res.error,
        data: res.data,
      };
    }

    if (res.data && (res.data.success === false || res.data.saved === false)) {
      return {
        ok: false,
        offline: false,
        status: res.status,
        saved: false,
        skipped: false,
        error: extractErrorText(res.data) || 'Worker refused memory save',
        data: res.data,
      };
    }

    return {
      ok: true,
      offline: false,
      status: res.status,
      saved: true,
      skipped: false,
      error: null,
      data: res.data,
    };
  }
}
