import path from "node:path";
import { languageOf } from "../context/builder.ts";
import type { FailedFile, ReviewStats, SkippedFile } from "../review/engine.ts";
import type { GeneralFinding, LocatedFinding } from "../review/findings.ts";
import { type SonarResult, scopeLabel } from "../sonar.ts";
import { fence } from "../text.ts";

export interface ReportMeta {
  title: string;
  /** Rows for the header table, e.g. ["Repository", "/path"]. */
  rows: Array<[string, string]>;
  warnings: string[];
  model: string;
  contextTokens: number;
  contextSource: "server" | "config";
  promptVersion: string;
  toolVersion: string;
  generatedAt: Date;
}

export interface ReportInput {
  meta: ReportMeta;
  findings: readonly LocatedFinding[];
  general: readonly GeneralFinding[];
  /** Known SonarQube issues for the changed files, when Sonar was used. */
  sonar?: SonarResult | undefined;
  skipped: readonly SkippedFile[];
  failed: readonly FailedFile[];
  stats: ReviewStats;
  maxFindings: number;
}

/** Escape text so it can't break a Markdown table cell. */
function cell(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function location(f: LocatedFinding): string {
  return f.endLine > f.line ? `${f.file}:${f.line}-${f.endLine}` : `${f.file}:${f.line}`;
}

export function renderReport(r: ReportInput): string {
  const m = r.meta;
  const out: string[] = [`# ${m.title}`, ""];
  const rows: Array<[string, string]> = [
    ...m.rows,
    ["Model", `\`${m.model}\`, context ${m.contextTokens} tokens (${m.contextSource})`],
    ["Prompt version", `\`${m.promptVersion}\``],
    ["Tool", `mr-reviewer ${m.toolVersion}`],
    ["Generated", m.generatedAt.toISOString()],
  ];
  out.push("| | |", "|---|---|", ...rows.map(([k, v]) => `| ${cell(k)} | ${cell(v)} |`), "");
  for (const w of m.warnings) out.push(`> **Note:** ${w}`, "");

  const s = r.stats;
  if (r.general.length > 0) {
    out.push(`## Overall (${r.general.length})`, "");
    for (const g of r.general) {
      out.push(`- **${g.severity.toUpperCase()} · ${g.category}:** ${g.issue}`);
      if (g.suggestion) out.push(`  _Suggestion:_ ${g.suggestion}`);
    }
    out.push(
      "",
      "<sub>About the change as a whole, from the cross-file pass; not verified.</sub>",
      "",
    );
  }

  out.push(`## Findings (${r.findings.length})`, "");
  if (r.findings.length === 0) {
    out.push("No issues found.", "");
  }
  r.findings.forEach((f, i) => {
    out.push(`### ${i + 1}. ${f.severity.toUpperCase()} · ${f.category} · \`${location(f)}\``, "");
    out.push(`**Issue:** ${f.issue}`, "");
    if (f.suggestion) out.push(`**Suggestion:** ${f.suggestion}`, "");
    out.push(fence(f.snippet, languageOf(f.file).fence), "");
    const notes = [
      `confidence: ${f.confidence}`,
      VERIFICATION_NOTE[f.verification],
      f.pass === "cross-file" ? "cross-file" : "",
      f.onChangedLine ? "" : "in unchanged code near the change",
    ].filter(Boolean);
    out.push(`<sub>${notes.join(" · ")}</sub>`, "");
  });
  if (s.capped > 0) {
    out.push(
      `_${s.capped} lower-ranked finding(s) were left out by the cap of ${r.maxFindings} (--max-findings)._`,
      "",
    );
  }

  out.push(...sonarSection(r.sonar));

  if (r.failed.length > 0) {
    out.push("## Review failed for", "");
    for (const f of r.failed) out.push(`- \`${f.path}\`: ${f.reason}`);
    out.push("");
  }
  if (r.skipped.length > 0) {
    out.push("## Not reviewed", "");
    for (const f of r.skipped) out.push(`- \`${f.path}\`: ${f.reason}`);
    out.push("");
  }

  out.push(
    "## Stats",
    "",
    `- files reviewed: ${s.filesReviewed} (${s.withoutFullFile} without full-file context, ${s.split} split into parts)`,
    `- LLM requests: ${s.llmCalls}`,
    `- findings returned by the model: ${s.raw}; dropped as malformed or low-confidence: ${s.invalid}; dropped because the quoted code is not in the file: ${s.unmatchedQuote}; merged as near-duplicates: ${s.merged}; dropped as already reported by SonarQube: ${s.knownDuplicates}`,
    `- cross-file pass: ${crossFileLine(s)}`,
    `- verification: ${verifyLine(s)}`,
    `- related code: ${contextLine(s)}`,
    "",
  );
  return out.join("\n");
}

const VERIFICATION_NOTE: Record<LocatedFinding["verification"], string> = {
  confirmed: "verified",
  unverified: "not verified (verifier gave no clear answer)",
  skipped: "",
};

function crossFileLine(s: ReviewStats): string {
  const c = s.crossFile;
  if (!c.ran) return "not run";
  if (c.error) return `failed (${c.error})`;
  const cut = c.truncatedFiles
    ? `; changed lines of ${c.truncatedFiles} file(s) shortened to fit`
    : "";
  return `${c.findings} finding(s), ${c.general} about the change as a whole${cut}`;
}

function contextLine(s: ReviewStats): string {
  const c = s.context;
  if (c.packer === "none" && c.filesWithConventions === 0) return "none";
  const parts: string[] = [];
  if (c.packer !== "none") {
    parts.push(
      `signatures of ${c.neighboursIncluded} neighbour file(s) across ${c.filesWithNeighbours} reviewed file(s) (${c.packer} packer)`,
    );
    if (c.neighboursDropped > 0)
      parts.push(`${c.neighboursDropped} left out to fit the context window`);
  }
  if (c.filesWithConventions > 0)
    parts.push(`conventions file included for ${c.filesWithConventions} file(s)`);
  return parts.join("; ");
}

function verifyLine(s: ReviewStats): string {
  const v = s.verify;
  if (!v.ran) return "off (--no-verify or review.verify = false)";
  return `${v.checked} checked, ${v.rejected} rejected as not real, ${v.unverified} unclear (kept, marked)`;
}

function slug(s: string): string {
  return (
    s
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "x"
  );
}

export function localReportPath(
  outDir: string,
  repoDir: string,
  branch: string | undefined,
  headSha: string,
): string {
  const name = `local-${slug(path.basename(path.resolve(repoDir)))}-${slug(branch ?? "detached")}-${headSha.slice(0, 8)}.md`;
  return path.join(outDir, name);
}

/** `<outDir>/<group-project>-<iid>-<sha8><suffix>` */
export function mrReportPath(
  outDir: string,
  projectPath: string,
  iid: number,
  headSha: string,
  suffix = ".md",
): string {
  return path.join(outDir, `${slug(projectPath)}-${iid}-${headSha.slice(0, 8)}${suffix}`);
}

/** Known SonarQube issues and hotspots in the changed files (already flagged elsewhere). */
function sonarSection(s: SonarResult | undefined): string[] {
  if (!s?.scope || !s.projectKey) return [];
  const n = s.issues.length + s.hotspots.length;
  const out = [
    `## SonarQube (${n})`,
    "",
    `Open issues and security hotspots in the changed files, from \`${s.projectKey}\`, ${scopeLabel(s.scope)}. The model was told about them so it doesn't repeat them.`,
    "",
  ];
  if (n === 0) return [...out, "None.", ""];
  const at = (file: string, line: number | undefined) => `\`${file}${line ? `:${line}` : ""}\``;
  const issues = [...s.issues].sort(
    (a, b) => a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0),
  );
  for (const i of issues)
    out.push(`- ${at(i.file, i.line)} ${i.severity} ${i.type} \`${i.rule}\`: ${i.message}`);
  for (const h of s.hotspots) {
    out.push(
      `- ${at(h.file, h.line)} security hotspot (${h.probability}${h.category ? `, ${h.category}` : ""}): ${h.message}`,
    );
  }
  return [...out, ""];
}
