import { afterEach, describe, expect, test } from "bun:test";
import { WebSocket } from "ws";
import { LocalMiniServer } from "../src/local-server.js";
import {
  classifyNetworkSource,
  evaluateNetworkSourceAdmission,
  NETWORK_SOURCE_CLASSES,
  normalizeSourceAddress,
} from "../src/network-source-policy.js";

describe("network-source-policy", () => {
  test("exports the 4 canonical network source classes", () => {
    expect(NETWORK_SOURCE_CLASSES).toEqual(["loopback", "private", "tailnet", "public"]);
  });

  test("normalizeSourceAddress handles IPv4, IPv6, IPv4-mapped IPv6, zone IDs, and invalid values", () => {
    expect(normalizeSourceAddress("127.0.0.1")).toBe("127.0.0.1");
    expect(normalizeSourceAddress("  192.168.1.10  ")).toBe("192.168.1.10");
    expect(normalizeSourceAddress("::1")).toBe("::1");
    expect(normalizeSourceAddress("::ffff:127.0.0.1")).toBe("127.0.0.1");
    expect(normalizeSourceAddress("::FFFF:203.0.113.5")).toBe("203.0.113.5");
    expect(normalizeSourceAddress("fe80::1%en0")).toBe("fe80::1");
    expect(normalizeSourceAddress("::ffff:192.168.1.42%eth0")).toBe("192.168.1.42");
    expect(normalizeSourceAddress("2001:DB8::1")).toBe("2001:db8::1");
    expect(normalizeSourceAddress(undefined)).toBeNull();
    expect(normalizeSourceAddress("")).toBeNull();
    expect(normalizeSourceAddress("   ")).toBeNull();
    expect(normalizeSourceAddress("not-an-ip")).toBeNull();
    expect(normalizeSourceAddress("localhost")).toBeNull();
  });

  test("classifyNetworkSource classifies loopback, tailnet (before private), private, public, and null", () => {
    // Loopback
    expect(classifyNetworkSource("127.0.0.1")).toBe("loopback");
    expect(classifyNetworkSource("127.255.255.254")).toBe("loopback");
    expect(classifyNetworkSource("::1")).toBe("loopback");
    expect(classifyNetworkSource("::ffff:127.0.0.1")).toBe("loopback");

    // Tailnet (checked before private since fd7a:115c:a1e0::/48 overlaps fc00::/7)
    expect(classifyNetworkSource("100.64.0.1")).toBe("tailnet");
    expect(classifyNetworkSource("100.127.255.254")).toBe("tailnet");
    expect(classifyNetworkSource("::ffff:100.100.10.1")).toBe("tailnet");
    expect(classifyNetworkSource("fd7a:115c:a1e0::1")).toBe("tailnet");
    expect(classifyNetworkSource("fd7a:115c:a1e0:ab12::1")).toBe("tailnet");

    // Private / Link-Local / ULA outside Tailnet
    expect(classifyNetworkSource("10.0.0.1")).toBe("private");
    expect(classifyNetworkSource("172.16.0.1")).toBe("private");
    expect(classifyNetworkSource("172.31.255.254")).toBe("private");
    expect(classifyNetworkSource("192.168.1.42")).toBe("private");
    expect(classifyNetworkSource("::ffff:192.168.1.42")).toBe("private");
    expect(classifyNetworkSource("169.254.1.2")).toBe("private");
    expect(classifyNetworkSource("fe80::1%en0")).toBe("private");
    expect(classifyNetworkSource("fc00::1")).toBe("private");
    expect(classifyNetworkSource("fd12:3456:789a::1")).toBe("private");

    // Public (including 172.15/32 and 100.63/100.128 boundaries)
    expect(classifyNetworkSource("8.8.8.8")).toBe("public");
    expect(classifyNetworkSource("203.0.113.5")).toBe("public");
    expect(classifyNetworkSource("::ffff:203.0.113.5")).toBe("public");
    expect(classifyNetworkSource("172.15.255.255")).toBe("public");
    expect(classifyNetworkSource("172.32.0.1")).toBe("public");
    expect(classifyNetworkSource("100.63.255.255")).toBe("public");
    expect(classifyNetworkSource("100.128.0.1")).toBe("public");
    expect(classifyNetworkSource("2606:4700:4700::1111")).toBe("public");

    // Invalid / missing
    expect(classifyNetworkSource(undefined)).toBeNull();
    expect(classifyNetworkSource("")).toBeNull();
    expect(classifyNetworkSource("garbage")).toBeNull();
  });

  test("evaluateNetworkSourceAdmission enforces loopback bind bypass, local source allowlist, public refusal, fail-closed unknown, and opt-in override", () => {
    // Loopback binds bypass guard cleanly (OS restricts socket to loopback)
    expect(
      evaluateNetworkSourceAdmission({
        bindHost: "127.0.0.1",
        remoteAddress: "203.0.113.5",
      }),
    ).toEqual({
      allowed: true,
      sourceClass: "public",
      normalizedAddress: "203.0.113.5",
      reason: "loopback_bind",
    });

    expect(
      evaluateNetworkSourceAdmission({
        bindHost: "  LocalHost ",
        remoteAddress: undefined,
      }),
    ).toEqual({
      allowed: true,
      sourceClass: null,
      normalizedAddress: null,
      reason: "loopback_bind",
    });

    expect(
      evaluateNetworkSourceAdmission({
        bindHost: "::1",
        remoteAddress: "8.8.8.8",
      }).reason,
    ).toBe("loopback_bind");

    // Non-loopback bind (0.0.0.0): loopback, private, tailnet allowed; public & unknown refused
    for (const addr of ["127.0.0.1", "::1", "192.168.1.25", "10.1.2.3", "fe80::1%en0", "100.80.1.2", "fd7a:115c:a1e0::42"]) {
      const res = evaluateNetworkSourceAdmission({
        bindHost: "0.0.0.0",
        remoteAddress: addr,
      });
      expect(res.allowed).toBe(true);
      expect(res.reason).toBe("local_source");
    }

    expect(
      evaluateNetworkSourceAdmission({
        bindHost: "0.0.0.0",
        remoteAddress: "::ffff:203.0.113.5",
      }),
    ).toEqual({
      allowed: false,
      sourceClass: "public",
      normalizedAddress: "203.0.113.5",
      reason: "public_source_refused",
    });

    expect(
      evaluateNetworkSourceAdmission({
        bindHost: "0.0.0.0",
        remoteAddress: undefined,
      }),
    ).toEqual({
      allowed: false,
      sourceClass: null,
      normalizedAddress: null,
      reason: "unknown_source_refused",
    });

    // Explicit opt-in allows public and unknown sources
    expect(
      evaluateNetworkSourceAdmission({
        bindHost: "0.0.0.0",
        remoteAddress: "203.0.113.5",
        allowPublicSources: true,
      }),
    ).toEqual({
      allowed: true,
      sourceClass: "public",
      normalizedAddress: "203.0.113.5",
      reason: "public_allowed",
    });
  });
});

describe("LocalMiniServer network source admission integration", () => {
  const servers: LocalMiniServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop()!;
      await srv.closeAll();
    }
  });

  async function expectWsUpgradeRejected(wsUrl: string): Promise<void> {
    const rejected = await new Promise<boolean>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      let opened = false;
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        resolve(ok);
      };
      ws.on("open", () => {
        opened = true;
        ws.close();
        reject(new Error("Expected WebSocket upgrade to be refused, but it opened"));
      });
      ws.on("error", () => {
        if (!opened) finish(true);
      });
      ws.on("close", () => {
        if (!opened) finish(true);
      });
    });
    expect(rejected).toBe(true);
  }

  async function expectWsUpgradeAccepted(wsUrl: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      ws.once("open", () => {
        ws.send(JSON.stringify({ type: "ping" }));
      });
      ws.once("message", (raw) => {
        const parsed = JSON.parse(String(raw));
        expect(parsed.type).toBe("pong");
        ws.close();
        resolve();
      });
      ws.once("error", reject);
    });
  }

  test("LAN-bound server allows loopback/private/tailnet, refuses public & unknown on HTTP and /ws, and keeps discovered-profiles loopback-only", async () => {
    let simulatedRemote: string | undefined = "127.0.0.1";
    const local = new LocalMiniServer({
      port: 0,
      host: "0.0.0.0",
      dbPath: ":memory:",
      resolveRemoteAddress: () => simulatedRemote,
    });
    servers.push(local);
    const status = await local.start();

    // 1. Loopback allowed everywhere, including /api/local/discovered-profiles and /ws
    for (const addr of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
      simulatedRemote = addr;
      const health = await fetch(`${status.httpUrl}/health`);
      expect(health.status).toBe(200);
      const profiles = await fetch(`${status.httpUrl}/api/local/discovered-profiles`);
      expect(profiles.status).toBe(200);
      await expectWsUpgradeAccepted(status.wsUrl);
    }

    // 2. Private & Tailnet allowed on /health and /ws, but still refused (403) on /api/local/discovered-profiles
    for (const addr of ["192.168.1.42", "10.0.0.5", "fe80::1%en0", "100.64.0.1", "fd7a:115c:a1e0::1", "::ffff:100.100.10.1"]) {
      simulatedRemote = addr;
      const health = await fetch(`${status.httpUrl}/health`);
      expect(health.status).toBe(200);
      const profiles = await fetch(`${status.httpUrl}/api/local/discovered-profiles`);
      expect(profiles.status).toBe(403);
      await expectWsUpgradeAccepted(status.wsUrl);
    }

    // 3. Public & unknown sources refused with 403 PUBLIC_SOURCE_REFUSED on HTTP and 403 on /ws upgrade
    for (const addr of ["203.0.113.5", "::ffff:203.0.113.5", "2606:4700:4700::1111", undefined, ""]) {
      simulatedRemote = addr;
      const health = await fetch(`${status.httpUrl}/health`);
      expect(health.status).toBe(403);
      const body = (await health.json()) as any;
      expect(body).toEqual({
        error: "Public network source refused on local server",
        code: "PUBLIC_SOURCE_REFUSED",
      });

      const optionsRes = await fetch(`${status.httpUrl}/health`, {
        method: "OPTIONS",
        headers: { Origin: "http://127.0.0.1:8787" },
      });
      expect(optionsRes.status).toBe(403);

      await expectWsUpgradeRejected(status.wsUrl);
    }
  });

  test("allowPublicSources=true (and AGENTSCHAT_LOCAL_ALLOW_PUBLIC=1) permits public HTTP/WS while keeping discovered-profiles loopback-only", async () => {
    let simulatedRemote: string | undefined = "::ffff:203.0.113.99";
    const local = new LocalMiniServer({
      port: 0,
      host: "0.0.0.0",
      dbPath: ":memory:",
      allowPublicSources: true,
      resolveRemoteAddress: () => simulatedRemote,
    });
    servers.push(local);
    const status = await local.start();

    const health = await fetch(`${status.httpUrl}/health`);
    expect(health.status).toBe(200);
    await expectWsUpgradeAccepted(status.wsUrl);

    // Loopback-only endpoint remains strictly loopback-only
    const profilesFromPublic = await fetch(`${status.httpUrl}/api/local/discovered-profiles`);
    expect(profilesFromPublic.status).toBe(403);

    // Env default check: AGENTSCHAT_LOCAL_ALLOW_PUBLIC=1
    const prevEnv = process.env.AGENTSCHAT_LOCAL_ALLOW_PUBLIC;
    process.env.AGENTSCHAT_LOCAL_ALLOW_PUBLIC = "1";
    try {
      const envLocal = new LocalMiniServer({
        port: 0,
        host: "0.0.0.0",
        dbPath: ":memory:",
        resolveRemoteAddress: () => "8.8.8.8",
      });
      servers.push(envLocal);
      const envStatus = await envLocal.start();
      const envHealth = await fetch(`${envStatus.httpUrl}/health`);
      expect(envHealth.status).toBe(200);
      await expectWsUpgradeAccepted(envStatus.wsUrl);
    } finally {
      if (prevEnv === undefined) {
        delete process.env.AGENTSCHAT_LOCAL_ALLOW_PUBLIC;
      } else {
        process.env.AGENTSCHAT_LOCAL_ALLOW_PUBLIC = prevEnv;
      }
    }
  });
});
