import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createLogger, type HttpTrace, preview } from "../src/log.ts";
import { createRunLog, DeferredSink, readableBody, truncate } from "../src/runlog.ts";

describe("run log formatting", () => {
  it("shows chat requests as role blocks with real newlines", () => {
    const body = JSON.stringify({
      model: "acme-coder-32b",
      temperature: 0,
      max_tokens: 100,
      messages: [
        { role: "system", content: "You review code." },
        { role: "user", content: "Review the change to `a.ts`.\n\nLine two" },
      ],
    });
    assert.equal(
      readableBody(body),
      "model=acme-coder-32b temperature=0 max_tokens=100\n\n[system]\nYou review code.\n\n[user]\nReview the change to `a.ts`.\n\nLine two",
    );
  });

  it("shows chat responses as the model's text", () => {
    const body = JSON.stringify({
      choices: [
        { message: { role: "assistant", content: '{"findings": []}' }, finish_reason: "stop" },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 3 },
    });
    assert.equal(
      readableBody(body),
      'finish_reason=stop usage={"prompt_tokens":10,"completion_tokens":3}\n[assistant]\n{"findings": []}',
    );
  });

  it("pretty-prints other JSON and keeps text as is", () => {
    assert.equal(readableBody('{"a":1}'), '{\n  "a": 1\n}');
    assert.equal(readableBody("10.6.0"), "10.6.0");
    assert.equal(readableBody("plain <html>"), "plain <html>");
  });

  it("truncates long bodies and says how to see more", () => {
    assert.equal(truncate("abcdef", 0), "abcdef");
    assert.match(
      truncate("abcdef", 3),
      /^abc\n\[\.\.\. 3 more chars not logged; raise logging\.max_body_chars/,
    );
  });

  it("previews prompts on one line with the full length", () => {
    assert.equal(preview("Review the change\nto a.ts", 10), "Review the… (25 chars)");
    assert.equal(preview("short", 10), "short (5 chars)");
  });
});

describe("run log file", () => {
  let dir = "";
  before(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "mr-reviewer-runlog-"));
  });
  after(() => rm(dir, { recursive: true, force: true }));

  const trace = (o: Partial<HttpTrace> = {}): HttpTrace => ({
    service: "gitlab",
    method: "GET",
    url: "https://gitlab.test/api/v4/user?x=1",
    attempt: 1,
    requestHeaders: { Accept: "application/json", "PRIVATE-TOKEN": "glpat-supersecret" },
    status: 200,
    responseBody: '{"username":"test.user","note":"token glpat-supersecret echoed"}',
    ms: 12,
    ...o,
  });

  it("writes a private file with masked secrets", async () => {
    const logDir = path.join(dir, "logs");
    const sink = createRunLog({
      dir: logDir,
      command: "review",
      maxBodyChars: 1000,
      now: () => new Date("2026-12-03T10:11:12Z"),
    });
    const log = createLogger({ verbose: false, write: () => {}, sink });
    log.addSecret("glpat-supersecret");
    log.debug("debug lines go to the file even without --verbose");
    log.trace(trace());
    log.trace(
      trace({
        attempt: 2,
        status: undefined,
        responseBody: undefined,
        error: "network error ECONNRESET",
      }),
    );
    sink.close();

    assert.equal(path.basename(sink.path), "20261203-101112-review.log");
    assert.equal((await stat(sink.path)).mode & 0o777, 0o600);
    assert.equal((await stat(logDir)).mode & 0o777, 0o700);
    const text = await readFile(sink.path, "utf8");
    assert.ok(!text.includes("glpat-supersecret"), "no secret anywhere");
    assert.match(text, /DEBUG debug lines go to the file even without --verbose/);
    assert.match(
      text,
      /==== #1 \S+ gitlab GET https:\/\/gitlab\.test\/api\/v4\/user\?x=1 → 200 in 12 ms\n---- request headers: Accept: application\/json; PRIVATE-TOKEN: \*\*\*/,
    );
    assert.match(text, /"note": "token \*\*\* echoed"/);
    assert.match(text, /==== #2 .* → failed \(network error ECONNRESET\) in 12 ms \(attempt 2\)/);
  });

  it("buffers early lines until attached, or drops them when logging is off", async () => {
    const d = new DeferredSink();
    d.line("info", "before attach");
    const real = createRunLog({
      dir: path.join(dir, "deferred"),
      command: "check",
      maxBodyChars: 0,
    });
    d.attach(real);
    d.line("info", "after attach");
    real.close();
    const text = await readFile(real.path, "utf8");
    assert.ok(text.indexOf("before attach") < text.indexOf("after attach"));

    const off = new DeferredSink();
    off.line("info", "x");
    off.off();
    off.line("info", "y");
    assert.equal(off.path, "");
    assert.deepEqual(await readdir(path.join(dir, "deferred")), [path.basename(real.path)]);
  });
});
