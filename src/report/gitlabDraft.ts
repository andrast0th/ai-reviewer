import { createHash } from "node:crypto";
import { languageOf } from "../context/builder.ts";
import type { DiffRefs, DraftPosition } from "../gitlab.ts";
import type { ReviewFile } from "../review/engine.ts";
import type { GeneralFinding, LocatedFinding } from "../review/findings.ts";
import { fence } from "../text.ts";

// ------------------------------------------------------------ markers (re-run dedupe)

const MARKER_RE = /<!-- mr-reviewer:([0-9a-f]{12}) -->/g;

export function markerId(...parts: string[]): string {
  return createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 12);
}

export function markerComment(id: string): string {
  return `<!-- mr-reviewer:${id} -->`;
}

/** Marker ids found in existing note bodies (drafts and discussions). */
export function markersIn(bodies: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const b of bodies) for (const m of b.matchAll(MARKER_RE)) out.add(m[1] as string);
  return out;
}

/** Stable across re-runs: the place's code and the kind of problem, not line numbers or wording. */
export function findingMarker(f: LocatedFinding): string {
  return markerId("finding", f.file, f.category, f.snippet.replace(/\s+/g, " ").trim());
}

export function summaryMarker(headSha: string): string {
  return markerId("summary", headSha);
}

// ------------------------------------------------------------ safe text

/**
 * Model-, Jira- and Sonar-written text goes into notes that are posted as the user once they
 * submit the review. Neutralise what GitLab would act on: quick actions (a line starting with
 * "/", e.g. /merge, /approve), @mentions (notifications), and HTML comments (fake markers).
 */
export function safeText(s: string): string {
  return s
    .replace(/<!--|-->/g, "")
    .replace(/^(\s*)\//gm, "$1\\/")
    .replace(/(^|[^\w`])@(?=[\w.-])/g, "$1@​");
}

// ------------------------------------------------------------ positions

export interface Anchor {
  position: DraftPosition;
  /** New-side line the note is attached to. */
  line: number;
  /** False when attached to a nearby changed line instead of the finding's own line. */
  exact: boolean;
}

const NEAR = 3;

/**
 * Where to attach an inline note: a changed line inside the finding's range, else the nearest
 * changed line within 3 lines, else an unchanged line inside the range that's shown in the diff.
 * Undefined if none of those exist; the finding then goes into the summary note.
 */
export function anchorFor(file: ReviewFile, f: LocatedFinding, refs: DiffRefs): Anchor | undefined {
  const base = {
    position_type: "text" as const,
    base_sha: refs.baseSha,
    start_sha: refs.startSha,
    head_sha: refs.headSha,
    old_path: file.oldPath ?? file.path,
    new_path: file.path,
  };
  const lines = file.diff.hunks.flatMap((h) => h.lines);
  const added = lines.filter((l) => l.kind === "add" && l.newLine !== undefined);
  const inRange = added.find((l) => (l.newLine ?? 0) >= f.line && (l.newLine ?? 0) <= f.endLine);
  if (inRange?.newLine)
    return { position: { ...base, new_line: inRange.newLine }, line: inRange.newLine, exact: true };

  const near = added
    .map((l) => ({
      l,
      d: Math.min(Math.abs((l.newLine ?? 0) - f.line), Math.abs((l.newLine ?? 0) - f.endLine)),
    }))
    .filter((x) => x.d <= NEAR)
    .sort((a, b) => a.d - b.d)[0];
  if (near?.l.newLine)
    return { position: { ...base, new_line: near.l.newLine }, line: near.l.newLine, exact: false };

  const ctx = lines.find(
    (l) =>
      l.kind === "ctx" &&
      l.newLine !== undefined &&
      l.oldLine !== undefined &&
      l.newLine >= f.line &&
      l.newLine <= f.endLine,
  );
  if (ctx?.newLine && ctx.oldLine) {
    return {
      position: { ...base, new_line: ctx.newLine, old_line: ctx.oldLine },
      line: ctx.newLine,
      exact: true,
    };
  }
  return undefined;
}

// ------------------------------------------------------------ bodies

const VERIFIED: Record<LocatedFinding["verification"], string> = {
  confirmed: "verified",
  unverified: "not verified",
  skipped: "",
};

export function inlineBody(f: LocatedFinding, anchor: Anchor, marker: string): string {
  const notes = [
    `confidence: ${f.confidence}`,
    VERIFIED[f.verification],
    anchor.exact ? "" : `about line ${f.line}`,
  ].filter(Boolean);
  const parts = [
    `**${f.severity.toUpperCase()} · ${f.category}** · _mr-reviewer (AI), please double-check_`,
    "",
    safeText(f.issue),
  ];
  if (f.suggestion) parts.push("", `**Suggestion:** ${safeText(f.suggestion)}`);
  parts.push("", `<sub>${notes.join(" · ")}</sub>`, "", markerComment(marker));
  return parts.join("\n");
}

export interface SummaryInput {
  inlineCount: number;
  general: readonly GeneralFinding[];
  /** Findings that couldn't be attached to a diff line. */
  unanchored: readonly LocatedFinding[];
  ticketNote: string;
  sonarNote: string;
  model: string;
  promptVersion: string;
  toolVersion: string;
  headSha: string;
}

export function summaryBody(s: SummaryInput, marker: string): string {
  const out = [
    "### mr-reviewer: AI review",
    "",
    `${s.inlineCount} inline comment(s), ${s.general.length} remark(s) about the change as a whole${s.unanchored.length ? `, ${s.unanchored.length} finding(s) listed below` : ""}. Generated by the internal LLM; please double-check before acting on it.`,
  ];
  if (s.general.length > 0) {
    out.push("", "**Overall**");
    for (const g of s.general) {
      out.push(`- **${g.severity.toUpperCase()} · ${g.category}:** ${safeText(g.issue)}`);
      if (g.suggestion) out.push(`  _Suggestion:_ ${safeText(g.suggestion)}`);
    }
  }
  if (s.unanchored.length > 0) {
    out.push("", "**Findings that couldn't be attached to a line of the diff**");
    for (const f of s.unanchored) {
      out.push(
        `- \`${f.file}:${f.line}\` **${f.severity.toUpperCase()} · ${f.category}:** ${safeText(f.issue)}`,
      );
      if (f.suggestion) out.push(`  _Suggestion:_ ${safeText(f.suggestion)}`);
      out.push(fence(f.snippet, languageOf(f.file).fence).replace(/^/gm, "  "));
    }
  }
  out.push(
    "",
    `<sub>Ticket: ${safeText(s.ticketNote)} · SonarQube: ${safeText(s.sonarNote)} · model \`${s.model}\` · prompt \`${s.promptVersion}\` · mr-reviewer ${s.toolVersion} · head \`${s.headSha.slice(0, 12)}\`</sub>`,
    "",
    markerComment(marker),
  );
  return out.join("\n");
}

// ------------------------------------------------------------ plan

export interface InlinePlan {
  finding: LocatedFinding;
  marker: string;
  body: string;
  position: DraftPosition;
  where: string;
}

export interface DraftPlan {
  inline: InlinePlan[];
  /** Findings with no diff line to attach to (go into the summary). */
  unanchored: LocatedFinding[];
}

export function planInline(
  findings: readonly LocatedFinding[],
  files: readonly ReviewFile[],
  refs: DiffRefs,
): DraftPlan {
  const byPath = new Map(files.map((f) => [f.path, f]));
  const inline: InlinePlan[] = [];
  const unanchored: LocatedFinding[] = [];
  for (const f of findings) {
    const file = byPath.get(f.file);
    const anchor = file && anchorFor(file, f, refs);
    if (!anchor) {
      unanchored.push(f);
      continue;
    }
    const marker = findingMarker(f);
    inline.push({
      finding: f,
      marker,
      body: inlineBody(f, anchor, marker),
      position: anchor.position,
      where: `${f.file}:${anchor.line}`,
    });
  }
  return { inline, unanchored };
}

/** What the user sees before confirming: every note, exactly as it will be created. */
export function previewText(inline: readonly InlinePlan[], summary: string | undefined): string {
  const out: string[] = [];
  inline.forEach((p, i) => {
    out.push(`──── draft ${i + 1}: inline on ${p.where}`, p.body, "");
  });
  if (summary !== undefined) out.push(`──── draft ${inline.length + 1}: summary note`, summary, "");
  return out.join("\n");
}
