import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

// Static guard rails for CLAUDE.md hard rules 2 and 3, checked against the source itself.

const SRC = path.join(import.meta.dirname, "..", "src");

async function sources(): Promise<Array<{ file: string; text: string }>> {
  const names = (await readdir(SRC, { recursive: true })).filter((n) => n.endsWith(".ts"));
  return Promise.all(
    names.map(async (n) => ({ file: n, text: await readFile(path.join(SRC, n), "utf8") })),
  );
}

describe("safety rails in the source", () => {
  it("never references GitLab's publish endpoints", async () => {
    for (const { file, text } of await sources()) {
      const code = text.replace(/\/\/.*$|\/\*[\s\S]*?\*\//gm, ""); // comments may explain the rule
      assert.ok(
        !/bulk_publish|draft_notes\/[^"'`\n]*\/publish/.test(code),
        `${file} mentions a publish endpoint`,
      );
    }
  });

  it("writes only to draft notes and the LLM", async () => {
    const writes: string[] = [];
    for (const { file, text } of await sources()) {
      for (const m of text.matchAll(/\.postJson\(\s*([^,]+),/g))
        writes.push(`${file}: ${m[1]?.trim()}`);
      for (const m of text.matchAll(/request\(\s*"(POST|PUT|PATCH|DELETE)"/g))
        writes.push(`${file}: ${m[1]}`);
    }
    const t = (name: string) => `$${"{"}${name}}`; // a literal ${name}, as written in the source
    assert.deepEqual(writes.sort(), [
      `gitlab.ts: \`projects/${t("projectId")}/merge_requests/${t("iid")}/draft_notes\``,
      "http.ts: POST", // postJson's own implementation, used by the two above
      'llm.ts: "chat/completions"',
    ]);
  });

  it("never runs a shell string", async () => {
    for (const { file, text } of await sources()) {
      const shellish =
        /\bexecSync\b|\bspawnSync\b|shell:\s*true|import\s*\{[^}]*\bexec\b[^}]*\}\s*from\s*"node:child_process"/;
      assert.ok(!shellish.test(text), `${file} uses a shell`);
    }
  });
});
