/**
 * 模型网关的唯一 HTTP 出口：解析出全部地址后 IPv4 优先逐个尝试，并给单个地址
 * 单独计时。
 *
 * Node 原生 fetch（undici）按 DNS 顺序连第一个地址、统一用 10s 的连接超时判定，
 * 在「分到 IPv6 但没有 IPv6 出口」的移动网络/家用宽带上，每次重试都死在同一个
 * IPv6 地址上：任务一直 retry_wait，网关明明可达却永远连不上。这里移植规则导入
 * （PR #225）的地址族遍历逻辑到模型调用链：IPv4 优先、逐个地址尝试，连接超时
 * 默认放宽到 30s（`MODEL_CONNECT_TIMEOUT_MS` 可覆盖），地址切换完成前不会被判死。
 *
 * @example
 * const adapter = createOpenAICompatibleAdapter({
 *   provider: "gateway", baseUrl, resolveApiKey, connectTimeoutMs: 30_000,
 * });
 */
import { lookup } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import type { TLSSocket } from "node:tls";

/** 单个地址的连接超时：比 Node fetch 内置的 10s 宽裕，跨地址切换不会被提前判死。 */
export const DEFAULT_MODEL_CONNECT_TIMEOUT_MS = 30_000;
/** 再大也只是让网络不通时排队更久，不带来额外成功率。 */
export const MAX_MODEL_CONNECT_TIMEOUT_MS = 120_000;

export type ModelAddress = { address: string; family: number };

export type ModelTransportOptions = {
  /** 单个地址的连接超时；默认 {@link DEFAULT_MODEL_CONNECT_TIMEOUT_MS}。 */
  connectTimeoutMs?: number | undefined;
  /** 测试注入：替换真实 DNS 解析，返回顺序不需要预先排好。 */
  resolveAddresses?:
    | ((hostname: string) => Promise<readonly ModelAddress[]>)
    | undefined;
};

/**
 * 连接阶段超时。code 与 undici 的 ETIMEDOUT 对齐，这样
 * transportErrorCategory / isRetryableTransportError 会把它归为「可重试的超时」，
 * PR #230 的任务级持续重试因此照常生效。
 */
export class ModelConnectTimeoutError extends Error {
  readonly code = "ETIMEDOUT";

  constructor(message: string) {
    super(message);
    this.name = "ModelConnectTimeoutError";
  }
}

const maxRedirects = 5;
const redirectStatuses = new Set([301, 302, 303, 307, 308]);
/** 部分网关前置的 WAF 会直接拒绝没有 UA 的请求，返回 403/拦截页。 */
const modelGatewayUserAgent =
  "AperturePrism-ModelGateway/1.0 (+https://github.com/AperturePrism/AperturePrism-AI-Review)";

/**
 * 读取环境变量里的连接超时；非法值（0、负数、NaN）回退默认值，
 * 避免「配错即不设超时」让请求无限挂起。
 */
export function readModelConnectTimeoutMs(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = (env.MODEL_CONNECT_TIMEOUT_MS ?? "").trim();
  if (raw.length === 0) return DEFAULT_MODEL_CONNECT_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_MODEL_CONNECT_TIMEOUT_MS;
  }
  return Math.min(Math.trunc(parsed), MAX_MODEL_CONNECT_TIMEOUT_MS);
}

async function defaultResolveAddresses(
  hostname: string,
): Promise<readonly ModelAddress[]> {
  return lookup(hostname, { all: true, verbatim: true });
}

/**
 * IPv4 优先返回全部地址：移动网络常见「分到 IPv6 但实际没有 IPv6 出口」，
 * IPv6 排在后面就不会先被它拖到超时；同族内保持解析顺序（DNS 轮转仍然有效）。
 */
export async function resolveModelAddresses(
  hostname: string,
  resolve: (hostname: string) => Promise<readonly ModelAddress[]>,
): Promise<ModelAddress[]> {
  const literal = isIP(hostname);
  if (literal !== 0) return [{ address: hostname, family: literal }];
  const addresses = await resolve(hostname);
  if (addresses.length === 0) {
    const error: NodeJS.ErrnoException = new Error(
      `getaddrinfo ENOTFOUND ${hostname}`,
    );
    error.code = "ENOTFOUND";
    throw error;
  }
  return [...addresses].sort((left, right) => left.family - right.family);
}

type TransportRequest = {
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
};

/**
 * 连到指定地址：固定已解析的地址（lookup 回调直连），但保留 URL 的 Host 与
 * TLS SNI，因此网关的虚拟主机与证书校验照旧。连接阶段单独计时，某个地址没有
 * 出口时立刻失败并交给下一个地址。
 */
function openAddress(
  url: URL,
  address: ModelAddress,
  request: TransportRequest,
  connectTimeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<IncomingMessage> {
  return new Promise<IncomingMessage>((resolve, reject) => {
    const client = (url.protocol === "https:" ? httpsRequest : httpRequest)(
      url,
      {
        method: request.method,
        headers: request.headers,
        // 模型调用是低频长请求，不共享连接池，避免复用已被网关掐断的空闲连接。
        agent: false,
        family: address.family,
        lookup: (_hostname, _options, callback) => {
          callback(null, address.address, address.family);
        },
        ...(signal === undefined ? {} : { signal }),
      },
      resolve,
    );
    const timer = setTimeout(() => {
      client.destroy(
        new ModelConnectTimeoutError(
          `connect timeout after ${connectTimeoutMs}ms to ${address.address}`,
        ),
      );
    }, connectTimeoutMs);
    const clear = () => clearTimeout(timer);
    client.once("socket", (socket) => {
      // https 还要完成 TLS 握手，secureConnect 才算真正连上。
      if (url.protocol === "https:")
        (socket as TLSSocket).once("secureConnect", clear);
      else socket.once("connect", clear);
    });
    client.once("error", (error: Error) => {
      clear();
      reject(error);
    });
    client.once("close", clear);
    if (request.body !== undefined) client.write(request.body);
    client.end();
  });
}

/** 逐个地址尝试；取消是整体失败，换地址没有意义。 */
async function openWithAddressFallback(
  url: URL,
  request: TransportRequest,
  options: {
    connectTimeoutMs: number;
    resolve: (hostname: string) => Promise<readonly ModelAddress[]>;
    signal: AbortSignal | undefined;
  },
): Promise<IncomingMessage> {
  const hostname = url.hostname.startsWith("[")
    ? url.hostname.slice(1, -1)
    : url.hostname;
  const addresses = await resolveModelAddresses(hostname, options.resolve);
  let lastError: unknown;
  for (const address of addresses) {
    options.signal?.throwIfAborted();
    try {
      return await openAddress(
        url,
        address,
        request,
        options.connectTimeoutMs,
        options.signal,
      );
    } catch (error) {
      // 取消/整体超时换地址也不会成功。
      if (options.signal?.aborted) throw options.signal.reason;
      lastError = error;
    }
  }
  throw lastError ?? new Error(`${hostname} has no reachable address`);
}

function toHeaderRecord(
  headers: HeadersInit | undefined,
): Record<string, string> {
  const record: Record<string, string> = {};
  if (headers === undefined) return record;
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      record[key.toLowerCase()] = value;
    });
    return record;
  }
  if (Array.isArray(headers)) {
    for (const entry of headers) {
      const [key, value] = entry;
      record[key.toLowerCase()] = value;
    }
    return record;
  }
  for (const [key, value] of Object.entries(headers)) {
    record[key.toLowerCase()] = value;
  }
  return record;
}

function responseHeaders(message: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(message.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.append(key, value);
    }
  }
  return headers;
}

/** 把 Node 的响应包成 fetch 的 Response，上游（stream/JSON 读取）无需感知传输实现。 */
function toResponse(message: IncomingMessage): Response {
  const status = message.statusCode ?? 0;
  if (status < 200 || status > 599) {
    message.destroy();
    throw new Error(`model gateway responded with an invalid status ${status}`);
  }
  const bodyAllowed = status !== 204 && status !== 205 && status !== 304;
  const body = bodyAllowed
    ? (Readable.toWeb(message) as ReadableStream<Uint8Array>)
    : null;
  return new Response(body, {
    status,
    statusText: message.statusMessage ?? "",
    headers: responseHeaders(message),
  });
}

/**
 * 构造模型调用用的 fetch 实现：DNS 全量解析 → IPv4 优先 → 逐个地址连接 →
 * 单地址连接超时 → 重定向跟随。行为与原生 fetch 对齐，只是地址选择与超时更可控。
 */
export function createModelFetch(
  options: ModelTransportOptions = {},
): typeof fetch {
  const connectTimeoutMs =
    options.connectTimeoutMs ?? DEFAULT_MODEL_CONNECT_TIMEOUT_MS;
  if (!Number.isSafeInteger(connectTimeoutMs) || connectTimeoutMs <= 0) {
    throw new RangeError("connectTimeoutMs must be a positive integer");
  }
  const resolve = options.resolveAddresses ?? defaultResolveAddresses;

  return async function modelFetch(input, init) {
    const signal = init?.signal ?? undefined;
    signal?.throwIfAborted();
    let url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
    );
    let method = (init?.method ?? "GET").toUpperCase();
    const headers = toHeaderRecord(init?.headers);
    if (headers["user-agent"] === undefined) {
      headers["user-agent"] = modelGatewayUserAgent;
    }
    // 只接受未压缩正文，避免把 gzip 字节直接交给 TextDecoder。
    if (headers["accept-encoding"] === undefined) {
      headers["accept-encoding"] = "identity";
    }
    const rawBody = init?.body ?? undefined;
    if (
      rawBody !== undefined &&
      rawBody !== null &&
      typeof rawBody !== "string"
    ) {
      throw new TypeError(
        "model transport only supports string request bodies",
      );
    }
    let body = rawBody ?? undefined;
    if (body !== undefined && headers["content-length"] === undefined) {
      headers["content-length"] = String(Buffer.byteLength(body));
    }

    for (let redirects = 0; ; redirects += 1) {
      signal?.throwIfAborted();
      const message = await openWithAddressFallback(
        url,
        { method, headers, body },
        { connectTimeoutMs, resolve, signal },
      );
      const status = message.statusCode ?? 0;
      const location = message.headers.location;
      if (location === undefined || !redirectStatuses.has(status)) {
        return toResponse(message);
      }
      message.destroy();
      if (redirects >= maxRedirects) {
        throw new Error(`model gateway redirect limit exceeded: ${url.href}`);
      }
      url = new URL(location, url);
      // 与 fetch 语义一致：303 与 POST 的 301/302 改成不带正文的 GET。
      const degradedToGet =
        status === 303 ||
        ((status === 301 || status === 302) && method === "POST");
      if (degradedToGet) {
        method = "GET";
        body = undefined;
        delete headers["content-length"];
        delete headers["content-type"];
      }
    }
  };
}
