import { ConfigError, HttpError } from "../errors.ts";
import type { DiffRefs, GitlabClient } from "../gitlab.ts";
import type { Logger } from "../log.ts";
import {
  markersIn,
  planInline,
  previewText,
  type SummaryInput,
  summaryBody,
  summaryMarker,
} from "../report/gitlabDraft.ts";
import type { ReviewFile } from "../review/engine.ts";
import type { GeneralFinding, LocatedFinding } from "../review/findings.ts";

/** Shows `preview` and asks `question`; resolves true only on an explicit yes from a human. */
export type ConfirmFn = (preview: string, question: string) => Promise<boolean>;

export interface DraftInput {
  client: GitlabClient;
  projectId: number;
  iid: number;
  mrUrl: string;
  refs: DiffRefs;
  files: readonly ReviewFile[];
  findings: readonly LocatedFinding[];
  general: readonly GeneralFinding[];
  summary: Omit<SummaryInput, "inlineCount" | "general" | "unanchored" | "headSha">;
  confirm: ConfirmFn;
  log: Logger;
}

export interface DraftOutcome {
  /** Draft notes created in this run. */
  created: number;
  /** Notes skipped because an earlier run already created them (draft or submitted). */
  alreadyThere: number;
  /** Findings that went into the summary because no diff line could take them. */
  unanchored: number;
  cancelled: boolean;
}

/**
 * Create a pending GitLab review: inline draft notes plus one summary draft note, after showing
 * every note and getting an explicit yes. Drafts are visible only to the token's user until
 * they press "Submit review" in GitLab; this code never publishes anything.
 */
export async function postDraftReview(d: DraftInput): Promise<DraftOutcome> {
  await requireApiScope(d.client, d.log);

  const existing = markersIn([
    ...(await d.client.draftNoteBodies(d.projectId, d.iid)),
    ...(await d.client.discussionNoteBodies(d.projectId, d.iid)),
  ]);
  const plan = planInline(d.findings, d.files, d.refs);
  const newInline = plan.inline.filter((p) => !existing.has(p.marker));
  const sMarker = summaryMarker(d.refs.headSha);
  const summaryNeeded = !existing.has(sMarker);
  const alreadyThere = plan.inline.length - newInline.length + (summaryNeeded ? 0 : 1);

  const summaryFor = (unanchored: readonly LocatedFinding[]) =>
    summaryBody(
      {
        ...d.summary,
        // Inline notes that GitLab refused moved into `unanchored`.
        inlineCount: plan.inline.length - (unanchored.length - plan.unanchored.length),
        general: d.general,
        unanchored,
        headSha: d.refs.headSha,
      },
      sMarker,
    );

  if (newInline.length === 0 && !summaryNeeded) {
    d.log.info(
      `--draft: everything is already on the merge request (${alreadyThere} note(s)); nothing to create`,
    );
    return { created: 0, alreadyThere, unanchored: plan.unanchored.length, cancelled: false };
  }

  const preview = previewText(newInline, summaryNeeded ? summaryFor(plan.unanchored) : undefined);
  const count = newInline.length + (summaryNeeded ? 1 : 0);
  const ok = await d.confirm(
    preview,
    `Create ${count} draft note(s) on ${d.mrUrl}? They stay private until you submit the review in GitLab. [y/N] `,
  );
  if (!ok) {
    d.log.info("--draft: cancelled, nothing was created");
    return { created: 0, alreadyThere, unanchored: plan.unanchored.length, cancelled: true };
  }

  let created = 0;
  const unanchored = [...plan.unanchored];
  for (const p of newInline) {
    try {
      await d.client.createDraftNote(d.projectId, d.iid, p.body, p.position);
      created++;
    } catch (err) {
      // GitLab rejects positions it can't place (line not in its version of the diff).
      if (err instanceof HttpError && (err.status === 400 || err.status === 422)) {
        d.log.warn(
          `could not attach a note at ${p.where} (${err.status}); it goes into the summary instead`,
        );
        unanchored.push(p.finding);
        continue;
      }
      throw new Error(
        `creating draft notes stopped after ${created} of ${count}: ${(err as Error).message}. Re-run to add the rest (existing ones are skipped).`,
        { cause: err },
      );
    }
  }
  if (summaryNeeded) {
    await d.client.createDraftNote(d.projectId, d.iid, summaryFor(unanchored));
    created++;
  } else if (unanchored.length > plan.unanchored.length) {
    d.log.warn(
      "the summary note already exists, so findings that couldn't be attached are only in the local report",
    );
  }
  return { created, alreadyThere, unanchored: unanchored.length, cancelled: false };
}

async function requireApiScope(client: GitlabClient, log: Logger): Promise<void> {
  try {
    const t = await client.tokenInfo();
    if (t.scopes.length > 0 && !t.scopes.includes("api")) {
      throw new ConfigError(
        `--draft needs a GitLab token with the \`api\` scope (this one has: ${t.scopes.join(", ")})`,
      );
    }
  } catch (err) {
    if (err instanceof ConfigError) throw err;
    log.debug(`could not read token scopes; trying anyway: ${(err as Error).message}`);
  }
}
