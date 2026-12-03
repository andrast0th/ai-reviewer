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

  it("writes one private folder per run, one file per service, secrets masked", async () => {
    const logDir = path.join(dir, "logs");
    const now = () => new Date("2026-12-03T10:11:12Z");
    const sink = createRunLog({ dir: logDir, command: "review", maxBodyChars: 1000, now });
    const log = createLogger({ verbose: false, write: () => {}, sink });
    log.addSecret("glpat-supersecret");
    log.addSecret("jira-supersecret");
    log.debug("debug lines go to the file even without --verbose");
    log.trace(trace());
    log.trace(
      trace({
        service: "jira",
        url: "https://jira.test/rest/api/2/issue/BANK-1",
        requestHeaders: { Authorization: "Bearer jira-supersecret" },
        responseBody: '{"key":"BANK-1"}',
      }),
    );
    log.trace(
      trace({
        attempt: 2,
        status: undefined,
        responseBody: undefined,
        error: "network error ECONNRESET",
      }),
    );
    sink.close();

    assert.equal(path.basename(sink.path), "20261203-101112-review");
    assert.equal((await stat(sink.path)).mode & 0o777, 0o700);
    assert.equal((await stat(logDir)).mode & 0o777, 0o700);
    assert.deepEqual((await readdir(sink.path)).sort(), ["gitlab.log", "jira.log", "run.log"]);
    for (const f of ["gitlab.log", "jira.log", "run.log"]) {
      const p = path.join(sink.path, f);
      assert.equal((await stat(p)).mode & 0o777, 0o600, f);
      const text = await readFile(p, "utf8");
      assert.ok(!/supersecret/.test(text), `no secret in ${f}`);
    }

    const run = await readFile(path.join(sink.path, "run.log"), "utf8");
    assert.match(run, /INFO {2}run log folder: /);
    assert.match(run, /DEBUG debug lines go to the file even without --verbose/);
    assert.match(
      run,
      /HTTP {2}#1 gitlab GET https:\/\/gitlab\.test\/api\/v4\/user\?x=1 → 200 in 12 ms \[gitlab\.log\]/,
    );
    assert.match(run, /HTTP {2}#2 jira GET .* \[jira\.log\]/);
    assert.ok(!run.includes("---- response body"), "bodies are only in the service files");

    const gitlab = await readFile(path.join(sink.path, "gitlab.log"), "utf8");
    assert.match(
      gitlab,
      /==== \S+ #1 gitlab GET https:\/\/gitlab\.test\/api\/v4\/user\?x=1 → 200 in 12 ms\n---- request headers: Accept: application\/json; PRIVATE-TOKEN: \*\*\*/,
    );
    assert.match(gitlab, /"note": "token \*\*\* echoed"/);
    assert.match(
      gitlab,
      /==== \S+ #3 .* → failed \(network error ECONNRESET\) in 12 ms \(attempt 2\)/,
    );
    assert.ok(!gitlab.includes("jira.test"), "each service in its own file");
    const jira = await readFile(path.join(sink.path, "jira.log"), "utf8");
    assert.match(jira, /#2 jira GET .*\n---- request headers: Authorization: \*\*\*/);

    // A second run in the same second gets its own folder.
    const again = createRunLog({ dir: logDir, command: "review", maxBodyChars: 0, now });
    again.close();
    assert.equal(path.basename(again.path), "20261203-101112-review-2");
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
    const text = await readFile(path.join(real.path, "run.log"), "utf8");
    assert.ok(text.indexOf("before attach") < text.indexOf("after attach"));

    const off = new DeferredSink();
    off.line("info", "x");
    off.off();
    off.line("info", "y");
    assert.equal(off.path, "");
    assert.deepEqual(await readdir(path.join(dir, "deferred")), [path.basename(real.path)]);
  });
});
