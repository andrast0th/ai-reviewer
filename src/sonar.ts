import type { SonarConfig } from "./config.ts";
import { HttpError } from "./errors.ts";
import { type FetchFn, HttpClient, type HttpClientOptions } from "./http.ts";
import type { Logger } from "./log.ts";

// Read-only SonarQube client. Only GET endpoints; nothing here creates or changes an analysis.

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(o: Record<string, unknown>, k: string): string {
  const v = o[k];
  return typeof v === "string" ? v : "";
}

function posInt(v: unknown): number | undefined {
  return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : undefined;
}

export interface SonarIssue {
  key: string;
  rule: string;
  /** BLOCKER/CRITICAL/MAJOR/MINOR/INFO (classic) or HIGH/MEDIUM/LOW (impacts, Sonar ≥ 10.2). */
  severity: string;
  /** BUG, VULNERABILITY, CODE_SMELL, or the software quality from impacts. */
  type: string;
  /** Path inside the repository. */
  file: string;
  line: number | undefined;
  message: string;
}

export interface SonarHotspot {
  key: string;
  file: string;
  line: number | undefined;
  message: string;
  /** HIGH / MEDIUM / LOW. */
  probability: string;
  category: string;
}

/** What Sonar analysed: the MR itself, a branch, or the main branch. */
export type SonarScope =
  | { kind: "pull-request"; id: string }
  | { kind: "branch"; name: string }
  | { kind: "main" };

export function scopeLabel(s: SonarScope): string {
  if (s.kind === "pull-request") return `merge request analysis (${s.id})`;
  if (s.kind === "branch") return `branch \`${s.name}\``;
  return "main branch";
}

function scopeQuery(s: SonarScope): Record<string, string> {
  if (s.kind === "pull-request") return { pullRequest: s.id };
  if (s.kind === "branch") return { branch: s.name };
  return {};
}

/** Strip the "projectKey:" prefix from a component key to get the repository path. */
function fileOf(component: string, projectKey: string): string {
  return component.startsWith(`${projectKey}:`) ? component.slice(projectKey.length + 1) : "";
}

export function parseIssues(b: unknown, projectKey: string): SonarIssue[] {
  const list = isRecord(b) && Array.isArray(b.issues) ? b.issues : [];
  return list.filter(isRecord).flatMap((i) => {
    const file = fileOf(str(i, "component"), projectKey);
    if (!file) return [];
    // Newer servers describe severity through impacts; use the worst one when present.
    const impacts = Array.isArray(i.impacts) ? i.impacts.filter(isRecord) : [];
    const order = ["BLOCKER", "HIGH", "MEDIUM", "LOW", "INFO"];
    const worst = impacts
      .map((m) => ({ sev: str(m, "severity"), q: str(m, "softwareQuality") }))
      .sort((a, c) => order.indexOf(a.sev) - order.indexOf(c.sev))[0];
    return [
      {
        key: str(i, "key"),
        rule: str(i, "rule"),
        severity: str(i, "severity") || worst?.sev || "UNKNOWN",
        type: str(i, "type") || worst?.q || "UNKNOWN",
        file,
        line: posInt(i.line),
        message: str(i, "message").trim(),
      },
    ];
  });
}

export function parseHotspots(b: unknown, projectKey: string): SonarHotspot[] {
  const list = isRecord(b) && Array.isArray(b.hotspots) ? b.hotspots : [];
  return list.filter(isRecord).flatMap((h) => {
    const file = fileOf(str(h, "component"), projectKey);
    if (!file) return [];
    return [
      {
        key: str(h, "key"),
        file,
        line: posInt(h.line),
        message: str(h, "message").trim(),
        probability: str(h, "vulnerabilityProbability") || "UNKNOWN",
        category: str(h, "securityCategory"),
      },
    ];
  });
}

const PAGE_SIZE = 500;
const MAX_PAGES = 10;
/** Files per issues/search request (component keys go in the URL). */
const FILES_PER_REQUEST = 40;

export class SonarClient {
  readonly http: HttpClient;

  constructor(opts: { cfg: SonarConfig; token: string; log: Logger; fetch?: FetchFn }) {
    // "token:" as basic-auth user works on every SonarQube version (Bearer needs ≥ 10).
    const basic = Buffer.from(`${opts.token}:`).toString("base64");
    const httpOpts: HttpClientOptions = {
      service: "sonar",
      baseUrl: `${opts.cfg.url}/api`,
      headers: { Authorization: `Basic ${basic}` },
      timeoutMs: 30_000,
      log: opts.log,
    };
    if (opts.fetch) httpOpts.fetch = opts.fetch;
    this.http = new HttpClient(httpOpts);
  }

  async version(): Promise<string> {
    const res = await this.http.request("GET", "server/version", {
      headers: { Accept: "text/plain" },
    });
    return res.text.trim() || "unknown";
  }

  async authValid(): Promise<boolean> {
    const b = await this.http.getJson("authentication/validate");
    return isRecord(b) && b.valid === true;
  }

  /** "community", "developer", "enterprise", "datacenter", or undefined if not reported. */
  async edition(): Promise<string | undefined> {
    const b = await this.http.getJson("navigation/global");
    return isRecord(b) && typeof b.edition === "string" ? b.edition : undefined;
  }

  /** Unresolved issues on the given files (repository paths) in one scope. */
  async issues(
    projectKey: string,
    scope: SonarScope,
    files: readonly string[],
  ): Promise<SonarIssue[]> {
    const out: SonarIssue[] = [];
    for (let i = 0; i < files.length; i += FILES_PER_REQUEST) {
      const batch = files.slice(i, i + FILES_PER_REQUEST).map((f) => `${projectKey}:${f}`);
      for (let p = 1; p <= MAX_PAGES; p++) {
        const b = await this.http.getJson("issues/search", {
          query: {
            componentKeys: batch.join(","),
            resolved: "false",
            ps: PAGE_SIZE,
            p,
            ...scopeQuery(scope),
          },
        });
        out.push(...parseIssues(b, projectKey));
        const total = isRecord(b) && isRecord(b.paging) ? posInt(b.paging.total) : undefined;
        if (total === undefined || p * PAGE_SIZE >= total) break;
      }
    }
    return out;
  }

  /** Security hotspots still to review in one scope, filtered to `files`. */
  async hotspots(
    projectKey: string,
    scope: SonarScope,
    files: readonly string[],
  ): Promise<SonarHotspot[]> {
    const wanted = new Set(files);
    const out: SonarHotspot[] = [];
    for (let p = 1; p <= MAX_PAGES; p++) {
      const b = await this.http.getJson("hotspots/search", {
        query: { projectKey, status: "TO_REVIEW", ps: PAGE_SIZE, p, ...scopeQuery(scope) },
      });
      out.push(...parseHotspots(b, projectKey).filter((h) => wanted.has(h.file)));
      const total = isRecord(b) && isRecord(b.paging) ? posInt(b.paging.total) : undefined;
      if (total === undefined || p * PAGE_SIZE >= total) break;
    }
    return out;
  }
}

// ------------------------------------------------------------ known issues for a change

export interface SonarResult {
  issues: SonarIssue[];
  hotspots: SonarHotspot[];
  /** The scope the results come from, if any worked. */
  scope: SonarScope | undefined;
  projectKey: string | undefined;
  /** Report header cell. */
  note: string;
  /** Set when Sonar was requested but couldn't be used. */
  warning?: string;
}

/**
 * Known issues for the changed files, trying the most specific analysis first: the merge
 * request, then its branch, then the main branch (Community Edition only has that). A scope
 * the server doesn't know (400/404) is skipped. Fails soft: any other error becomes a warning.
 */
export async function fetchKnownIssues(
  client: SonarClient,
  projectKey: string,
  scopes: readonly SonarScope[],
  files: readonly string[],
  log: Logger,
): Promise<SonarResult> {
  for (const scope of scopes) {
    try {
      const issues = await client.issues(projectKey, scope, files);
      let hotspots: SonarHotspot[] = [];
      try {
        hotspots = await client.hotspots(projectKey, scope, files);
      } catch (err) {
        log.debug(`sonar hotspots unavailable: ${(err as Error).message}`);
      }
      log.info(
        `sonar: ${issues.length} issue(s), ${hotspots.length} hotspot(s) from ${scopeLabel(scope)}`,
      );
      return {
        issues,
        hotspots,
        scope,
        projectKey,
        note: `\`${projectKey}\`, ${scopeLabel(scope)}: ${issues.length} open issue(s), ${hotspots.length} hotspot(s) in changed files`,
      };
    } catch (err) {
      if (err instanceof HttpError && (err.status === 400 || err.status === 404)) {
        log.debug(
          `sonar: ${scopeLabel(scope)} not available (${err.status}); trying the next scope`,
        );
        continue;
      }
      const reason = err instanceof Error ? err.message : String(err);
      log.warn(`SonarQube lookup failed, continuing without it: ${reason}`);
      return {
        issues: [],
        hotspots: [],
        scope: undefined,
        projectKey,
        note: "lookup failed",
        warning: `SonarQube lookup failed: ${reason}`,
      };
    }
  }
  return {
    issues: [],
    hotspots: [],
    scope: undefined,
    projectKey,
    note: `no analysis found for \`${projectKey}\``,
    warning: `SonarQube has no analysis of \`${projectKey}\` for this change (tried ${scopes.map(scopeLabel).join(", ")}).`,
  };
}

// ------------------------------------------------------------ project key

/** `sonar.projectKey=...` from a sonar-project.properties file. */
export function projectKeyFromProperties(text: string): string | undefined {
  const m = /^\s*sonar\.projectKey\s*[=:]\s*(\S+)\s*$/m.exec(text);
  return m?.[1];
}

/**
 * Fill `sonar.project_key_template`: {path} = full GitLab path, {path_underscore} = path with
 * "/" replaced by "_", {project} = last path segment, {namespace} = everything before it.
 */
export function projectKeyFromTemplate(template: string, projectPath: string): string | undefined {
  if (!template) return undefined;
  const segs = projectPath.split("/");
  return template
    .replaceAll("{path_underscore}", segs.join("_"))
    .replaceAll("{path}", projectPath)
    .replaceAll("{project}", segs.at(-1) ?? "")
    .replaceAll("{namespace}", segs.slice(0, -1).join("/"));
}
