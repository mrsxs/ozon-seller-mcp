// Ozon transport: official-schema validation, fail-closed read-only gate,
// keep-alive connection reuse, local rate-limit protection.
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { Agent, EnvHttpProxyAgent, FormData, ProxyAgent, fetch as undiciFetch } from 'undici';
import { OzonError, RateLimitError } from './errors.js';
import { deniedHint, lookupHint } from './hints.js';
import { redact } from './privacy.js';
import {
  DEFAULT_RETRY_MS, MAX_RETRY_WAIT_MS, admitRetry, admitSend, afterSuccess, awaitCooldown, beforeRequest, noteRateLimited, parseRetryAfter,
  rateLimitText, shareInflight, withJitter,
} from './ratelimit.js';
import { enforceMode, validate } from './schema.js';
import { multiShop, shopForPath } from './shops.js';
import { findOperation, mediaSource } from './spec.js';
import { VlessConfigError, describeVless, isVlessLink, parseVless, vlessConnector } from './vless.js';

export const BASE_URL = 'https://api-seller.ozon.ru';
const USER_AGENT = 'Ozon-Seller-MCP/2.1';
const OAUTH_TAGS = new Set(['DeliveryAPI', 'OrderAPI', 'FboPostingAPI', 'CancelReasonAPI']);
const MAX_RESPONSE = 20_000_000;
export const RETRY_STATUSES = new Set([429, 502, 503, 504]);
export const WRITE_UNKNOWN = ' 写入结果未知，请先查询业务状态，不要自动重试。';

const HOST = new URL(BASE_URL).host;
const PROXY_SCHEMES = new Set(['http:', 'https:', 'socks:', 'socks5:']);

// Windows env names are case-insensitive, so https_proxy and HTTPS_PROXY are one variable there.
const envLabel = (key) => (process.platform === 'win32' ? key.toUpperCase() : key);

function firstDefined(...keys) {
  const key = keys.find((k) => process.env[k] !== undefined);
  return key ? [envLabel(key), process.env[key]] : null;
}

// OZON_PROXY, when non-empty, is used for Ozon alone and wins over the standard variables.
// Otherwise this mirrors undici's EnvHttpProxyAgent for an https:// target: `https_proxy ?? HTTPS_PROXY`,
// falling back to `http_proxy ?? HTTP_PROXY` when that is empty. An empty string stops a chain.
function proxyEnv() {
  const ozon = (process.env.OZON_PROXY ?? '').trim();
  if (ozon) return { set: [['OZON_PROXY', ozon]], active: ['OZON_PROXY', ozon], noProxy: '', ozon: true };
  const https = firstDefined('https_proxy', 'HTTPS_PROXY');
  const http = firstDefined('http_proxy', 'HTTP_PROXY');
  const set = [https, http].filter((entry) => entry?.[1]);
  return { set, active: set[0] ?? null, noProxy: (firstDefined('no_proxy', 'NO_PROXY')?.[1] ?? '').trim() };
}

// scheme://host:port only; credentials in a proxy URL (or a vless UUID) never reach a result.
function describeProxy([key, raw]) {
  if (isVlessLink(raw)) {
    if (key !== 'OZON_PROXY') return { valid: false, text: `${key}=（vless 节点请填在 OZON_PROXY）` };
    try {
      const vless = parseVless(raw);
      return { valid: true, text: `${key}=${describeVless(vless)}`, vless };
    } catch (error) {
      if (error instanceof VlessConfigError) return { valid: false, text: `${key}=（${error.message}）` };
      throw error;
    }
  }
  try {
    const url = new URL(raw.trim());
    if (PROXY_SCHEMES.has(url.protocol) && url.host) return { valid: true, text: `${key}=${url.protocol}//${url.host}` };
  } catch {
    // reported as invalid below
  }
  return { valid: false, text: `${key}=（格式无效，应为 http://主机:端口）` };
}

export function proxySummary() {
  const { active, noProxy } = proxyEnv();
  if (!active) return null;
  const text = describeProxy(active).text;
  return noProxy ? `${text}（NO_PROXY=${noProxy.slice(0, 100)}）` : text;
}

let dispatcher;
let dispatcherKey;
let releaseNode;
// Shared by the Seller and Performance (ads) transports: one proxy setting, one socket pool.
export function getDispatcher() {
  const env = proxyEnv();
  const key = JSON.stringify(env);
  if (dispatcher && key === dispatcherKey) return dispatcher;
  // undici builds an agent for every proxy variable that is set, so each one must parse.
  const described = env.set.map(describeProxy);
  const invalid = described.filter((p) => !p.valid);
  if (invalid.length) {
    throw new OzonError(`代理配置无效（${invalid.map((p) => p.text).join('；')}）。支持 vless://（WebSocket 节点，仅 OZON_PROXY）、`
      + 'http://主机:端口、socks5://主机:端口；不需要代理就把该变量留空，然后重启 MCP。');
  }
  // A TLS handshake to Ozon costs 1.5-2 s from China; keep sockets for reuse between tool calls.
  const options = { keepAliveTimeout: 60_000, keepAliveMaxTimeout: 600_000, headersTimeout: 60_000, bodyTimeout: 60_000, connections: 8 };
  let next;
  let connector;
  try {
    if (env.ozon) {
      const { vless } = described[0];
      if (vless) connector = vlessConnector(vless);
      next = connector ? new Agent({ ...options, connect: connector }) : new ProxyAgent({ ...options, uri: env.active[1] });
    } else {
      next = env.set.length ? new EnvHttpProxyAgent(options) : new Agent(options);
    }
  } catch (error) {
    throw new OzonError(`代理配置无效（${env.set.map((p) => describeProxy(p).text).join('；')}）：${error.message}`);
  }
  dispatcher?.close().catch(() => {});
  releaseNode?.();
  dispatcher = next;
  releaseNode = connector?.close;
  dispatcherKey = key;
  return dispatcher;
}

const CERT_CODE = /CERT|SELF_SIGNED|UNABLE_TO_(GET|VERIFY)|ERR_TLS|ERR_SSL|DEPTH_ZERO/;
const CONNECT_CODES = new Set(['UND_ERR_CONNECT_TIMEOUT', 'ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET', 'ENETUNREACH',
  'EHOSTUNREACH', 'UND_ERR_SOCKET', 'EPIPE']);

// fetch() only says "fetch failed"; the cause is what tells a seller what to fix on their machine.
export function describeNetworkError(error, elapsedMs, host = HOST) {
  const cause = error?.cause?.code || error?.cause?.message || error?.cause?.errors ? error.cause : error;
  const code = String(cause?.code ?? cause?.name ?? 'UNKNOWN');
  // Happy Eyeballs failures arrive as an AggregateError with an empty message; the per-address errors carry the detail.
  const parts = [cause?.message, ...(Array.isArray(cause?.errors) ? cause.errors.map((e) => e?.message) : [])].filter(Boolean);
  const detail = redact(parts.join('; ') || String(error)).replace(/\/\/[^/@\s]+@/g, '//***@').slice(0, 300);
  const proxy = proxySummary();
  let hint = '';
  if (CERT_CODE.test(code) || /certificate/i.test(detail)) {
    hint = 'HTTPS 证书校验失败，通常是杀毒/安全软件、软路由 HTTPS 过滤或公司网关在做 HTTPS 扫描。关闭该功能，'
      + '或在 MCP env 加 "NODE_OPTIONS": "--use-system-ca"（Node ≥ 22.15）后重启 MCP。';
  } else if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    hint = `本机解析不到 ${host}，检查 DNS 或代理软件的规则。`;
  } else if (code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT') {
    hint = 'Ozon 60 秒内未返回数据，稍后再试或缩小查询范围。';
  } else if (code.startsWith('VLESS_') || (CONNECT_CODES.has(code) && proxy?.includes('vless://'))) {
    hint = 'VLESS 节点不可用：核对 OZON_PROXY 链接（UUID、host、path）是否完整、节点是否到期，可先在 v2rayN 等客户端里测速；'
      + '也可换一个节点，或把 OZON_PROXY 留空改回直连。';
  } else if (CONNECT_CODES.has(code) || /proxy/i.test(detail)) {
    hint = proxy
      ? `经代理 ${proxy} 连接失败：确认代理软件正在运行、端口正确；不需要代理时把该变量留空。`
      : `无法直连 ${host}。国内网络直连 Ozon 经常不通（软路由下 TCP 几毫秒就“连上”、TLS 却超时也属于这种情况），`
        + '在 MCP env 加 "OZON_PROXY"：vless:// 节点链接，或 http:// / socks5:// 代理地址，然后重启 MCP。';
  }
  return `连接 Ozon 失败（${code}，${Math.round(elapsedMs)} ms，代理：${proxy ?? '未设置，直连'}）。${hint} 原始错误：${detail}`;
}

let fetchImpl = undiciFetch;
export function setFetchForTests(fn) {
  fetchImpl = fn ?? undiciFetch;
}
export const currentFetch = () => fetchImpl;

// The shop this call runs as; market endpoints always run as the market shop.
function credentials(op) {
  const shop = shopForPath(op.path);
  if (!shop.clientId || !shop.apiKey) {
    throw new OzonError(shop.legacy
      ? '请在 MCP 配置 env 中填写 OZON_CLIENT_ID 和 OZON_API_KEY（或用 OZON_SHOPS 配置多个店铺），然后重启 MCP 服务。'
      : `店铺「${shop.name}」缺少 client_id 或 api_key。`);
  }
  if (/[\r\n]/.test(shop.clientId + shop.apiKey)) throw new OzonError('凭证包含无效换行，请检查 MCP 环境变量。');
  return shop;
}

const MIME = {
  '.pdf': 'application/pdf', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif',
  '.webp': 'image/webp', '.txt': 'text/plain', '.csv': 'text/csv', '.json': 'application/json', '.xml': 'application/xml',
  '.zip': 'application/zip', '.doc': 'application/msword', '.xls': 'application/vnd.ms-excel',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export function multipart(body) {
  const form = new FormData();
  let total = 0;
  for (const [key, value] of Object.entries(body)) {
    if (/[\r\n"]/.test(key)) throw new OzonError('无效的 multipart 字段名。');
    for (const item of Array.isArray(value) ? value : [value]) {
      if (key === 'file' || key === 'files') {
        const file = String(item);
        let stat;
        try {
          stat = path.isAbsolute(file) ? statSync(file) : null;
        } catch {
          stat = null;
        }
        if (!stat?.isFile()) throw new OzonError('上传字段必须为存在的本机文件绝对路径。');
        // Only document/image types: a manipulated prompt must not ship key files or configs to Ozon.
        if (!(path.extname(file).toLowerCase() in MIME)) {
          throw new OzonError(`只允许上传以下类型的文件：${Object.keys(MIME).join(' ')}`);
        }
        if (stat.size > 20_000_000) throw new OzonError('单个上传文件超过本服务 20 MB 限制。');
        total += stat.size;
        const name = path.basename(file).replace(/["\r\n]/g, '_');
        const type = MIME[path.extname(name).toLowerCase()] ?? 'application/octet-stream';
        form.append(key, new Blob([readFileSync(file)], { type }), name);
      } else if (key === 'content') {
        if (typeof item !== 'string' || !BASE64.test(item)) throw new OzonError('content 必须为有效的 Base64 文件内容。');
        const bytes = Buffer.from(item, 'base64');
        total += bytes.length;
        form.append('content', new Blob([bytes], { type: 'application/octet-stream' }), 'receipt.bin');
      } else {
        const text = String(item);
        total += Buffer.byteLength(text);
        form.append(key, text);
      }
    }
  }
  if (total > 40_000_000) throw new OzonError('总上传内容超过本服务 40 MB 限制。');
  return form;
}

// int64 IDs beyond 2^53 must survive as exact strings, never as rounded numbers.
let reviverHasSource = false;
JSON.parse('1', (key, value, context) => {
  reviverHasSource = typeof context?.source === 'string';
  return value;
});

// Fallback for runtimes without reviver `context.source` (Node 20): quote unsafe integer
// literals outside strings before parsing. Each number is read as one whole JSON token
// (sign, integer part, fraction, exponent), so only a complete integer token is ever quoted:
// the digits after a decimal point or an exponent are never mistaken for a number of their own.
const NUMBER_TOKEN = /-?(?:0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?/y;

export function quoteBigIntegers(text) {
  let out = '';
  let last = 0;
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i += 1;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
    } else if (c === '-' || (c >= '0' && c <= '9')) {
      NUMBER_TOKEN.lastIndex = i;
      const match = NUMBER_TOKEN.exec(text);
      // Not a JSON number (e.g. a lone "-"): leave it for JSON.parse to reject.
      if (!match) continue;
      const literal = match[0];
      const integer = match[1] === undefined && match[2] === undefined;
      if (integer && literal.replace('-', '').length >= 16 && !Number.isSafeInteger(Number(literal))) {
        out += text.slice(last, i) + '"' + literal + '"';
        last = i + literal.length;
      }
      i += literal.length - 1;
    }
  }
  return last ? out + text.slice(last) : text;
}

export function parseJson(text) {
  if (!reviverHasSource) return JSON.parse(quoteBigIntegers(text));
  return JSON.parse(text, (key, value, context) => {
    if (typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value)
        && typeof context?.source === 'string' && /^-?[0-9]+$/.test(context.source)) {
      return context.source;
    }
    return value;
  });
}

// Drops a body that will not be read. Fire-and-forget, with the rejection handled: a cancel that
// never settles (a stalled connection) must not hold the call, or a queue slot it owns.
export function discardBody(response) {
  try {
    response.body?.cancel().catch(() => {});
  } catch {
    // nothing left to release
  }
}

// An explicit reader, not `for await`: leaving a `for await` loop early awaits the stream's cancel(),
// which may never settle. At the cutoff the cancel is fired and not awaited.
export async function readCapped(response) {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    size += value.length;
    if (size > MAX_RESPONSE) {
      reader.cancel().catch(() => {});
      throw new OzonError('响应过大，请缩小分页大小。');
    }
    chunks.push(value);
  }
}

const interruption = (error) => (error instanceof OzonError ? error.message
  : `读取 Ozon 响应时连接中断（${redact([error?.message, error?.cause?.code, error?.cause?.message].filter(Boolean).join('；')).slice(0, 300)}）。`);

// Once the status line has arrived the request has reached Ozon, so for a write a failure while
// reading or decoding the body leaves the outcome as unknown as a failed fetch does.
export async function readResponse(response, write, decode) {
  try {
    return decode(await readCapped(response));
  } catch (error) {
    throw new OzonError(interruption(error) + (write ? WRITE_UNKNOWN : ''));
  }
}

// The body of an error status, for the message. It is read the same protected way: when it breaks
// off, the message says so, and for a write adds that the outcome is unknown (a 502 can arrive
// after Ozon applied the change) instead of quietly showing nothing.
export async function readErrorText(response, write, limit) {
  try {
    return redact((await readCapped(response)).toString('utf8').slice(0, limit));
  } catch (error) {
    return interruption(error) + (write ? WRITE_UNKNOWN : '');
  }
}

// A wait never keeps the process alive on its own (the stdio server does that while it serves);
// `signal` ends it early, rejecting.
export const sleep = (ms, signal) => wait(ms, undefined, { ref: false, signal });

// `shopHints: false` is for follow-up calls about products already found in this shop.
export async function request(endpoint, body = {}, method = 'POST', { shopHints = true } = {}) {
  const op = findOperation(endpoint, method);
  if (!op) throw new OzonError('接口路径或 HTTP 方法未在官方规范中登记，未发送请求。');
  // This gate runs before validation, file reads, credential access, and network I/O.
  enforceMode(op);
  if (body !== null && (typeof body !== 'object' || Array.isArray(body))) throw new OzonError('请求体必须为 JSON 对象。');
  body ??= {};
  validate(op.tool_name, body);
  const shop = credentials(op);
  // A broken proxy setting fails here, before a local rate-limit slot is taken.
  const agent = getDispatcher();
  // Identical concurrent reads of a rate-limited endpoint share one request; limits count per account.
  const scope = shop.clientId;
  return shareInflight(op, body, () => beforeRequest(op, body, Date.now(), scope) ?? send(op, body, shop, agent, shopHints), scope);
}

async function send(op, body, shop, agent, shopHints) {
  const endpoint = op.path;
  const headers = { 'Client-Id': shop.clientId, 'Api-Key': shop.apiKey, Accept: 'application/json', 'User-Agent': USER_AGENT };
  let payload;
  const [mediaType] = mediaSource(op);
  if (mediaType === 'multipart/form-data') {
    payload = multipart(body);
  } else {
    payload = JSON.stringify(body);
    if (Buffer.byteLength(payload) > 2_000_000) throw new OzonError('请求体过大，请缩小查询范围。');
    headers['Content-Type'] = 'application/json';
  }
  if (op.method === 'GET') payload = undefined;
  if (op.tags.some((t) => OAUTH_TAGS.has(t))) {
    const token = shop.accessToken;
    if (!token) throw new OzonError(shop.legacy
      ? 'Ozon Delivery 接口需要 OAuth；请在 MCP env 中配置 OZON_ACCESS_TOKEN。'
      : `Ozon Delivery 接口需要 OAuth；请给店铺「${shop.name}」配置 access_token。`);
    if (/[\r\n]/.test(token)) throw new OzonError('OZON_ACCESS_TOKEN 包含无效换行。');
    headers.Authorization = 'Bearer ' + token;
  }

  const start = performance.now();
  const scope = shop.clientId;
  // Every send, retries included, goes through the account's shared 429 cooldown and the local
  // limiter. Only reads retry, at most once and within the account's retry budget; writes are
  // never retried after an ambiguous outcome.
  let retryOf = null;
  for (let attempt = 0; ; attempt += 1) {
    try {
      await awaitCooldown(op, scope);
      admitSend(op, Date.now(), scope);
    } catch (error) {
      // A retry the limiter no longer admits after its delay reports the failure that caused it.
      if (retryOf && error instanceof RateLimitError) throw new OzonError(`${retryOf}，未重试：${error.message}`);
      throw error;
    }
    let response;
    const sentAt = performance.now();
    try {
      response = await fetchImpl(BASE_URL + endpoint, {
        method: op.method, headers, body: payload, redirect: 'manual', dispatcher: agent,
      });
    } catch (error) {
      throw new OzonError(describeNetworkError(error, performance.now() - sentAt) + (op.read_only ? '' : WRITE_UNKNOWN));
    }
    if (response.status >= 300 && response.status < 400) {
      discardBody(response);
      // Never forward credential headers to a redirected host.
      throw new OzonError(`HTTP ${response.status} ${endpoint}：Ozon 返回重定向，为保护凭证未跟随。`);
    }
    if (!response.ok) {
      const delay = parseRetryAfter(response.headers.get('retry-after')) ?? DEFAULT_RETRY_MS;
      if (response.status === 429) noteRateLimited(op, scope, delay);
      if (op.read_only && attempt === 0 && RETRY_STATUSES.has(response.status) && delay <= MAX_RETRY_WAIT_MS
          && admitRetry(op, scope)) {
        discardBody(response);
        retryOf = `HTTP ${response.status} ${endpoint}`;
        await sleep(withJitter(delay));
        continue;
      }
      const text = await readErrorText(response, !op.read_only, 4096);
      let hint = '检查查询参数与官方接口版本。';
      if (response.status === 401 || response.status === 403) hint = '检查密钥有效期、角色权限、允许网络和店铺要约状态。';
      if (shopHints) hint += deniedHint(op, body, response.status, shop, text);
      if (response.status === 429) {
        const rule = rateLimitText(op.path);
        hint = `已触发 Ozon 限流${rule ? `（官方限制：${rule}）` : ''}；Retry-After=${Math.ceil(delay / 1000)} 秒，请告知用户稍后再查。`;
      }
      throw new OzonError(`HTTP ${response.status} ${endpoint}：${hint} ${text}`);
    }
    const contentType = response.headers.get('content-type');
    const data = await readResponse(response, !op.read_only, (raw) => {
      if (!(contentType ?? '').toLowerCase().includes('json')) return { content_type: contentType, base64: raw.toString('base64') };
      try {
        return parseJson(raw.toString('utf8'));
      } catch {
        throw new OzonError('Ozon 返回了无法解析的 JSON。');
      }
    });
    const result = {
      endpoint,
      ...(multiShop() ? { shop: shop.name } : {}),
      http_status: response.status,
      queried_at_utc: new Date().toISOString(),
      elapsed_ms: Math.round(performance.now() - start),
      rate_limit_remaining: response.headers.get('ratelimit-remaining'),
      data: redact(data),
      hint: shopHints ? lookupHint(op.path, body, data, shop) : undefined,
    };
    afterSuccess(op, body, result, Date.now(), scope);
    return result;
  }
}
