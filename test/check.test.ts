import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { defaultIo, type Io, main } from "../src/cli.ts";
import { fakeFetch, fixtureJson } from "./helpers.ts";

const CONFIG = `
[llm]
base_url = "https://llm.test/v1"
model = "acme-coder-32b"
min_interval_ms = 0   # tests: no spacing (the limiter has its own tests)

[gitlab]
url = "https://gitlab.test"

[jira]
url = "https://jira.test"
acceptance_criteria_field = "customfield_10042"

[sonar]
url = "https://sonar.test"
enabled = true
`;

const ENV = {
  LLM_API_KEY: "sk-llm-secret",
  GITLAB_TOKEN: "glpat-secret",
  JIRA_TOKEN: "jira-secret",
  SONAR_TOKEN: "sonar-secret",
};

function routes(overrides: Record<string, unknown> = {}) {
  return {
    "GET https://llm.test/v1/models": { json: fixtureJson("llm/models-vllm.json") },
    "POST https://llm.test/v1/chat/completions": { json: fixtureJson("llm/chat-ping.json") },
    "GET https://gitlab.test/api/v4/user": { json: fixtureJson("gitlab/user.json") },
    "GET https://gitlab.test/api/v4/version": { json: fixtureJson("gitlab/version.json") },
    "GET https://gitlab.test/api/v4/personal_access_tokens/self": {
      json: fixtureJson("gitlab/pat-self.json"),
    },
    "GET https://jira.test/rest/api/2/myself": { json: fixtureJson("jira/myself.json") },
    "GET https://jira.test/rest/api/2/serverInfo": { json: fixtureJson("jira/serverInfo.json") },
    "GET https://jira.test/rest/api/2/field": { json: fixtureJson("jira/fields.json") },
    "GET https://sonar.test/api/authentication/validate": {
      json: fixtureJson("sonar/validate.json"),
    },
    "GET https://sonar.test/api/server/version": { text: "10.6.0.92116" },
    "GET https://sonar.test/api/navigation/global": {
      json: fixtureJson("sonar/navigation-global.json"),
    },
    ...overrides,
  } as Parameters<typeof fakeFetch>[0];
}

describe("mr-reviewer check", () => {
  let dir = "";
  let cfgPath = "";
  before(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "mr-reviewer-test-"));
    cfgPath = path.join(dir, "config.toml");
    await writeFile(cfgPath, CONFIG);
  });
  after(() => rm(dir, { recursive: true, force: true }));

  function run(argv: string[], env: Record<string, string>, f: ReturnType<typeof fakeFetch>) {
    const out: string[] = [];
    const err: string[] = [];
    const io: Io = {
      ...defaultIo(),
      argv,
      env,
      cwd: dir, // run logs go to the temp dir, not the project
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
      platform: "linux", // no keychain lookups in tests
      nodeVersion: "v24.99.0",
      fetch: f,
      network: {
        env,
        runtime: {
          getCACertificates: () => [],
          setDefaultCACertificates: () => {},
          setGlobalProxyFromEnv: () => {},
        },
        readFile: async () => "",
      },
      reexec: async () => {
        throw new Error("should not re-exec");
      },
      ssh: async () => ({ code: 0, output: "Welcome to GitLab, @test.user!" }),
    };
    return main(io).then((code) => ({ code, out: out.join(""), err: err.join("") }));
  }

  it("logs every GitLab, Jira, Sonar and LLM call to the run log, secrets masked", async () => {
    const logDir = path.join(dir, "check-logs");
    const r = await run(
      ["check", "--config", cfgPath, "--log-dir", logDir],
      ENV,
      fakeFetch(routes()),
    );
    assert.equal(r.code, 0, r.err + r.out);
    const [runDir] = await readdir(logDir);
    const folder = path.join(logDir, runDir ?? "");
    assert.match(runDir ?? "", /^\d{8}-\d{6}-check$/);
    assert.deepEqual((await readdir(folder)).sort(), [
      "gitlab.log",
      "jira.log",
      "llm.log",
      "run.log",
      "sonar.log",
    ]);
    const read = (f: string) => readFile(path.join(folder, f), "utf8");
    const expected: Record<string, string[]> = {
      "llm.log": [
        "llm GET https://llm.test/v1/models → 200",
        "llm POST https://llm.test/v1/chat/completions → 200",
      ],
      "gitlab.log": [
        "gitlab GET https://gitlab.test/api/v4/user → 200",
        "gitlab GET https://gitlab.test/api/v4/personal_access_tokens/self → 200",
      ],
      "jira.log": ["jira GET https://jira.test/rest/api/2/myself → 200"],
      "sonar.log": ["sonar GET https://sonar.test/api/server/version → 200"],
    };
    const index = await read("run.log");
    for (const [file, calls] of Object.entries(expected)) {
      const text = await read(file);
      for (const call of calls) {
        assert.ok(text.includes(call), `${file} is missing: ${call}`);
        assert.ok(index.includes(call) && index.includes(`[${file}]`), `run.log indexes ${call}`);
      }
      for (const other of Object.keys(expected).filter((f) => f !== file)) {
        assert.ok(
          !text.includes(`${other.replace(".log", "")} GET`),
          `${file} has only its own calls`,
        );
      }
    }
    assert.match(await read("gitlab.log"), /PRIVATE-TOKEN: \*\*\*/);
    assert.match(await read("gitlab.log"), /"username": "test\.user"/, "response bodies are there");
    for (const file of [...Object.keys(expected), "run.log"]) {
      const text = await read(file);
      for (const secret of Object.values(ENV))
        assert.ok(!text.includes(secret), `${file} leaked ${secret}`);
      assert.ok(
        !text.includes(Buffer.from("sonar-secret:").toString("base64")),
        "basic auth masked too",
      );
    }
  });

  it("reports every service and exits 0 when all pass", async () => {
    const f = fakeFetch(routes());
    const r = await run(["check", "--config", cfgPath, "-v"], ENV, f);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /✓ llm {4}https:\/\/llm\.test\/v1/);
    assert.match(r.out, /context: server reports 65536 tokens/);
    assert.match(r.out, /pacing: 2 in parallel, starts ≥ 0 ms apart, up to 5 retries on 429\/5xx/);
    assert.match(r.out, /chat completion \+ JSON parse ok/);
    assert.match(r.out, /✓ gitlab https:\/\/gitlab\.test/);
    assert.match(r.out, /GitLab 17\.5\.4-ee \(EE\)/);
    assert.match(r.out, /token scopes: api/);
    assert.match(r.out, /SSH ok \(git@gitlab\.test as test\.user\)/);
    assert.match(r.out, /✓ jira {3}https:\/\/jira\.test/);
    assert.match(r.out, /✓ sonar {2}https:\/\/sonar\.test/);
    assert.match(r.out, /acceptance criteria field: customfield_10042 \("Acceptance Criteria"\)/);
    assert.match(r.out, /edition: developer \(MR\/branch analysis available\)/);
    for (const secret of Object.values(ENV)) {
      assert.ok(!(r.out + r.err).includes(secret), `output leaked ${secret}`);
    }
    // verbose logging shows URLs only
    assert.match(r.err, /gitlab GET https:\/\/gitlab\.test\/api\/v4\/user → 200/);
  });

  it("fails when the configured model is missing and warns on read_api tokens", async () => {
    const f = fakeFetch(
      routes({
        "GET https://llm.test/v1/models": { json: { data: [{ id: "other-model" }] } },
        "GET https://gitlab.test/api/v4/personal_access_tokens/self": {
          json: { scopes: ["read_api"] },
        },
      }),
    );
    const r = await run(["check", "--config", cfgPath], ENV, f);
    assert.equal(r.code, 1);
    assert.match(r.out, /✗ llm/);
    assert.match(r.out, /model "acme-coder-32b" not offered.*other-model/);
    assert.match(r.out, /! gitlab/);
    assert.match(r.out, /--draft \(draft notes\) will be refused/);
  });

  it("fails the LLM check without an API key and calls nothing on the LLM", async () => {
    const f = fakeFetch(routes());
    const { LLM_API_KEY: _drop, ...rest } = ENV;
    const r = await run(["check", "--config", cfgPath], rest, f);
    assert.equal(r.code, 1);
    assert.match(r.out, /✗ llm {4}https:\/\/llm\.test\/v1\n {9}LLM_API_KEY not set/);
    assert.ok(!f.calls.some((c) => c.url.hostname === "llm.test"));
    assert.match(r.out, /✓ gitlab/, "other services are still checked");
  });

  it("fails gitlab without a token and skips disabled sections", async () => {
    await writeFile(path.join(dir, "min.toml"), CONFIG.split("[jira]")[0] ?? "");
    const f = fakeFetch(routes());
    const r = await run(["check", "--config", path.join(dir, "min.toml")], { LLM_API_KEY: "k" }, f);
    assert.equal(r.code, 1);
    assert.match(r.out, /✗ gitlab .*\n.*GITLAB_TOKEN not set/);
    assert.match(r.out, /- jira {3}no \[jira\] section/);
    assert.match(r.out, /- sonar {2}no \[sonar\] section/);
  });

  it("exits 3 with a clear message for a missing config", async () => {
    const r = await run(["check", "--config", path.join(dir, "nope.toml")], {}, fakeFetch({}));
    assert.equal(r.code, 3);
    assert.match(r.err, /config file not found/);
  });

  it("handles usage errors and unknown commands", async () => {
    assert.equal((await run([], {}, fakeFetch({}))).code, 2);
    assert.equal((await run(["--help"], {}, fakeFetch({}))).code, 0);
    assert.equal((await run(["--bogus"], {}, fakeFetch({}))).code, 2);
    const r = await run(["frobnicate"], {}, fakeFetch({}));
    assert.equal(r.code, 2);
    assert.match(r.err, /unknown command .frobnicate./);
    assert.equal((await run(["review"], {}, fakeFetch({}))).code, 2);
  });
});
