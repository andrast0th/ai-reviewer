# mr-reviewer

A local CLI that reviews GitLab merge requests with the company's internal, self-hosted LLM.
Code goes only to the internal LLM; nothing is sent to third parties. See `CLAUDE.md` for the
full design.

Status: **milestone 8** (all planned milestones): `check`, `review <mr_url>`, `review-local` and `context`, with Jira ticket intent, SonarQube's known issues, related-code signatures, a cross-file pass and a verification pass. With `--draft`, it creates a private draft review on the MR that you check and submit yourself.

## Requirements

- Node.js 24 LTS or newer (`.node-version` pins 24). TypeScript runs natively, so there's no build step.
- npm (through the company proxy/mirror if needed).

## Install

```bash
npm install
```

```bash
npm link
```

`npm link` puts `mr-reviewer` on your PATH. Without it, run `./bin/mr-reviewer.js`.

## Configure

```bash
mkdir -p ~/.config/mr-reviewer && cp config.example.toml ~/.config/mr-reviewer/config.toml
```

Edit the URLs and the model id. `--config <path>` or `MR_REVIEWER_CONFIG` point to another file.
Unknown keys are rejected so typos surface, and so are keys that look like secrets.

### Secrets

Secrets come only from environment variables or the macOS keychain, never from the config file:

| Name           | Used for                                                          |
| -------------- | ----------------------------------------------------------------- |
| `LLM_API_KEY`  | internal LLM, **required**; sent as `Authorization: Bearer <key>` |
| `GITLAB_TOKEN` | GitLab PAT; `api` scope for `--draft`, otherwise `read_api`       |
| `JIRA_TOKEN`   | Jira Data Center PAT (only if `[jira]` is configured)             |
| `SONAR_TOKEN`  | SonarQube token (only if `[sonar]` is enabled)                    |

Environment variables win. To store a secret in the keychain instead (it prompts for the value):

```bash
security add-generic-password -s mr-reviewer -a GITLAB_TOKEN -w
```

### Network (proxy and company CA)

- **CA:** the macOS keychain's CAs are trusted by default (`network.use_system_ca = true`), which normally
  covers the company's inspecting proxy. If not, set `network.ca_bundle` to a PEM file. `SSL_CERT_FILE` and
  `NODE_EXTRA_CA_CERTS` are honoured as well.
- **Proxy:** `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` are honoured; `network.proxy` / `network.no_proxy`
  override them. Internal hosts usually belong in `NO_PROXY`. An authenticated proxy URL must go in the
  environment, not the config.
- There is deliberately no option to switch off TLS verification.

## Check connectivity

```bash
mr-reviewer check
```

For each configured service, `check` reports reachability, authentication and version: the LLM model and its
context size (from `/v1/models`) plus a tiny JSON round-trip, the GitLab version and token scopes, the Jira
server type, and the Sonar edition. It exits 0 when nothing failed.

## LLM rate limits

A review makes many LLM requests: one per file, one cross-file request, and one per verified finding. To stay under
the internal server's rate limit, they're paced:

- **Spacing:** request starts are at least `llm.min_interval_ms` apart (default `1000`). That counts every request
  from every parallel worker and every pass together, not per worker.
- **Parallelism:** at most `llm.concurrency` requests in flight (default `2`).
- **On HTTP 429:** the tool prints a warning and **all** LLM requests pause. The wait follows the server's
  `Retry-After` if it sends one, otherwise it grows: 2 s, 4 s, 8 s and so on, with a little randomness. It retries up
  to `llm.max_retries` times (default `5`) before failing.

If you still see `rate limited (HTTP 429)` warnings, raise `min_interval_ms` (e.g. `3000`) or set `concurrency = 1`.
`mr-reviewer check` prints the pacing in effect, and every wait and retry is in the run log.

## Logs

Every run gets its own **log folder** and prints its path first, e.g. `logs: logs/20261203-150244-review`. Inside,
each kind of traffic has its own file:

| File         | What's in it                                                                                                                                                      |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gitlab.log` | every GitLab API request and response                                                                                                                             |
| `jira.log`   | every Jira request and response                                                                                                                                   |
| `sonar.log`  | every SonarQube request and response                                                                                                                              |
| `llm.log`    | every LLM request and response: the prompt as `[system]` / `[user]` blocks with real line breaks, the reply as `[assistant]` with `finish_reason` and token usage |
| `run.log`    | everything the console says, plus the `-v` debug lines, plus one index line per API call, e.g. `HTTP  #7 jira GET …/issue/BANK-12 → 200 in 85 ms [jira.log]`      |

A file only appears if that service was used (a `review-local` run has just `llm.log` and `run.log`).

- **Each call** is one block in its service's file: method, full URL, status, time, retries and failures, then the
  request and response bodies. Call numbers (`#7`) are shared across the files, so an index line in `run.log` leads
  straight to the full entry.
- **Secrets are masked everywhere** (`***`): credential headers, and token values wherever they appear.
- Bodies are capped at `logging.max_body_chars` (20000) each. Set it to `0` for no cap.

```bash
mr-reviewer review <mr_url> -v
```

`-v` additionally shows request URLs and timings, and each LLM prompt and reply on one truncated line on the console
(`logging.prompt_preview_chars`, 300), e.g. `llm → [user] Review the change to … (8123 chars)`.

`--log-dir <dir>` (or `logging.dir`) changes the folder, which defaults to `./logs` next to `./reviews`. `--no-log`
(or `logging.enabled = false`) turns the file off.

**The logs contain your company's code and ticket text.** They're created readable only by you (folders `0700`, files `0600`). Keep it on your machine like the reports, don't commit it, and don't paste it into any external AI tool.

## Review a merge request

```bash
mr-reviewer review https://gitlab.example.com/group/repo/-/merge_requests/123
```

`mr-reviewer review group/repo 123` and `mr-reviewer review group/repo!123` work too. The URL must be on the configured
`gitlab.url`. This is read-only: it needs `GITLAB_TOKEN` (`read_api` is enough) and SSH access to GitLab with your
usual key (`mr-reviewer check` tests both).

On the first run for a project, it makes a bare clone over SSH into `gitlab.workspace` (default
`~/.cache/mr-reviewer/repos`). Later runs only fetch the target branch and the MR (`refs/merge-requests/<iid>/head`, so
MRs from forks work). Your own clones are never touched. The clone URL GitLab reports must be on `gitlab.ssh_host`
(default: the host of `gitlab.url`); anything else is refused.

GitLab decides which files changed, and files it marks as generated are skipped. Diffs (15 lines of context) and full
files come from the clone at the MR's head commit. The MR title and description are given to the model as intent.
The report goes to `./reviews/<group-repo>-<iid>-<sha>.md`.

To see exactly what would be sent, without calling the LLM:

```bash
mr-reviewer context https://gitlab.example.com/group/repo/-/merge_requests/123 --dump
```

This writes `./reviews/<group-repo>-<iid>-<sha>.prompts.md`. It contains code, so keep it local.

## Draft review on GitLab (`--draft`)

```bash
mr-reviewer review https://gitlab.example.com/group/repo/-/merge_requests/123 --draft
```

After the review (and after writing the local report), the tool prepares a **pending review** on the MR:

- **One inline draft note per finding.** It's attached to a changed line inside the finding, else the nearest changed
  line within 3 lines (marked "about line N"), else an unchanged line shown in the diff.
- **One summary draft note** with the remarks about the change as a whole, findings that couldn't be attached to a
  line, and the ticket, SonarQube, model and prompt version.

It prints every note exactly as it will be created and asks `[y/N]`. Only an explicit yes on an interactive terminal
creates anything. There's no `--yes`, and run without a terminal it creates nothing. Draft notes are **visible only to
you**: open the MR in GitLab, read them, edit or delete any, and press **Submit review** yourself. The tool never
publishes drafts and never posts regular comments.

- **Needs** a `GITLAB_TOKEN` with the `api` scope (checked first; `read_api` is enough for everything else).
- **Re-runs don't duplicate.** Each note carries a hidden marker, and notes already on the MR (as drafts or
  submitted) are skipped. A new push gets a new summary.
- **Safe text:** model-written text can't trigger GitLab quick actions (a line like `/merge` or `/approve` is
  escaped), `@mentions` won't notify anyone, and hidden markers can't be faked.
- **If GitLab refuses a line** (it isn't in its version of the diff), that finding goes into the summary instead.

## How a review works

1. **Per file:** each changed file's diff and full content are reviewed on their own (one request per file, or
   more if it's large).
2. **Across files:** one request sees a condensed diff of the whole change, which test files changed, the intent,
   and what step 1 found. It looks for what single-file reviews miss: callers still using an old signature,
   renames done in one place but not another, changed logic without tests, and things the ticket asks for that
   nothing implements. Findings about the change as a whole go into the report's **Overall** section.
3. **Merge and rank:** findings whose quote isn't in the file are dropped. A finding that repeats a better-ranked one
   (same spot, same category or similar wording) is merged away.
4. **Verify:** the top candidates (up to twice `--max-findings`, at most 30) each go back to the model with the
   code around them and a strict "is this real?" question. Findings it rejects are dropped. If the answer is unclear,
   the finding is kept and marked "not verified". This costs one request per candidate; `--no-verify` (or
   `review.verify = false`) skips it.
5. **Cap** at `--max-findings` (default `review.max_findings`, 10).

The report's Stats section shows what each step did. `context --dump` includes the cross-file prompt too.

## Related code and conventions

Each file is reviewed with the **signatures** of the files it depends on, so the model can check calls and types
it can't otherwise see:

- **Which files:** directly imported files (Java/Kotlin imports resolved by package path; relative TS/JS imports,
  including `index` files and `.js` → `.ts`), then same-package Java/Kotlin classes the file mentions by name. Test
  files and `review.exclude` paths are skipped. There are at most `review.max_neighbours` (8) per file.
- **What's sent:** an outline only. Classes, interfaces, enums, records and types are kept; method and function
  bodies become `{ … }`; imports and comments are dropped. Bodies of other files never go to the model.
- **Budget:** the layers go in priority order: intent → diff → full file → related signatures → conventions. Related
  code and conventions are added only when the diff and the full file fit in one request, and only as much as still
  fits. Each related file goes in whole or not at all. The report's Stats line shows how many were included or
  left out.
- **Conventions:** set `review.conventions_file = "CONVENTIONS.md"` (a path inside the reviewed repo) to give the
  model the team's rules. It's read from the reviewed commit, and a missing file is noted in the report.
- **Turning it off:** `review.neighbours = false`.

**repomix (optional).** The built-in outliner is the default. To use repomix's tree-sitter compression instead, install
it into this tool (`npm i -D repomix`) or set `review.repomix_path`, then set `review.repomix = true`. Only that binary
is used: never `npx` or PATH. It runs on temporary copies of just the related files, with no secrets in its
environment and its HTTP(S) proxy pointed at a dead local port so it can't reach the network. If anything goes wrong,
the built-in outliner is used and the report says so. This has not yet been tried with a real repomix install.

## Jira ticket

With a `[jira]` section (Data Center, `JIRA_TOKEN` PAT), reviews look up the ticket the change is for and give it to
the model as intent: summary, type, description and, if `jira.acceptance_criteria_field` is set, the acceptance
criteria. The model can then flag code that contradicts the ticket (`intent-mismatch`).

- Keys are found with `jira.key_pattern` in the MR title, then the source branch, then the description. For
  `review-local`, the branch name and then the commit subjects are searched. Up to three candidates are tried;
  ones that don't exist are skipped.
- `jira.projects = ["BANK"]` restricts which project keys count. Without it, look-alikes such as `UTF-8` or
  `SHA-256` are ignored.
- `--ticket BANK-12` uses that issue and skips the search.
- Jira is optional. If there's no key, no token, or Jira fails, the review still runs, and the report's Ticket row
  (plus a note) says why. The tool only ever reads from Jira.
- `mr-reviewer check` confirms that the acceptance-criteria field exists.

## SonarQube

With `--sonar` (or `sonar.enabled = true`), a `[sonar]` section and `SONAR_TOKEN`, a review first asks SonarQube which
open issues and security hotspots it already has on the changed files. The model is told about them, so it doesn't
repeat them, and any model finding at the same spot with similar wording is dropped. The report lists them in a
**SonarQube** section and counts the dropped duplicates in Stats. This is read-only: the tool only reads existing
analysis results.

- **Which analysis:** for an MR, the merge request analysis, then the source branch, then the main branch. For
  `review-local`, the branch, then the main branch. The first one the server has is used, and the report says which.
  Community Edition only has the main branch; `mr-reviewer check` shows the edition.
- **Project key:** `--sonar-project KEY`, then `sonar.projectKey` from `sonar-project.properties` in the reviewed
  repo, then `sonar.project_key_template` (placeholders: `{path}`, `{path_underscore}`, `{project}`, `{namespace}`
  from the GitLab path, e.g. `"{path_underscore}"`).
- **If something's missing** (no `[sonar]` section, no token, no key, no analysis, or an error), the review runs
  without Sonar and the report says why.
- **`--sonar-scan` is not available yet.** Running `sonar-scanner` uploads a new analysis to the server, and on
  Community Edition a branch scan would replace the main branch's results. It stays off until the edition is
  confirmed.

## Review a local branch

```bash
mr-reviewer review-local ~/dev/some-service --base origin/main
```

This reviews the **committed** changes on the current branch against its merge-base with `--base` (default
`origin/main`), the same as `git diff origin/main...HEAD`. Uncommitted changes are ignored, and the report says so.
Only `[llm]` is needed in the config; GitLab, Jira and Sonar are not used.

For each changed file, the diff (15 lines of context) and the full file go to the LLM in a single request. A file that
doesn't fit the context window is sent as the diff only, and if it is still too big, in parts. Every finding must quote
the code; findings whose quote is not in the file are dropped, and line numbers come from the quote, never from the
model. Deleted, binary and excluded files (`review.exclude`: lockfiles, build output, generated code, Markdown) are
listed as not reviewed. A file whose reply can't be used is listed as failed, and the review carries on.

The report is written to `./reviews/local-<repo>-<branch>-<sha>.md` (`--out <dir>` to change), and its path is printed
on stdout. `--max-findings <n>` overrides `review.max_findings`. The report header records the model, context size
and prompt version so runs can be compared.

## Development

```bash
npm run check
```

This runs `tsc --noEmit`, Biome (lint + format check) and `node --test`. `npm run format` applies Biome's fixes.
Tests use only synthetic fixtures in `test/fixtures/` and a fake `fetch`. The network integration test talks
only to servers it starts on 127.0.0.1.
