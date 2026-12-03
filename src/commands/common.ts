import type { Config } from "../config.ts";
import { buildRelatedContext, type RelatedContext } from "../context/related.ts";
import { HttpError } from "../errors.ts";
import type { GitRepo } from "../git.ts";
import type { FetchFn } from "../http.ts";
import { contextLimitFor, LlmClient } from "../llm.ts";
import type { Logger } from "../log.ts";
import type { ReviewFile } from "../review/engine.ts";
import type { KnownIssue } from "../review/prompts.ts";
import {
  fetchKnownIssues,
  projectKeyFromProperties,
  projectKeyFromTemplate,
  SonarClient,
  type SonarResult,
  type SonarScope,
} from "../sonar.ts";

export interface ContextSize {
  tokens: number;
  source: "server" | "config";
}

export function createLlm(cfg: Config, apiKey: string, log: Logger, fetch?: FetchFn): LlmClient {
  const opts: ConstructorParameters<typeof LlmClient>[0] = { cfg: cfg.llm, apiKey, log };
  if (fetch) opts.fetch = fetch;
  return new LlmClient(opts);
}

/** Ask the server for the context window; fall back to config if it doesn't say. */
export async function detectContext(
  llm: LlmClient,
  cfg: Config,
  log: Logger,
): Promise<ContextSize> {
  try {
    const limit = contextLimitFor(await llm.listModels(), cfg.llm.model);
    if (limit !== undefined) return { tokens: limit, source: "server" };
    log.debug("server did not report max_model_len; using llm.max_context_tokens");
  } catch (err) {
    // Some OpenAI-compatible servers don't implement /models. Anything else is a real failure.
    if (!(err instanceof HttpError && err.status === 404)) throw err;
    log.warn("LLM server has no /models endpoint; using llm.max_context_tokens");
  }
  return { tokens: cfg.llm.maxContextTokens, source: "config" };
}

/** Neighbour signatures + conventions for the files under review, per the [review] config. */
export function relatedFor(
  repo: GitRepo,
  head: string,
  files: readonly ReviewFile[],
  cfg: Config,
  log: Logger,
): Promise<RelatedContext> {
  return buildRelatedContext(repo, head, files, {
    neighbours: cfg.review.neighbours && cfg.review.maxNeighbours > 0,
    maxNeighbours: cfg.review.maxNeighbours,
    exclude: cfg.review.exclude,
    conventionsFile: cfg.review.conventionsFile,
    repomix: cfg.review.repomix,
    repomixPath: cfg.review.repomixPath,
    log,
  });
}

// ------------------------------------------------------------ SonarQube (optional, read-only)

export interface SonarRequest {
  /** --sonar was given (sonar.enabled = true also turns it on). */
  flag: boolean;
  /** --sonar-project KEY */
  projectOverride: string | undefined;
  token: string | undefined;
  repo: GitRepo;
  head: string;
  /** GitLab project path, for sonar.project_key_template. */
  projectPath: string | undefined;
  scopes: readonly SonarScope[];
  files: readonly string[];
  log: Logger;
  fetch?: FetchFn | undefined;
}

export const SONAR_OFF: SonarResult = {
  issues: [],
  hotspots: [],
  scope: undefined,
  projectKey: undefined,
  note: "not requested (--sonar)",
};

function sonarWarning(note: string, warning: string): SonarResult {
  return { ...SONAR_OFF, note, warning };
}

/**
 * Known issues for the change, if Sonar is requested. The project key comes from
 * --sonar-project, then `sonar-project.properties` at the reviewed commit, then
 * sonar.project_key_template. Fails soft: every problem becomes a report note.
 */
export async function sonarFor(cfg: Config, r: SonarRequest): Promise<SonarResult> {
  if (!r.flag && !cfg.sonar?.enabled) return SONAR_OFF;
  if (!cfg.sonar)
    return sonarWarning(
      "not configured",
      "--sonar was given but the config has no [sonar] section.",
    );
  if (!r.token)
    return sonarWarning("not used", "SONAR_TOKEN is not set, so SonarQube was not used.");
  if (r.files.length === 0) return { ...SONAR_OFF, note: "no reviewable files" };

  let projectKey = r.projectOverride;
  if (!projectKey) {
    try {
      projectKey = projectKeyFromProperties(
        await r.repo.showFile(r.head, "sonar-project.properties"),
      );
    } catch {
      // no properties file at the reviewed commit
    }
  }
  if (!projectKey && r.projectPath)
    projectKey = projectKeyFromTemplate(cfg.sonar.projectKeyTemplate, r.projectPath);
  if (!projectKey) {
    return sonarWarning(
      "no project key",
      "no SonarQube project key: pass --sonar-project, add sonar-project.properties, or set sonar.project_key_template.",
    );
  }
  const opts: ConstructorParameters<typeof SonarClient>[0] = {
    cfg: cfg.sonar,
    token: r.token,
    log: r.log,
  };
  if (r.fetch) opts.fetch = r.fetch;
  return fetchKnownIssues(new SonarClient(opts), projectKey, r.scopes, r.files, r.log);
}

/** Per-file known issues for the prompt and the duplicate filter. */
export function knownByFile(s: SonarResult): Map<string, KnownIssue[]> {
  const out = new Map<string, KnownIssue[]>();
  const add = (file: string, k: KnownIssue) => out.set(file, [...(out.get(file) ?? []), k]);
  for (const i of s.issues) {
    add(i.file, { line: i.line, text: `[${i.rule}] ${i.message} (${i.type}, ${i.severity})` });
  }
  for (const h of s.hotspots) {
    add(h.file, {
      line: h.line,
      text: `security hotspot: ${h.message} (${h.probability} probability)`,
    });
  }
  for (const list of out.values()) list.sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
  return out;
}
