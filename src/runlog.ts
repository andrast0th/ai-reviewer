import { appendFileSync, closeSync, mkdirSync, openSync } from "node:fs";
import path from "node:path";
import type { HttpTrace, LogLevel, LogSink } from "./log.ts";

/**
 * Per-run log file: every console line (debug included) and every HTTP request/response
 * (GitLab, Jira, Sonar, LLM) with bodies. Bodies can contain company code, so the file stays on
 * this machine: directory 0700, file 0600, secrets already masked by the logger.
 */

export interface RunLogOptions {
  dir: string;
  command: string;
  /** Per-body cap; 0 = no cap. */
  maxBodyChars: number;
  now?: () => Date;
}

function stamp(d: Date): string {
  return d.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
}

export function truncate(s: string, max: number): string {
  if (max <= 0 || s.length <= max) return s;
  return `${s.slice(0, max)}\n[... ${s.length - max} more chars not logged; raise logging.max_body_chars to see them]`;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Make a body readable: chat requests become "[role]" blocks with real newlines, chat responses
 * show the model's text, other JSON is pretty-printed, anything else is kept as is.
 */
export function readableBody(body: string): string {
  let v: unknown;
  try {
    v = JSON.parse(body);
  } catch {
    return body;
  }
  if (isRecord(v) && Array.isArray(v.messages)) {
    const head = ["model", "temperature", "max_tokens"]
      .filter((k) => v[k] !== undefined)
      .map((k) => `${k}=${String(v[k])}`)
      .join(" ");
    const msgs = v.messages
      .filter(isRecord)
      .map(
        (m) =>
          `[${String(m.role)}]\n${typeof m.content === "string" ? m.content : JSON.stringify(m.content)}`,
      );
    return [head, ...msgs].join("\n\n");
  }
  if (isRecord(v) && Array.isArray(v.choices)) {
    const c = v.choices[0];
    const msg = isRecord(c) && isRecord(c.message) ? c.message : undefined;
    if (msg && typeof msg.content === "string") {
      const finish = isRecord(c) && typeof c.finish_reason === "string" ? c.finish_reason : "?";
      const usage = isRecord(v.usage) ? ` usage=${JSON.stringify(v.usage)}` : "";
      return `finish_reason=${finish}${usage}\n[assistant]\n${msg.content}`;
    }
  }
  return JSON.stringify(v, null, 2);
}

export function createRunLog(o: RunLogOptions): LogSink & { close(): void } {
  const now = o.now ?? (() => new Date());
  mkdirSync(o.dir, { recursive: true, mode: 0o700 });
  const file = path.join(o.dir, `${stamp(now())}-${o.command.replace(/[^\w-]/g, "_")}.log`);
  const fd = openSync(file, "a", 0o600);
  let seq = 0;
  const put = (s: string) => appendFileSync(fd, s);

  return {
    path: file,
    line(level: LogLevel, msg: string) {
      put(`${now().toISOString()} ${level.toUpperCase().padEnd(5)} ${msg}\n`);
    },
    http(t: HttpTrace) {
      seq++;
      const result =
        t.status !== undefined ? `→ ${t.status}` : `→ failed${t.error ? ` (${t.error})` : ""}`;
      const lines = [
        "",
        `==== #${seq} ${now().toISOString()} ${t.service} ${t.method} ${t.url} ${result} in ${t.ms} ms${t.attempt > 1 ? ` (attempt ${t.attempt})` : ""}`,
        `---- request headers: ${Object.entries(t.requestHeaders)
          .map(([k, v]) => `${k}: ${v}`)
          .join("; ")}`,
      ];
      if (t.requestBody !== undefined) {
        lines.push(
          `---- request body (${t.requestBody.length} chars)`,
          truncate(readableBody(t.requestBody), o.maxBodyChars),
        );
      }
      if (t.responseBody !== undefined) {
        lines.push(
          `---- response body (${t.responseBody.length} chars)`,
          truncate(readableBody(t.responseBody), o.maxBodyChars),
        );
      }
      put(`${lines.join("\n")}\n`);
    },
    close() {
      closeSync(fd);
    },
  };
}

/**
 * The logger exists before the config is read; this sink buffers early lines and replays them
 * into the real run log once it's attached (or drops them if logging stays off).
 */
export class DeferredSink implements LogSink {
  #real: LogSink | undefined;
  #buffer: Array<(s: LogSink) => void> = [];

  get path(): string {
    return this.#real?.path ?? "";
  }

  #off = false;

  attach(real: LogSink): void {
    this.#real = real;
    for (const f of this.#buffer) f(real);
    this.#buffer = [];
  }

  /** Logging stays off for this run: drop the buffer and ignore everything from now on. */
  off(): void {
    this.#off = true;
    this.#buffer = [];
  }

  line(level: LogLevel, msg: string): void {
    if (this.#off) return;
    if (this.#real) this.#real.line(level, msg);
    else this.#buffer.push((s) => s.line(level, msg));
  }

  http(t: HttpTrace): void {
    if (this.#off) return;
    if (this.#real) this.#real.http(t);
    else this.#buffer.push((s) => s.http(t));
  }
}
