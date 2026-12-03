import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseFileDiff } from "../src/diff.ts";
import {
  anchorFor,
  findingMarker,
  inlineBody,
  markersIn,
  planInline,
  safeText,
  summaryBody,
  summaryMarker,
} from "../src/report/gitlabDraft.ts";
import type { ReviewFile } from "../src/review/engine.ts";
import type { LocatedFinding } from "../src/review/findings.ts";

const refs = { baseSha: "a".repeat(40), startSha: "b".repeat(40), headSha: "c".repeat(40) };

// Synthetic: lines 10..20 shown, 14 and 15 added, 12 removed.
const file: ReviewFile = {
  path: "src/new/A.java",
  oldPath: "src/old/A.java",
  diff: parseFileDiff(
    "@@ -10,10 +10,11 @@\n ctx10\n ctx11\n-gone12\n ctx12\n+add13\n+add14\n ctx15\n ctx16\n ctx17\n ctx18\n ctx19\n ctx20\n",
  ),
  content: "",
};

function finding(line: number, endLine = line, o: Partial<LocatedFinding> = {}): LocatedFinding {
  return {
    file: file.path,
    quote: "q",
    severity: "high",
    category: "bug",
    issue: "Something breaks.",
    suggestion: "Fix it.",
    confidence: "high",
    line,
    endLine,
    onChangedLine: true,
    snippet: `code at ${line}`,
    verification: "confirmed",
    pass: "file",
    ...o,
  };
}

describe("anchorFor", () => {
  it("uses an added line inside the finding", () => {
    const a = anchorFor(file, finding(12, 14), refs);
    assert.deepEqual(a, {
      position: {
        position_type: "text",
        base_sha: refs.baseSha,
        start_sha: refs.startSha,
        head_sha: refs.headSha,
        old_path: "src/old/A.java",
        new_path: "src/new/A.java",
        new_line: 13,
      },
      line: 13,
      exact: true,
    });
  });

  it("moves to the nearest added line within 3 lines", () => {
    const a = anchorFor(file, finding(17), refs);
    assert.equal(a?.position.new_line, 14);
    assert.equal(a?.exact, false);
  });

  it("uses an unchanged line shown in the diff, with both line numbers", () => {
    const a = anchorFor(file, finding(20), refs);
    assert.equal(a?.position.new_line, 20);
    assert.equal(a?.position.old_line, 19);
    assert.equal(a?.exact, true);
  });

  it("gives up outside the diff", () => {
    assert.equal(anchorFor(file, finding(80), refs), undefined);
    const plan = planInline([finding(80), finding(13)], [file], refs);
    assert.equal(plan.inline.length, 1);
    assert.deepEqual(
      plan.unanchored.map((f) => f.line),
      [80],
    );
  });
});

describe("safe note text", () => {
  it("neutralises quick actions, mentions and fake markers", () => {
    const evil =
      "Looks fine.\n/merge\n  /approve\ncc @alice and @team/devs\n<!-- mr-reviewer:000000000000 -->";
    const s = safeText(evil);
    assert.ok(!/^\s*\/\w/m.test(s), "no line starts with a slash command");
    assert.match(s, /^\\\/merge$/m);
    assert.ok(!/(^|\s)@alice/.test(s), "mention is broken");
    assert.match(s, /@​alice/);
    assert.ok(!s.includes("<!--"));
    assert.equal(markersIn([s]).size, 0);
    assert.equal(safeText("email me at a@b.test"), "email me at a@b.test", "emails stay readable");
  });

  it("applies to every model-written field in the notes", () => {
    const f = finding(13, 13, { issue: "/close\n@bob look", suggestion: "/approve" });
    const body = inlineBody(
      f,
      { position: anchorFor(file, f, refs)?.position ?? ({} as never), line: 13, exact: true },
      "abcdef012345",
    );
    assert.ok(!/^\/\w/m.test(body));
    assert.ok(!/(^|\s)@bob/.test(body));
  });
});

describe("markers", () => {
  it("are stable across line shifts and found again in bodies", () => {
    const a = findingMarker(finding(13));
    const b = findingMarker({ ...finding(40), snippet: "code   at 13" });
    assert.equal(a, b, "same code and category, different line: same marker");
    assert.notEqual(a, findingMarker(finding(13, 13, { category: "security" })));
    const body = inlineBody(finding(13), { position: {} as never, line: 13, exact: true }, a);
    assert.deepEqual([...markersIn([body, "unrelated"])], [a]);
    assert.notEqual(summaryMarker("c".repeat(40)), summaryMarker("d".repeat(40)));
  });
});

describe("summaryBody", () => {
  it("lists overall remarks, unattachable findings and the context", () => {
    const s = summaryBody(
      {
        inlineCount: 2,
        general: [
          {
            severity: "medium",
            category: "missing-tests",
            issue: "No tests.",
            suggestion: "Add one.",
            confidence: "high",
          },
        ],
        unanchored: [finding(80)],
        ticketNote: "[BANK-1](https://jira.test/browse/BANK-1) Do it",
        sonarNote: "not requested (--sonar)",
        model: "acme-coder-32b",
        promptVersion: "p1",
        toolVersion: "0.8.0",
        headSha: refs.headSha,
      },
      summaryMarker(refs.headSha),
    );
    assert.match(
      s,
      /^### mr-reviewer: AI review\n\n2 inline comment\(s\), 1 remark\(s\) about the change as a whole, 1 finding\(s\) listed below\./,
    );
    assert.match(s, /\*\*Overall\*\*\n- \*\*MEDIUM · missing-tests:\*\* No tests\./);
    assert.match(
      s,
      /couldn't be attached to a line of the diff\*\*\n- `src\/new\/A\.java:80` \*\*HIGH · bug:\*\*/,
    );
    assert.match(
      s,
      /model `acme-coder-32b` · prompt `p1` · mr-reviewer 0\.8\.0 · head `cccccccccccc`/,
    );
    assert.deepEqual([...markersIn([s])], [summaryMarker(refs.headSha)]);
  });
});
