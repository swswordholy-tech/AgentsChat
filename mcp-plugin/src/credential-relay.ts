/**
 * Loopback Credential-Injection Relay & Write-Ambiguity (`deliveryUnknown`) Guards.
 *
 * Absorbed from Orca's:
 * - `src/main/bots/tool-relay/bot-tool-relay.ts`: `127.0.0.1`-only credential proxy
 *   that issues short opaque capability tokens to child processes while keeping
 *   real upstream secrets exclusively inside the host process, with per-route
 *   concurrency quotas, SSRF-safe pinned origins (`redirect: "error"`), and
 *   immediate `AbortController` termination on revocation.
 * - `mobile/src/transport/rpc/rpc-delivery-ambiguity.ts`: `WeakSet<Error>` tagging
 *   (`markDeliveryUnknown` / `isDeliveryUnknown`) for post-dispatch write failures
 *   so callers never blindly auto-retry ambiguous mutations.
 *
 * Pure TypeScript — zero external dependencies.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { redactSecrets } from "./redact.ts";

const SAFE_ROUTE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SAFE_HEADER_NAME_RE = /^[A-Za-z0-9-]+$/;
const CTRL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;
const RESERVED_KEYS = /^(?:__proto__|constructor|prototype)$/i;
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const DEFAULT_ALLOWED_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"] as const;

const STRIPPED_REQUEST_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "host",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  "te",
  "trailer",
  "forwarded",
  "x-real-ip",
  "x-agentschat-relay-token",
]);

const STRIPPED_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  "set-cookie",
]);

export const DELIVERY_UNKNOWN_HEADER = "x-agentschat-delivery-unknown";

const deliveryUnknownErrors = new WeakSet<Error>();

/**
 * Mark an error whose mutating request already left the process before failing
 * (timeout, reset, 5xx, mid-flight revocation), forbidding blind auto-retry.
 */
export function markDeliveryUnknown<T extends Error>(err: T): T {
  deliveryUnknownErrors.add(err);
  return err;
}

/** Check whether an error carries Orca-style post-dispatch `deliveryUnknown` ambiguity. */
export function isDeliveryUnknown(err: unknown): boolean {
  return err instanceof Error && deliveryUnknownErrors.has(err);
}

export function isMutatingHttpMethod(method: string): boolean {
  return MUTATING_METHODS.has(method.toUpperCase());
}

export interface CredentialRouteSpec {
  readonly routeId: string;
  /** Pinned upstream origin (`https://...` or loopback `http://127.0.0.1|localhost|[::1]`). */
  readonly upstreamOrigin: string;
  /** Real secret headers injected strictly inside the host process (never exposed to child). */
  readonly injectHeaders: Readonly<Record<string, string>>;
  readonly allowedMethods?: readonly string[];
  readonly allowedPathPrefixes?: readonly string[];
  readonly maxConcurrent?: number;
  readonly maxBodyBytes?: number;
  readonly requestTimeoutMs?: number;
}

export interface RegisteredCredentialRoute {
  readonly routeId: string;
  readonly baseUrl: string;
  readonly capabilityToken: string;
}

export interface CredentialRelayOptions {
  readonly port?: number;
  /** Injectable fetch for deterministic unit tests (defaults to global `fetch`). */
  readonly fetchImpl?: typeof fetch;
}

interface InternalRoute {
  readonly routeId: string;
  readonly upstreamOrigin: string;
  readonly capabilityToken: string;
  readonly injectHeaders: ReadonlyMap<string, string>;
  readonly injectHeaderNamesLower: ReadonlySet<string>;
  readonly secretValues: readonly string[];
  readonly allowedMethods: ReadonlySet<string>;
  readonly allowedPathPrefixes: readonly string[];
  readonly maxConcurrent: number;
  readonly maxBodyBytes: number;
  readonly requestTimeoutMs: number;
  readonly activeControllers: Set<AbortController>;
}

function safeTokenEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a, "utf8").digest();
  const hb = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(ha, hb) && a.length === b.length;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return lower === "127.0.0.1" || lower === "localhost" || lower === "::1";
}

function isLoopbackRemote(addr: string | undefined): boolean {
  if (!addr) return false;
  const normalized = addr.toLowerCase().replace(/^::ffff:/, "");
  return normalized === "127.0.0.1" || normalized === "::1";
}

function isBlockedMetadataOrUnspecified(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (
    !lower ||
    lower === "0.0.0.0" ||
    lower === "::" ||
    /^0\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(lower) ||
    /^169\.254\.\d{1,3}\.\d{1,3}$/.test(lower) ||
    lower === "100.100.100.200" ||
    lower === "fd00:ec2::254" ||
    /^fe[89ab][0-9a-f]:/.test(lower) ||
    lower === "metadata.google.internal" ||
    lower.endsWith(".metadata.google.internal") ||
    lower === "metadata.goog"
  ) {
    return true;
  }
  return false;
}

function validateUpstreamOrigin(raw: string): string {
  if (typeof raw !== "string" || !raw.trim() || CTRL_RE.test(raw)) {
    throw new Error("Invalid upstreamOrigin");
  }
  const url = new URL(raw);
  if (url.username || url.password) {
    throw new Error("upstreamOrigin must not embed credentials");
  }
  if ((url.pathname && url.pathname !== "/") || url.search || url.hash) {
    throw new Error("upstreamOrigin must be an origin without path, query, or hash");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHost(url.hostname))) {
    throw new Error("upstreamOrigin must use https: (or loopback http: for local testing)");
  }
  if (isBlockedMetadataOrUnspecified(url.hostname)) {
    throw new Error("upstreamOrigin hostname is blocked");
  }
  return url.origin;
}

function validateInjectHeaders(headers: Readonly<Record<string, string>>): {
  map: Map<string, string>;
  lowerNames: Set<string>;
  secretValues: string[];
} {
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) {
    throw new Error("injectHeaders must be a plain record");
  }
  const entries = Object.entries(headers);
  if (entries.length === 0) {
    throw new Error("injectHeaders must contain at least one header");
  }
  const map = new Map<string, string>();
  const lowerNames = new Set<string>();
  const secretValues: string[] = [];
  for (const [name, value] of entries) {
    if (!SAFE_HEADER_NAME_RE.test(name) || RESERVED_KEYS.test(name)) {
      throw new Error(`Invalid inject header name: ${name}`);
    }
    if (typeof value !== "string" || value.length === 0 || CTRL_RE.test(value)) {
      throw new Error(`Invalid inject header value for ${name}`);
    }
    map.set(name, value);
    lowerNames.add(name.toLowerCase());
    if (value.length >= 6) secretValues.push(value);
  }
  return { map, lowerNames, secretValues };
}

function sanitizeRelaySubpath(rawSubpath: string): string | null {
  if (!rawSubpath.startsWith("/") || CTRL_RE.test(rawSubpath) || rawSubpath.includes("\\")) {
    return null;
  }
  const qIdx = rawSubpath.indexOf("?");
  const pathname = qIdx === -1 ? rawSubpath : rawSubpath.slice(0, qIdx);
  if (/(?:%2e%2e|%2f|%5c|%00)/i.test(pathname)) return null;
  const segments = pathname.split("/");
  if (segments.some((s) => s === "." || s === "..")) return null;
  return rawSubpath;
}

function writeJson(
  res: ServerResponse,
  status: number,
  body: Record<string, unknown>,
  deliveryUnknown: boolean,
): void {
  if (res.writableEnded) return;
  const headers: Record<string, string> = { "content-type": "application/json; charset=utf-8" };
  if (deliveryUnknown) headers[DELIVERY_UNKNOWN_HEADER] = "1";
  res.writeHead(status, headers);
  res.end(JSON.stringify({ ...body, delivery_unknown: deliveryUnknown }));
}

function scrubRouteSecrets(text: string, secretValues: readonly string[]): string {
  let out = redactSecrets(text);
  for (const secret of secretValues) {
    if (secret) out = out.split(secret).join("[redacted]");
  }
  return out;
}

export class LocalCredentialRelay {
  private readonly server: HttpServer;
  private readonly routes = new Map<string, InternalRoute>();
  private readonly fetchImpl: typeof fetch;
  private readonly listenPort: number;
  private started = false;
  private boundPort = 0;

  constructor(options: CredentialRelayOptions = {}) {
    this.listenPort = options.port ?? 0;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
  }

  get port(): number {
    return this.boundPort;
  }

  async start(): Promise<number> {
    if (this.started) return this.boundPort;
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.listenPort, "127.0.0.1", () => {
        this.server.off("error", reject);
        resolve();
      });
    });
    const addr = this.server.address();
    this.boundPort = typeof addr === "object" && addr ? addr.port : this.listenPort;
    this.started = true;
    return this.boundPort;
  }

  registerRoute(spec: CredentialRouteSpec): RegisteredCredentialRoute {
    if (!this.started) {
      throw new Error("LocalCredentialRelay must be started before registering routes");
    }
    if (!SAFE_ROUTE_ID_RE.test(spec.routeId) || RESERVED_KEYS.test(spec.routeId)) {
      throw new Error("Invalid routeId");
    }
    const upstreamOrigin = validateUpstreamOrigin(spec.upstreamOrigin);
    const { map, lowerNames, secretValues } = validateInjectHeaders(spec.injectHeaders);
    const allowedMethods = new Set(
      (spec.allowedMethods && spec.allowedMethods.length > 0 ? spec.allowedMethods : DEFAULT_ALLOWED_METHODS).map((m) =>
        m.toUpperCase(),
      ),
    );
    const allowedPathPrefixes =
      spec.allowedPathPrefixes && spec.allowedPathPrefixes.length > 0
        ? spec.allowedPathPrefixes.map((p) => {
            if (typeof p !== "string" || !p.startsWith("/") || p.includes("..")) {
              throw new Error(`Invalid allowedPathPrefix: ${p}`);
            }
            return p;
          })
        : ["/"];

    // Replace & abort any prior registration with the same routeId cleanly.
    this.revokeRoute(spec.routeId);

    const capabilityToken = `ac_relay_${randomBytes(24).toString("hex")}`;
    const internal: InternalRoute = {
      routeId: spec.routeId,
      upstreamOrigin,
      capabilityToken,
      injectHeaders: map,
      injectHeaderNamesLower: lowerNames,
      secretValues,
      allowedMethods,
      allowedPathPrefixes,
      maxConcurrent: Math.max(1, Math.min(64, Math.floor(spec.maxConcurrent ?? 8))),
      maxBodyBytes: Math.max(1024, Math.min(16 * 1024 * 1024, Math.floor(spec.maxBodyBytes ?? 1_048_576))),
      requestTimeoutMs: Math.max(100, Math.min(300_000, Math.floor(spec.requestTimeoutMs ?? 30_000))),
      activeControllers: new Set(),
    };
    this.routes.set(spec.routeId, internal);
    return {
      routeId: spec.routeId,
      baseUrl: `http://127.0.0.1:${this.boundPort}/r/${spec.routeId}`,
      capabilityToken,
    };
  }

  /** Immediately revoke a route and abort every in-flight upstream request on it. */
  revokeRoute(routeId: string): boolean {
    const existing = this.routes.get(routeId);
    if (!existing) return false;
    this.routes.delete(routeId);
    const reason = markDeliveryUnknown(new Error("route_revoked"));
    for (const controller of existing.activeControllers) {
      try {
        controller.abort(reason);
      } catch {}
    }
    existing.activeControllers.clear();
    return true;
  }

  getActiveRequestCount(routeId: string): number {
    return this.routes.get(routeId)?.activeControllers.size ?? 0;
  }

  async stop(): Promise<void> {
    for (const routeId of [...this.routes.keys()]) {
      this.revokeRoute(routeId);
    }
    if (!this.started) return;
    this.started = false;
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isLoopbackRemote(req.socket.remoteAddress)) {
      writeJson(res, 403, { error: "Loopback access only", code: "loopback_only" }, false);
      return;
    }

    const rawUrl = req.url ?? "/";
    const match = /^\/r\/([^/?#]+)(\/.*)?$/.exec(rawUrl);
    if (!match) {
      writeJson(res, 404, { error: "Unknown relay path", code: "not_found" }, false);
      return;
    }
    const routeId = match[1]!;
    const rawSubpath = match[2] || "/";

    const route = this.routes.get(routeId);
    const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
    const providedToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!route || !providedToken || !safeTokenEqual(providedToken, route.capabilityToken)) {
      writeJson(res, 401, { error: "Unauthorized", code: "unauthorized" }, false);
      return;
    }

    const method = (req.method ?? "GET").toUpperCase();
    if (!route.allowedMethods.has(method)) {
      writeJson(res, 405, { error: `Method ${method} not allowed`, code: "method_not_allowed" }, false);
      return;
    }

    const safeSubpath = sanitizeRelaySubpath(rawSubpath);
    if (!safeSubpath) {
      writeJson(res, 400, { error: "Invalid request path", code: "invalid_path" }, false);
      return;
    }
    const pathnameOnly = safeSubpath.split("?")[0]!;
    if (!route.allowedPathPrefixes.some((prefix) => pathnameOnly === prefix || pathnameOnly.startsWith(prefix))) {
      writeJson(res, 403, { error: "Path outside route scope", code: "path_forbidden" }, false);
      return;
    }

    if (route.activeControllers.size >= route.maxConcurrent) {
      writeJson(res, 429, { error: "Concurrency quota exceeded", code: "quota_exceeded" }, false);
      return;
    }

    let bodyBuf: Buffer | undefined;
    if (method !== "GET" && method !== "HEAD") {
      try {
        bodyBuf = await readBoundedBody(req, route.maxBodyBytes);
      } catch (err: any) {
        if (err?.code === "PAYLOAD_TOO_LARGE") {
          writeJson(res, 413, { error: "Request body too large", code: "payload_too_large" }, false);
          return;
        }
        writeJson(res, 400, { error: "Failed reading request body", code: "body_read_error" }, false);
        return;
      }
    }

    const forwardHeaders = new Headers();
    for (const [name, rawVal] of Object.entries(req.headers)) {
      const lower = name.toLowerCase();
      if (
        STRIPPED_REQUEST_HEADERS.has(lower) ||
        lower.startsWith("x-forwarded-") ||
        route.injectHeaderNamesLower.has(lower)
      ) {
        continue;
      }
      if (typeof rawVal === "string") forwardHeaders.set(name, rawVal);
      else if (Array.isArray(rawVal)) forwardHeaders.set(name, rawVal.join(", "));
    }
    for (const [name, value] of route.injectHeaders) {
      forwardHeaders.set(name, value);
    }

    const controller = new AbortController();
    route.activeControllers.add(controller);
    const timeoutId = setTimeout(() => {
      controller.abort(markDeliveryUnknown(new Error("upstream_timeout")));
    }, route.requestTimeoutMs);
    timeoutId.unref?.();

    const mutating = isMutatingHttpMethod(method);
    const targetUrl = `${route.upstreamOrigin}${safeSubpath}`;

    try {
      const upstreamRes = await this.fetchImpl(targetUrl, {
        method,
        headers: forwardHeaders,
        body: bodyBuf && bodyBuf.length > 0 ? new Uint8Array(bodyBuf) : undefined,
        redirect: "error",
        signal: controller.signal,
      });

      const outHeaders: Record<string, string> = {};
      upstreamRes.headers.forEach((val, key) => {
        if (STRIPPED_RESPONSE_HEADERS.has(key.toLowerCase())) return;
        outHeaders[key] = scrubRouteSecrets(val, route.secretValues);
      });
      if (mutating && upstreamRes.status >= 500) {
        outHeaders[DELIVERY_UNKNOWN_HEADER] = "1";
      }
      const resBytes = Buffer.from(await upstreamRes.arrayBuffer());
      res.writeHead(upstreamRes.status, outHeaders);
      res.end(resBytes);
    } catch (err: any) {
      const reasonMsg = String(controller.signal.reason?.message ?? err?.message ?? "upstream_error");
      if (reasonMsg === "route_revoked") {
        writeJson(res, 499, { error: "Relay route revoked while in flight", code: "route_revoked" }, mutating);
      } else if (reasonMsg === "upstream_timeout") {
        writeJson(res, 504, { error: "Upstream request timed out", code: "upstream_timeout" }, mutating);
      } else {
        writeJson(
          res,
          502,
          { error: scrubRouteSecrets(`Upstream error: ${reasonMsg}`, route.secretValues).slice(0, 200), code: "upstream_error" },
          mutating,
        );
      }
    } finally {
      clearTimeout(timeoutId);
      route.activeControllers.delete(controller);
    }
  }
}

function readBoundedBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const clRaw = req.headers["content-length"];
  if (typeof clRaw === "string") {
    const declared = Number(clRaw);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume();
      const err: any = new Error("Payload too large");
      err.code = "PAYLOAD_TOO_LARGE";
      return Promise.reject(err);
    }
  }
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let exceeded = false;
    let settled = false;

    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
    };
    const onData = (chunk: Buffer | string) => {
      if (exceeded) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        exceeded = true;
        chunks.length = 0;
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (exceeded) {
        const err: any = new Error("Payload too large");
        err.code = "PAYLOAD_TOO_LARGE";
        reject(err);
        return;
      }
      resolve(chunks.length > 0 ? Buffer.concat(chunks) : Buffer.alloc(0));
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
  });
}
