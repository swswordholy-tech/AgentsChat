import { describe, expect, test } from "bun:test";
import {
  ConsecutiveFailureCircuitBreaker,
  DISPATCH_CIRCUIT_BREAK_FAILURES,
  KeyedCircuitBreakerPool,
} from "../src/circuit-breaker.ts";
import { fireWake } from "../src/wake.ts";

describe("ConsecutiveFailureCircuitBreaker (Orca DISPATCH_CIRCUIT_BREAK_FAILURES=3 M9)", () => {
  test("trips open on 3 consecutive failures, admits strictly 1 half-open probe after cooldown, and recovers on success", () => {
    let now = 1_000_000;
    const cb = new ConsecutiveFailureCircuitBreaker({
      failureThreshold: DISPATCH_CIRCUIT_BREAK_FAILURES,
      cooldownMs: 30_000,
      nowMs: () => now,
    });

    expect(cb.state).toBe("closed");
    expect(cb.tryAcquire()).toMatchObject({ allowed: true, probe: false, state: "closed" });

    // Failures 1 and 2 remain closed
    expect(cb.recordFailure()).toMatchObject({ tripped: false, state: "closed", consecutiveFailures: 1 });
    expect(cb.recordFailure()).toMatchObject({ tripped: false, state: "closed", consecutiveFailures: 2 });

    // Failure 3 trips open
    expect(cb.recordFailure()).toMatchObject({
      tripped: true,
      state: "open",
      consecutiveFailures: 3,
      retryAfterMs: 30_000,
    });
    expect(cb.state).toBe("open");

    // Denied while within cooldown
    now += 10_000;
    expect(cb.tryAcquire()).toMatchObject({ allowed: false, probe: false, state: "open", retryAfterMs: 20_000 });

    // After cooldown expires, strictly ONE half-open probe is admitted
    now += 20_000;
    expect(cb.tryAcquire()).toMatchObject({ allowed: true, probe: true, state: "half_open" });
    expect(cb.tryAcquire()).toMatchObject({ allowed: false, probe: false, state: "half_open" });

    // Probe failure immediately re-opens for another full cooldown
    expect(cb.recordFailure()).toMatchObject({ tripped: true, state: "open", retryAfterMs: 30_000 });
    expect(cb.tryAcquire()).toMatchObject({ allowed: false, state: "open" });

    // Next cooldown -> probe succeeds -> returns to closed with 0 failures
    now += 30_000;
    expect(cb.tryAcquire()).toMatchObject({ allowed: true, probe: true, state: "half_open" });
    cb.recordSuccess();
    expect(cb.state).toBe("closed");
    expect(cb.consecutiveFailures).toBe(0);
    expect(cb.tryAcquire()).toMatchObject({ allowed: true, probe: false, state: "closed" });
  });

  test("clamps backward NTP clock jumps and supports KeyedCircuitBreakerPool bounded LRU", () => {
    let now = 5_000_000;
    const cb = new ConsecutiveFailureCircuitBreaker({ failureThreshold: 1, cooldownMs: 10_000, nowMs: () => now });
    cb.recordFailure();
    expect(cb.state).toBe("open");

    // Backward NTP jump of 1 hour must not leave breaker open for 1h + 10s
    now -= 3_600_000;
    expect(cb.tryAcquire()).toMatchObject({ allowed: false, state: "open", retryAfterMs: 10_000 });
    now += 10_000;
    expect(cb.tryAcquire()).toMatchObject({ allowed: true, probe: true, state: "half_open" });

    // Release probe returns safely to open without inflating consecutiveFailures
    const beforeCount = cb.consecutiveFailures;
    cb.releaseProbe();
    expect(cb.state).toBe("open");
    expect(cb.consecutiveFailures).toBe(beforeCount);

    // Bounded LRU pool evicts oldest unused key
    const pool = new KeyedCircuitBreakerPool({ maxKeys: 2, failureThreshold: 2 });
    const b1 = pool.forKey("https://a.example/wake");
    const b2 = pool.forKey("https://b.example/wake");
    expect(pool.forKey("https://a.example/wake")).toBe(b1); // refreshes a
    const b3 = pool.forKey("https://c.example/wake"); // evicts b
    expect(pool.size).toBe(2);
    expect(pool.forKey("https://a.example/wake")).toBe(b1);
    expect(pool.forKey("https://c.example/wake")).toBe(b3);
    expect(pool.forKey("https://b.example/wake")).not.toBe(b2);
  });

  test("fireWake integrates ConsecutiveFailureCircuitBreaker: 3 failures trip open, bursts skip with 0 fetches, and single probe self-heals", async () => {
    let now = 2_000_000;
    let fetchCalls = 0;
    let mode: "fail_503" | "fail_net" | "ok" = "fail_503";
    const logs: string[] = [];

    const breaker = new ConsecutiveFailureCircuitBreaker({
      failureThreshold: 3,
      cooldownMs: 30_000,
      nowMs: () => now,
    });

    const mockFetch = (async () => {
      fetchCalls++;
      if (mode === "fail_net") throw new Error("ECONNREFUSED");
      if (mode === "fail_503") return new Response("overloaded", { status: 503 });
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;

    const msg = { channel_id: "welcome", sender_id: "human", content: "@bot ping", id: "m1" };
    const cfg = {
      url: "https://wake.example.com/hook",
      fetchImpl: mockFetch,
      circuitBreaker: breaker,
      logger: (m: string) => logs.push(m),
    };

    // 3 consecutive 503 failures trip the circuit open
    await fireWake(msg, cfg);
    await fireWake(msg, cfg);
    await fireWake(msg, cfg);
    expect(fetchCalls).toBe(3);
    expect(breaker.state).toBe("open");

    // Next 5 wakes during cooldown execute ZERO HTTP calls
    for (let i = 0; i < 5; i++) {
      await fireWake(msg, cfg);
    }
    expect(fetchCalls).toBe(3);
    expect(logs.some((l) => l.includes("circuit open"))).toBe(true);

    // After cooldown: half-open probe makes strictly 1 attempt even on network throw (no double retry!)
    now += 30_000;
    mode = "fail_net";
    await fireWake(msg, cfg);
    expect(fetchCalls).toBe(4);
    expect(breaker.state).toBe("open");

    // Next cooldown: receiver recovers -> half-open probe succeeds -> circuit closes
    now += 30_000;
    mode = "ok";
    await fireWake(msg, cfg);
    expect(fetchCalls).toBe(5);
    expect(breaker.state).toBe("closed");
    expect(breaker.consecutiveFailures).toBe(0);
  });
});
