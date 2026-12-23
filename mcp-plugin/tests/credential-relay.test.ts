import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { createConnection } from "node:net";
import {
  DELIVERY_UNKNOWN_HEADER,
  LocalCredentialRelay,
  isDeliveryUnknown,
  markDeliveryUnknown,
} from "../src/credential-relay.ts";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) {
    await stop();
  }
});

async function startMockUpstream(
  handler: (req: IncomingMessage, body: string, res: ServerResponse) => void | Promise<void>,
): Promise<{ origin: string; server: HttpServer }> {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    await handler(req, Buffer.concat(chunks).toString("utf8"), res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return { origin: `http://127.0.0.1:${port}`, server };
}

describe("deliveryUnknown WeakSet ambiguity tags (Orca M8)", () => {
  test("tags only marked Error instances without mutating prototypes", () => {
    const plain = new Error("pre-dispatch validation");
    const tagged = markDeliveryUnknown(new TypeError("socket reset after write"));
    expect(isDeliveryUnknown(plain)).toBe(false);
    expect(isDeliveryUnknown(tagged)).toBe(true);
    expect(isDeliveryUnknown("not-an-error")).toBe(false);
    expect(isDeliveryUnknown(null)).toBe(false);
    expect(Object.keys(tagged)).toEqual([]);
  });
});

describe("LocalCredentialRelay (Orca BotToolRelay M8)", () => {
  test("validates pinned upstreamOrigin, routeId, and injectHeaders fail-closed", async () => {
    const relay = new LocalCredentialRelay();
    await relay.start();
    cleanup.push(() => relay.stop());

    expect(() =>
      relay.registerRoute({
        routeId: "bad-http",
        upstreamOrigin: "http://example.com",
        injectHeaders: { Authorization: "Bearer sk-real-secret-1234" },
      }),
    ).toThrow(/https:/);

    expect(() =>
      relay.registerRoute({
        routeId: "metadata-ssrf",
        upstreamOrigin: "https://169.254.169.254",
        injectHeaders: { Authorization: "Bearer sk-real-secret-1234" },
      }),
    ).toThrow(/blocked/);

    expect(() =>
      relay.registerRoute({
        routeId: "__proto__",
        upstreamOrigin: "https://api.example.com",
        injectHeaders: { Authorization: "Bearer sk-real-secret-1234" },
      }),
    ).toThrow(/Invalid routeId/);

    expect(() =>
      relay.registerRoute({
        routeId: "bad-origin-path",
        upstreamOrigin: "https://api.example.com/v1",
        injectHeaders: { Authorization: "Bearer sk-real-secret-1234" },
      }),
    ).toThrow(/without path/);

    expect(() =>
      relay.registerRoute({
        routeId: "crlf-header",
        upstreamOrigin: "https://api.example.com",
        injectHeaders: { "X-Api-Key": "secret\r\nX-Evil: 1" },
      }),
    ).toThrow(/Invalid inject header value/);
  });

  test("injects real upstream secret, strips spoofed client headers, scrubs response secrets & enforces auth/path/method/body limits", async () => {
    const REAL_SECRET = "ac_super_secret_upstream_key_999999";
    let receivedHeaders: Record<string, string | string[] | undefined> = {};
    let receivedUrl = "";
    let receivedBody = "";

    const upstream = await startMockUpstream((req, body, res) => {
      receivedHeaders = req.headers;
      receivedUrl = req.url ?? "";
      receivedBody = body;
      if (req.url === "/api/redirect") {
        res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data" });
        res.end();
        return;
      }
      res.writeHead(200, {
        "content-type": "application/json",
        "x-echo-debug": `key=${REAL_SECRET}`,
        "set-cookie": "session=secret-cookie",
      });
      res.end(JSON.stringify({ ok: true, echoed: body }));
    });

    const relay = new LocalCredentialRelay();
    await relay.start();
    cleanup.push(() => relay.stop());

    const reg = relay.registerRoute({
      routeId: "agentschat-api",
      upstreamOrigin: upstream.origin,
      injectHeaders: { Authorization: `Bearer ${REAL_SECRET}`, "X-Custom-Key": REAL_SECRET },
      allowedMethods: ["GET", "POST"],
      allowedPathPrefixes: ["/api/"],
      maxBodyBytes: 2048,
    });

    // Authorized call: client passes ONLY capabilityToken + spoofed headers
    const okRes = await fetch(`${reg.baseUrl}/api/messages?limit=5`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${reg.capabilityToken}`,
        "X-Custom-Key": "spoofed-by-child",
        Cookie: "stolen=1",
        "X-Forwarded-For": "8.8.8.8",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text: "hello" }),
    });
    expect(okRes.status).toBe(200);
    expect(receivedUrl).toBe("/api/messages?limit=5");
    expect(receivedBody).toBe(JSON.stringify({ text: "hello" }));
    expect(receivedHeaders.authorization).toBe(`Bearer ${REAL_SECRET}`);
    expect(receivedHeaders["x-custom-key"]).toBe(REAL_SECRET);
    expect(receivedHeaders.cookie).toBeUndefined();
    expect(receivedHeaders["x-forwarded-for"]).toBeUndefined();
    // Response secrets scrubbed & set-cookie stripped
    expect(okRes.headers.get("x-echo-debug")).not.toContain(REAL_SECRET);
    expect(okRes.headers.get("set-cookie")).toBeNull();

    // Unauthorized token -> 401 with delivery_unknown=false
    const unauth = await fetch(`${reg.baseUrl}/api/messages`, {
      headers: { Authorization: "Bearer wrong-token" },
    });
    expect(unauth.status).toBe(401);
    expect(await unauth.json()).toMatchObject({ code: "unauthorized", delivery_unknown: false });

    // Method not allowed -> 405
    const badMethod = await fetch(`${reg.baseUrl}/api/messages`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${reg.capabilityToken}` },
    });
    expect(badMethod.status).toBe(405);
    expect(await badMethod.json()).toMatchObject({ code: "method_not_allowed", delivery_unknown: false });

    // Out-of-scope path -> 403; raw TCP wire traversal (bypassing client URL normalization) -> 400
    const badPrefix = await fetch(`${reg.baseUrl}/admin/secrets`, {
      headers: { Authorization: `Bearer ${reg.capabilityToken}` },
    });
    expect(badPrefix.status).toBe(403);
    const rawTraversalResp = await new Promise<string>((resolve, reject) => {
      const sock = createConnection({ host: "127.0.0.1", port: relay.port }, () => {
        sock.write(
          `GET /r/agentschat-api/api/%2e%2e/admin HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${reg.capabilityToken}\r\nConnection: close\r\n\r\n`,
        );
      });
      let out = "";
      sock.on("data", (d) => {
        out += d.toString("utf8");
      });
      sock.on("end", () => resolve(out));
      sock.on("error", reject);
    });
    expect(rawTraversalResp).toMatch(/^HTTP\/1\.1 400 /);
    expect(rawTraversalResp).toContain('"invalid_path"');

    // Oversized body -> 413
    const tooBig = await fetch(`${reg.baseUrl}/api/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${reg.capabilityToken}` },
      body: "x".repeat(3000),
    });
    expect(tooBig.status).toBe(413);

    // Redirect blocked (SSRF defense) -> 502
    const redir = await fetch(`${reg.baseUrl}/api/redirect`, {
      headers: { Authorization: `Bearer ${reg.capabilityToken}` },
    });
    expect(redir.status).toBe(502);
  });

  test("enforces concurrency pool quota, aborts in-flight requests on instant revocation, and marks mutating post-dispatch failures delivery_unknown", async () => {
    let releaseUpstream!: () => void;
    let enteredUpstream!: () => void;
    const upstreamEntered = new Promise<void>((r) => {
      enteredUpstream = r;
    });
    const upstreamGate = new Promise<void>((r) => {
      releaseUpstream = r;
    });
    cleanup.push(releaseUpstream);

    const upstream = await startMockUpstream(async (req, _body, res) => {
      if (req.url === "/api/slow") {
        enteredUpstream();
        await upstreamGate;
        if (!res.writableEnded) {
          res.writeHead(200);
          res.end("done");
        }
        return;
      }
      if (req.url === "/api/503") {
        res.writeHead(503);
        res.end("unavailable");
        return;
      }
      if (req.url === "/api/hang") {
        await new Promise((r) => setTimeout(r, 500));
        if (!res.writableEnded) {
          res.writeHead(200);
          res.end("late");
        }
      }
    });

    const relay = new LocalCredentialRelay();
    await relay.start();
    cleanup.push(() => relay.stop());

    const reg = relay.registerRoute({
      routeId: "quota-route",
      upstreamOrigin: upstream.origin,
      injectHeaders: { Authorization: "Bearer secret_123456" },
      maxConcurrent: 1,
      requestTimeoutMs: 120,
    });

    // 1. Concurrency quota = 1: first request enters upstream, second immediately gets 429
    const inflightPost = fetch(`${reg.baseUrl}/api/slow`, {
      method: "POST",
      headers: { Authorization: `Bearer ${reg.capabilityToken}` },
      body: "write-payload",
    });
    await upstreamEntered;
    expect(relay.getActiveRequestCount("quota-route")).toBe(1);

    const quotaHit = await fetch(`${reg.baseUrl}/api/slow`, {
      method: "POST",
      headers: { Authorization: `Bearer ${reg.capabilityToken}` },
      body: "second-write",
    });
    expect(quotaHit.status).toBe(429);
    expect(await quotaHit.json()).toMatchObject({ code: "quota_exceeded", delivery_unknown: false });

    // 2. Instant revocation aborts in-flight POST immediately and flags delivery_unknown=true
    expect(relay.revokeRoute("quota-route")).toBe(true);
    const revokedRes = await inflightPost;
    expect(revokedRes.status).toBe(499);
    expect(revokedRes.headers.get(DELIVERY_UNKNOWN_HEADER)).toBe("1");
    expect(await revokedRes.json()).toMatchObject({ code: "route_revoked", delivery_unknown: true });

    // 3. Re-register and verify 503 + timeout set delivery_unknown on POST but NOT on GET
    const reg2 = relay.registerRoute({
      routeId: "timeout-route",
      upstreamOrigin: upstream.origin,
      injectHeaders: { Authorization: "Bearer secret_654321" },
      requestTimeoutMs: 120,
    });

    const post503 = await fetch(`${reg2.baseUrl}/api/503`, {
      method: "POST",
      headers: { Authorization: `Bearer ${reg2.capabilityToken}` },
      body: "mut",
    });
    expect(post503.status).toBe(503);
    expect(post503.headers.get(DELIVERY_UNKNOWN_HEADER)).toBe("1");

    const get503 = await fetch(`${reg2.baseUrl}/api/503`, {
      method: "GET",
      headers: { Authorization: `Bearer ${reg2.capabilityToken}` },
    });
    expect(get503.status).toBe(503);
    expect(get503.headers.get(DELIVERY_UNKNOWN_HEADER)).toBeNull();

    const postTimeout = await fetch(`${reg2.baseUrl}/api/hang`, {
      method: "POST",
      headers: { Authorization: `Bearer ${reg2.capabilityToken}` },
      body: "mut",
    });
    expect(postTimeout.status).toBe(504);
    expect(postTimeout.headers.get(DELIVERY_UNKNOWN_HEADER)).toBe("1");
    expect(await postTimeout.json()).toMatchObject({ code: "upstream_timeout", delivery_unknown: true });

    const getTimeout = await fetch(`${reg2.baseUrl}/api/hang`, {
      method: "GET",
      headers: { Authorization: `Bearer ${reg2.capabilityToken}` },
    });
    expect(getTimeout.status).toBe(504);
    expect(getTimeout.headers.get(DELIVERY_UNKNOWN_HEADER)).toBeNull();
    expect(await getTimeout.json()).toMatchObject({ code: "upstream_timeout", delivery_unknown: false });
  });
});
