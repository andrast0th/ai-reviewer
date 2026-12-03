import { spawn } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { checksPassed, formatChecks, runChecks } from "./check.ts";
import type { ConfirmFn } from "./commands/draft.ts";
import { dumpContext, type MrDeps, reviewMr } from "./commands/review.ts";
import { reviewLocal } from "./commands/reviewLocal.ts";
import { loadConfig, resolveConfigPath } from "./config.ts";
import { ConfigError, ExitCode, exitCodeFor, UsageError } from "./errors.ts";
import type { GitRunner } from "./git.ts";
import type { FetchFn } from "./http.ts";
import { MISSING_LLM_KEY } from "./llm.ts";
import { createLogger } from "./log.ts";
import {
  defaultNetworkDeps,
  type NetworkDeps,
  type NetworkSetup,
  setupNetwork,
} from "./network.ts";
import { createRunLog, DeferredSink } from "./runlog.ts";
import {
  defaultExecFile,
  type ExecFileFn,
  readSecret,
  SECRET_NAMES,
  type Secret,
  type SecretName,
} from "./secrets.ts";
import type { SshRunner } from "./ssh.ts";
import { TICKET_KEY_RE } from "./ticket.ts";

export const VERSION = "0.9.0";

const USAGE = `Usage: mr-reviewer <command> [options]

Commands:
  check                          Test connectivity and auth for every configured service
  review <mr_url>                Review a GitLab merge request (read-only)
  review <project_path> <iid>    ... or <project_path>!<iid>
  review-local <repo> [--base B] Review the committed changes of a local branch against B
                                 (default origin/main). No GitLab needed.
  context <mr_url> [--dump]      Write the prompts a review would send to a local file (no LLM call)

Review options:
  --base <ref>          review-local: branch or commit to compare against (default: origin/main)
  --max-findings <n>    Cap on reported findings (default: review.max_findings)
  --out <dir>           Where to write the report (default: ./reviews)
  --ticket <KEY>        Use this Jira issue instead of searching titles, branches and commits
  --no-verify           Skip the verification pass (one extra LLM call per finding)
  --sonar               Use SonarQube's known issues (also on with sonar.enabled = true)
  --sonar-project <KEY> SonarQube project key (default: sonar-project.properties, then the template)
  --draft               review only: after a preview and your yes, create a private draft review on the MR
                        (inline + summary notes). You submit it in GitLab; nothing is ever published.

Global options:
  --config <path>   Config file (default: $MR_REVIEWER_CONFIG or ~/.config/mr-reviewer/config.toml)
  -v, --verbose     Log request URLs and timings, and LLM prompts and replies, truncated
  --log-dir <dir>   Run log folder (default: logging.dir, ./logs): every API call with bodies, secrets masked
  --no-log          Don't write a run log
  -h, --help        Show this help
  --version         Show the version
`;

const COMMANDS = new Set(["check", "review", "review-local", "context"]);

export interface Io {
  argv: readonly string[];
  env: Readonly<Record<string, string | undefined>>;
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  platform: NodeJS.Platform;
  nodeVersion: string;
  execFile: ExecFileFn;
  network: NetworkDeps;
  /** Re-run this process with extra env/flags; resolves to the child's exit code. */
  reexec: (plan: Extract<NetworkSetup, { kind: "reexec" }>) => Promise<number>;
  cwd: string;
  fetch?: FetchFn;
  /** Override how git runs (tests). */
  git?: GitRunner;
  /** Override how ssh runs (tests). */
  ssh?: SshRunner;
  /** Show a preview and ask the human yes/no (the --draft confirmation). */
  confirm: ConfirmFn;
}

/** Interactive yes/no on the terminal. Refuses (returns false) when stdin isn't a TTY. */
export const terminalConfirm: ConfirmFn = async (preview, question) => {
  process.stderr.write(`\n${preview}\n`);
  if (!process.stdin.isTTY) {
    process.stderr.write(
      "Not an interactive terminal, so there is no one to confirm: nothing was created.\n",
    );
    return false;
  }
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = (await rl.question(question)).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } finally {
    rl.close();
  }
};

export function defaultIo(): Io {
  return {
    argv: process.argv.slice(2),
    env: process.env,
    stdout: (s) => process.stdout.write(s),
    stderr: (s) => process.stderr.write(s),
    platform: process.platform,
    cwd: process.cwd(),
    nodeVersion: process.version,
    execFile: defaultExecFile,
    network: defaultNetworkDeps(process.env),
    confirm: terminalConfirm,
    reexec: (plan) =>
      new Promise((resolve) => {
        const script = process.argv[1] ?? "";
        const child = spawn(
          process.execPath,
          [...plan.execArgv, ...process.execArgv, script, ...process.argv.slice(2)],
          { stdio: "inherit", env: plan.env },
        );
        child.on("exit", (code, signal) => resolve(code ?? (signal ? 128 : 1)));
        child.on("error", () => resolve(ExitCode.Failure));
      }),
  };
}

export async function main(io: Io): Promise<number> {
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(io.argv);
  } catch (err) {
    io.stderr(`error: ${(err as Error).message}\n\n${USAGE}`);
    return ExitCode.Usage;
  }
  const { values, positionals } = parsed;
  if (values.version) {
    io.stdout(`mr-reviewer ${VERSION}\n`);
    return ExitCode.Ok;
  }
  const command = positionals[0];
  if (values.help || !command) {
    io.stdout(USAGE);
    return values.help ? ExitCode.Ok : ExitCode.Usage;
  }

  const sink = new DeferredSink();
  const logOpts = {
    verbose: values.verbose ?? false,
    write: (l: string) => io.stderr(`${l}\n`),
    sink,
    previewChars: 300,
  };
  const log = createLogger(logOpts);
  let runLog: ReturnType<typeof createRunLog> | undefined;
  try {
    if (!COMMANDS.has(command)) {
      throw new UsageError(`unknown command '${command}'`);
    }
    if (command === "check" && positionals.length > 1) {
      throw new UsageError("check takes no arguments");
    }
    if (command === "review-local" && positionals.length !== 2) {
      throw new UsageError("usage: mr-reviewer review-local <repo_path> [--base <ref>]");
    }
    if ((command === "review" || command === "context") && ![2, 3].includes(positionals.length)) {
      throw new UsageError(`usage: mr-reviewer ${command} <mr_url> | <project_path> <iid>`);
    }
    const maxFindings = parseMaxFindings(values["max-findings"]);
    if (values["sonar-scan"]) {
      // A scan uploads a new analysis to the server (a write), and on Community Edition a
      // branch scan replaces the main branch's results. Held until the edition is confirmed.
      throw new UsageError(
        "--sonar-scan is not available yet: it writes an analysis to SonarQube and needs the edition confirmed first (run `mr-reviewer check`). --sonar reads existing results.",
      );
    }
    if (values.draft && command !== "review") {
      throw new UsageError(
        "--draft only works with `review <mr_url>` (it creates a draft review on that MR)",
      );
    }
    const ticketOverride = values.ticket?.trim().toUpperCase();
    if (ticketOverride !== undefined && !TICKET_KEY_RE.test(ticketOverride)) {
      throw new UsageError(`--ticket must be a Jira key like BANK-12, not '${values.ticket}'`);
    }

    const cfg = await loadConfig(resolveConfigPath(values.config, io.env), io.env);
    const verify = cfg.review.verify && !values["no-verify"];
    const net = await setupNetwork(cfg.network, io.network);
    if (net.kind === "reexec") {
      sink.off(); // the re-executed process writes its own run log
      log.debug("this Node version lacks runtime proxy/CA APIs; re-executing with start-up flags");
      return await io.reexec(net);
    }

    // Run log: every API call with bodies (secrets masked), local only.
    logOpts.previewChars = cfg.logging.promptPreviewChars;
    if (cfg.logging.enabled && !values["no-log"]) {
      try {
        runLog = createRunLog({
          dir: path.resolve(io.cwd, values["log-dir"] ?? cfg.logging.dir),
          command,
          maxBodyChars: cfg.logging.maxBodyChars,
        });
        sink.attach(runLog);
        log.debug(
          `mr-reviewer ${VERSION} on Node ${io.nodeVersion}: ${command} ${positionals.slice(1).join(" ")}`,
        );
        log.info(`logs: ${runLog.path}`);
      } catch (err) {
        sink.off();
        log.warn(`could not create the run log, continuing without it: ${(err as Error).message}`);
      }
    } else {
      sink.off();
    }

    const secrets: Partial<Record<SecretName, Secret>> = {};
    for (const name of SECRET_NAMES) {
      const s = await readSecret(name, {
        env: io.env,
        platform: io.platform,
        execFile: io.execFile,
      });
      if (s) {
        secrets[name] = s;
        log.addSecret(s.value);
      }
    }

    // Fail before fetching or cloning anything: these commands call the LLM, which needs a key.
    if ((command === "review" || command === "review-local") && !secrets.LLM_API_KEY) {
      throw new ConfigError(MISSING_LLM_KEY);
    }

    if (command === "review" || command === "context") {
      const deps: MrDeps = {
        cfg,
        log,
        gitlabToken: secrets.GITLAB_TOKEN?.value,
        jiraToken: secrets.JIRA_TOKEN?.value,
        ticketOverride,
        sonarFlag: values.sonar ?? false,
        sonarProject: values["sonar-project"],
        sonarToken: secrets.SONAR_TOKEN?.value,
        apiKey: secrets.LLM_API_KEY?.value ?? "",
        toolVersion: VERSION,
        draft: values.draft ?? false,
        confirm: io.confirm,
      };
      if (io.fetch) deps.fetch = io.fetch;
      if (io.git) deps.git = io.git;
      const refArgs = positionals.slice(1);
      const outDir = path.resolve(io.cwd, values.out ?? "reviews");
      if (command === "context") {
        const d = await dumpContext({ refArgs, outDir }, deps);
        log.info(`${d.requests} request(s) written; nothing was sent to the LLM`);
        io.stdout(`${d.path}\n`);
        return ExitCode.Ok;
      }
      const res = await reviewMr(
        { refArgs, outDir, maxFindings: maxFindings ?? cfg.review.maxFindings, verify },
        deps,
      );
      log.info(
        `${res.findings} finding(s)${res.failedFiles ? `, ${res.failedFiles} file(s) failed` : ""}`,
      );
      const d = res.draft;
      if (d && d.created > 0) {
        log.info(
          `created ${d.created} draft note(s)${d.alreadyThere ? ` (${d.alreadyThere} already there)` : ""}. They are private to you: open ${res.mrUrl}, check them, edit or delete any, then press "Submit review".`,
        );
      }
      io.stdout(`${res.reportPath}\n`);
      return ExitCode.Ok;
    }

    if (command === "review-local") {
      const deps: Parameters<typeof reviewLocal>[1] = {
        cfg,
        log,
        jiraToken: secrets.JIRA_TOKEN?.value,
        ticketOverride,
        sonarFlag: values.sonar ?? false,
        sonarProject: values["sonar-project"],
        sonarToken: secrets.SONAR_TOKEN?.value,
        apiKey: secrets.LLM_API_KEY?.value ?? "",
        toolVersion: VERSION,
      };
      if (io.fetch) deps.fetch = io.fetch;
      if (io.git) deps.git = io.git;
      const res = await reviewLocal(
        {
          repoDir: path.resolve(io.cwd, positionals[1] ?? "."),
          baseRef: values.base ?? "origin/main",
          maxFindings: maxFindings ?? cfg.review.maxFindings,
          verify,
          outDir: path.resolve(io.cwd, values.out ?? "reviews"),
        },
        deps,
      );
      log.info(
        `${res.findings} finding(s)${res.failedFiles ? `, ${res.failedFiles} file(s) failed` : ""}`,
      );
      io.stdout(`${res.reportPath}\n`);
      return ExitCode.Ok;
    }

    const ctx: Parameters<typeof runChecks>[0] = {
      cfg,
      secrets,
      network: net.summary,
      log,
      nodeVersion: io.nodeVersion,
    };
    if (io.ssh) ctx.ssh = io.ssh;
    if (io.fetch) ctx.fetch = io.fetch;
    const results = await runChecks(ctx);
    io.stdout(formatChecks(ctx, results));
    return checksPassed(results) ? ExitCode.Ok : ExitCode.Failure;
  } catch (err) {
    log.error((err as Error).message);
    return exitCodeFor(err);
  } finally {
    if (runLog) {
      log.debug("run finished");
      runLog.close();
    }
  }
}

function parse(argv: readonly string[]) {
  return parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      config: { type: "string" },
      verbose: { type: "boolean", short: "v" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean" },
      base: { type: "string" },
      "max-findings": { type: "string" },
      out: { type: "string" },
      dump: { type: "boolean" },
      ticket: { type: "string" },
      "no-verify": { type: "boolean" },
      "log-dir": { type: "string" },
      "no-log": { type: "boolean" },
      sonar: { type: "boolean" },
      "sonar-project": { type: "string" },
      "sonar-scan": { type: "boolean" },
      draft: { type: "boolean" },
    },
  });
}

function parseMaxFindings(v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 100) {
    throw new UsageError("--max-findings must be an integer between 1 and 100");
  }
  return n;
}
