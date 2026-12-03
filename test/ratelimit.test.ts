import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mapLimit } from "../src/concurrency.ts";
import type { LlmConfig } from "../src/config.ts";
import { HttpClient } from "../src/http.ts";
import { LlmClient } from "../src/llm.ts";
import { createLogger } from "../src/log.ts";
import { RateLimiter } from "../src/ratelimit.ts";
import { captureLog, fakeFetch } from "./helpers.ts";

/** A fake clock: sleep() advances time instead of waiting. */
function clock(start = 1_000_000) {
  let t = start;
  const sleeps: number[] = [];
  return {
    now: () => t,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      t += ms;
    },
    sleeps,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

describe("RateLimiter", () => {
  it("spaces request starts by the minimum interval", async () => {
    const c = clock();
    const rl = new RateLimiter(1000, c);
    const starts: number[] = [];
    for (let i = 0; i < 3; i++) {
      await rl.acquire();
      starts.push(c.now());
    }
    assert.deepEqual(
      starts.map((s) => s - (starts[0] ?? 0)),
      [0, 1000, 2000],
    );
  });

  it("doesn't wait when requests are already far enough apart", async () => {
    const c = clock();
    const rl = new RateLimiter(1000, c);
    await rl.acquire();
    c.advance(5000);
    assert.equal(await rl.acquire(), 0);
  });

  it("queues parallel callers in order (one shared slot sequence)", async () => {
    // Time stands still while they wait, like real callers arriving together.
    const t = 1_000_000;
    const rl = new RateLimiter(500, { now: () => t, sleep: async () => {} });
    const waits = await Promise.all([rl.acquire(), rl.acquire(), rl.acquire(), rl.acquire()]);
    assert.deepEqual(waits, [0, 500, 1000, 1500]);
  });

  it("a cool-down pushes everyone back", async () => {
    const c = clock();
    const rl = new RateLimiter(100, c);
    await rl.acquire();
    rl.cooldown(10_000);
    assert.equal(await rl.acquire(), 10_000);
    assert.equal(await rl.acquire(), 100, "normal spacing resumes after the cool-down");
  });

  it("0 means no spacing", async () => {
    const rl = new RateLimiter(0, clock());
    assert.deepEqual(await Promise.all([rl.acquire(), rl.acquire()]), [0, 0]);
  });
});

describe("HTTP 429 handling with a limiter", () => {
  const URL = "https://llm.test/v1/chat/completions";

  it("cools everyone down for Retry-After, warns, and retries", async () => {
    const c = clock();
    const log = captureLog();
    const f = fakeFetch({
      [`POST ${URL}`]: [
        { status: 429, headers: { "retry-after": "7" } },
        { status: 429 },
        { json: { ok: true } },
      ],
    });
    const http = new HttpClient({
      service: "llm",
      baseUrl: "https://llm.test/v1",
      headers: {},
      timeoutMs: 1000,
      log: createLogger({ verbose: false, write: log.write }),
      retries: 5,
      backoffBaseMs: 2000,
      random: () => 0.5, // no jitter
      limiter: new RateLimiter(1000, c),
      fetch: f,
      sleep: c.sleep,
    });
    assert.deepEqual(await http.postJson("chat/completions", {}, { retry: true }), { ok: true });
    assert.equal(f.calls.length, 3);
    // 7 s from Retry-After, then the 2nd backoff step (2000 × 2 = 4 s), via the shared cool-down.
    assert.deepEqual(c.sleeps, [7000, 4000]);
    assert.match(
      log.lines[0] ?? "",
      /^warn: llm rate limited \(HTTP 429\); waiting 7\.0 s, then retry 1\/5 \(all requests to it pause\)$/,
    );
    assert.match(log.lines[1] ?? "", /waiting 4\.0 s, then retry 2\/5/);
  });

  it("gives up with advice when retries run out", async () => {
    const c = clock();
    const http = new HttpClient({
      service: "llm",
      baseUrl: "https://llm.test/v1",
      headers: {},
      timeoutMs: 1000,
      log: createLogger({ verbose: false, write: () => {} }),
      retries: 1,
      limiter: new RateLimiter(0, c),
      fetch: fakeFetch({ [`POST ${URL}`]: { status: 429 } }),
      sleep: c.sleep,
    });
    await assert.rejects(
      http.postJson("chat/completions", {}, { retry: true }),
      /HTTP 429 \(rate limited; for the LLM raise llm\.min_interval_ms or lower llm\.concurrency\)/,
    );
  });

  it("adds ±20% jitter to backoff so workers don't retry in lockstep", async () => {
    const waits: number[] = [];
    for (const r of [0, 1]) {
      const c = clock();
      const http = new HttpClient({
        service: "x",
        baseUrl: "https://x.test",
        headers: {},
        timeoutMs: 1000,
        log: createLogger({ verbose: false, write: () => {} }),
        retries: 1,
        backoffBaseMs: 1000,
        random: () => r,
        fetch: fakeFetch({ "GET https://x.test/a": [{ status: 503 }, { json: {} }] }),
        sleep: c.sleep,
      });
      await http.getJson("a");
      waits.push(...c.sleeps);
    }
    assert.deepEqual(waits, [800, 1200]);
  });
});

describe("LLM client spacing", () => {
  const cfg: LlmConfig = {
    baseUrl: "https://llm.test/v1",
    model: "m",
    maxContextTokens: 32768,
    maxOutputTokens: 1000,
    timeoutS: 5,
    concurrency: 2,
    minIntervalMs: 40, // real timers, kept short
    maxRetries: 5,
  };
  const reply = { json: { choices: [{ message: { content: "{}" }, finish_reason: "stop" }] } };

  it("staggers parallel requests from all passes through one limiter", async () => {
    const starts: number[] = [];
    const f = fakeFetch({
      "POST https://llm.test/v1/chat/completions": () => {
        starts.push(performance.now());
        return reply;
      },
    });
    const llm = new LlmClient({
      cfg,
      apiKey: "k",
      log: createLogger({ verbose: false, write: () => {} }),
      fetch: f,
    });
    // Like the engine: 5 files reviewed by 2 workers, then a verification call.
    await mapLimit([1, 2, 3, 4, 5], cfg.concurrency, () =>
      llm.chat([{ role: "user", content: "x" }]),
    );
    await llm.chat([{ role: "user", content: "verify" }]);
    const gaps = starts.slice(1).map((s, i) => s - (starts[i] ?? 0));
    assert.equal(starts.length, 6);
    assert.ok(
      gaps.every((g) => g >= 35), // 40 ms minus timer slack
      `every start at least ~40 ms after the previous: ${gaps.map((g) => g.toFixed(0)).join(", ")}`,
    );
  });
});
