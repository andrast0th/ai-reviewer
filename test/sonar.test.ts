import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { knownByFile } from "../src/commands/common.ts";
import { silentLogger } from "../src/log.ts";
import { dropKnownDuplicates, type LocatedFinding } from "../src/review/findings.ts";
import {
  fetchKnownIssues,
  parseHotspots,
  parseIssues,
  projectKeyFromProperties,
  projectKeyFromTemplate,
  SonarClient,
} from "../src/sonar.ts";
import { fakeFetch, fixtureJson, type RecordedCall } from "./helpers.ts";

const API = "https://sonar.test/api";
const KEY = "acme_bank";
const LEDGER = "src/main/java/com/acme/bank/Ledger.java";
const cfg = { url: "https://sonar.test", enabled: true, projectKeyTemplate: "" };
const log = silentLogger();

function client(routes: Parameters<typeof fakeFetch>[0]) {
  const f = fakeFetch(routes);
  return { f, c: new SonarClient({ cfg, token: "squ_test", log, fetch: f }) };
}

describe("Sonar payloads", () => {
  it("parses classic and impacts-style issues and drops other projects", () => {
    const issues = parseIssues(fixtureJson("sonar/issues-search.json"), KEY);
    assert.deepEqual(
      issues.map((i) => [i.file, i.line, i.rule, i.severity, i.type]),
      [
        [LEDGER, 15, "java:S2259", "MAJOR", "BUG"],
        [LEDGER, 3, "java:S1135", "MEDIUM", "RELIABILITY"],
      ],
    );
  });

  it("parses hotspots", () => {
    const hs = parseHotspots(fixtureJson("sonar/hotspots-search.json"), KEY);
    assert.equal(hs.length, 2);
    assert.deepEqual(
      [hs[0]?.file, hs[0]?.line, hs[0]?.probability, hs[0]?.category],
      [LEDGER, 9, "MEDIUM", "weak-cryptography"],
    );
  });

  it("finds the project key in sonar-project.properties or the template", () => {
    assert.equal(
      projectKeyFromProperties("# c\nsonar.projectName=Bank\nsonar.projectKey = acme_bank\n"),
      "acme_bank",
    );
    assert.equal(projectKeyFromProperties("sonar.projectName=x"), undefined);
    assert.equal(
      projectKeyFromTemplate("{path_underscore}", "acme/payments/bank"),
      "acme_payments_bank",
    );
    assert.equal(
      projectKeyFromTemplate("corp:{namespace}:{project}", "acme/payments/bank"),
      "corp:acme/payments:bank",
    );
    assert.equal(projectKeyFromTemplate("", "acme/bank"), undefined);
  });
});

describe("SonarClient", () => {
  it("asks only for unresolved issues on the changed files, in the right scope", async () => {
    const { f, c } = client({
      [`GET ${API}/issues/search`]: { json: fixtureJson("sonar/issues-search.json") },
    });
    await c.issues(KEY, { kind: "pull-request", id: "7" }, [LEDGER, "web/a.ts"]);
    const q = f.calls[0]?.url.searchParams;
    assert.equal(q?.get("componentKeys"), `${KEY}:${LEDGER},${KEY}:web/a.ts`);
    assert.equal(q?.get("resolved"), "false");
    assert.equal(q?.get("pullRequest"), "7");
    assert.equal(q?.get("branch"), null);
    assert.match(f.calls[0]?.headers.authorization ?? "", /^Basic /);
    assert.ok(
      f.calls.every((x) => x.method === "GET"),
      "read-only",
    );
  });

  it("batches many files and follows paging", async () => {
    const pages = [
      { json: { paging: { total: 501 }, issues: [] } },
      { json: { paging: { total: 501 }, issues: [] } },
      { json: { paging: { total: 0 }, issues: [] } },
    ];
    const { f, c } = client({ [`GET ${API}/issues/search`]: pages });
    const files = Array.from({ length: 45 }, (_, i) => `src/F${i}.java`);
    await c.issues(KEY, { kind: "main" }, files);
    assert.equal(f.calls.length, 3, "2 pages for the first 40 files, 1 for the last 5");
    assert.equal(f.calls[1]?.url.searchParams.get("p"), "2");
    assert.equal(f.calls[2]?.url.searchParams.get("componentKeys")?.split(",").length, 5);
  });
});

describe("fetchKnownIssues", () => {
  const scopes = [
    { kind: "pull-request" as const, id: "7" },
    { kind: "branch" as const, name: "feature/x" },
    { kind: "main" as const },
  ];

  it("falls back from the MR analysis to the branch when the server doesn't know the MR", async () => {
    const { f, c } = client({
      [`GET ${API}/issues/search`]: (call: RecordedCall) =>
        call.url.searchParams.has("pullRequest")
          ? { status: 404, json: { errors: [{ msg: "Pull request '7' not found" }] } }
          : { json: fixtureJson("sonar/issues-search.json") },
      [`GET ${API}/hotspots/search`]: { json: fixtureJson("sonar/hotspots-search.json") },
    });
    const r = await fetchKnownIssues(c, KEY, scopes, [LEDGER], log);
    assert.deepEqual(r.scope, { kind: "branch", name: "feature/x" });
    assert.equal(r.issues.length, 2);
    assert.equal(r.hotspots.length, 1, "hotspots outside the change are filtered out");
    assert.equal(r.warning, undefined);
    assert.match(r.note, /`acme_bank`, branch `feature\/x`: 2 open issue\(s\), 1 hotspot\(s\)/);
    assert.equal(f.calls.filter((x) => x.url.pathname.endsWith("issues/search")).length, 2);
  });

  it("warns when no scope has an analysis", async () => {
    const { c } = client({ [`GET ${API}/issues/search`]: { status: 400, json: {} } });
    const r = await fetchKnownIssues(c, KEY, scopes, [LEDGER], log);
    assert.equal(r.scope, undefined);
    assert.match(
      r.warning ?? "",
      /no analysis of `acme_bank`.*merge request analysis \(7\), branch `feature\/x`, main branch/,
    );
  });

  it("fails soft on auth errors and ignores missing hotspot permission", async () => {
    const auth = await fetchKnownIssues(
      client({ [`GET ${API}/issues/search`]: { status: 401 } }).c,
      KEY,
      scopes,
      [LEDGER],
      log,
    );
    assert.match(auth.warning ?? "", /SonarQube lookup failed: .*HTTP 401/);

    const noHotspots = await fetchKnownIssues(
      client({
        [`GET ${API}/issues/search`]: { json: fixtureJson("sonar/issues-search.json") },
        [`GET ${API}/hotspots/search`]: { status: 403 },
      }).c,
      KEY,
      scopes,
      [LEDGER],
      log,
    );
    assert.equal(noHotspots.issues.length, 2);
    assert.equal(noHotspots.hotspots.length, 0);
    assert.equal(noHotspots.warning, undefined);
  });
});

describe("known issues vs model findings", () => {
  const finding = (o: Partial<LocatedFinding>): LocatedFinding => ({
    file: LEDGER,
    quote: "q",
    severity: "high",
    category: "bug",
    issue: "Off by one: index size() is always out of bounds for the list.",
    suggestion: "",
    confidence: "high",
    line: 15,
    endLine: 15,
    onChangedLine: true,
    snippet: "",
    verification: "skipped",
    pass: "file",
    ...o,
  });

  it("drops a finding SonarQube already reports at the same place", () => {
    const sonar = {
      issues: parseIssues(fixtureJson("sonar/issues-search.json"), KEY),
      hotspots: parseHotspots(fixtureJson("sonar/hotspots-search.json"), KEY),
      scope: { kind: "main" as const },
      projectKey: KEY,
      note: "",
    };
    const known = knownByFile(sonar);
    assert.match(known.get(LEDGER)?.[0]?.text ?? "", /TODO comment/, "sorted by line");
    const r = dropKnownDuplicates(
      [
        finding({}),
        finding({ line: 40, endLine: 40 }), // same text, far away: kept
        finding({
          line: 16,
          endLine: 16,
          issue: "Account balance is never persisted after the transfer.",
        }), // different problem: kept
      ],
      known,
    );
    assert.equal(r.dropped, 1);
    assert.deepEqual(
      r.findings.map((f) => f.line),
      [40, 16],
    );
  });
});
