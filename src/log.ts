export type LogLevel = "debug" | "info" | "warn" | "error";

/** One HTTP attempt (a retry is a separate attempt), as recorded in the run log. */
export interface HttpTrace {
  service: string;
  method: string;
  /** Full URL including the query string. */
  url: string;
  attempt: number;
  requestHeaders: Record<string, string>;
  requestBody?: string | undefined;
  status?: number | undefined;
  responseBody?: string | undefined;
  /** Network error or timeout, when there was no response. */
  error?: string | undefined;
  ms: number;
}

/** Where the run log goes (see runlog.ts). Receives text that is already redacted. */
export interface LogSink {
  readonly path: string;
  line(level: LogLevel, msg: string): void;
  http(t: HttpTrace): void;
}

export interface Logger {
  debug(msg: string): void;
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
  /** Register a secret value so it is masked in every later log line and run-log entry. */
  addSecret(value: string): void;
  /** Record an HTTP request/response in the run log (no-op without one). Secrets are masked. */
  trace(t: HttpTrace): void;
  /** Characters of each LLM message shown in --verbose previews. */
  readonly previewChars: number;
}

export interface LoggerOptions {
  verbose: boolean;
  /** Where log lines go. Defaults to stderr; stdout is reserved for command output. */
  write?: (line: string) => void;
  /** Run log: gets every line (debug included, whatever --verbose says) and every HTTP trace. */
  sink?: LogSink | undefined;
  /** Read on every use, so the CLI can set it once the config is loaded. */
  previewChars?: number;
}

const MASK = "***";

/** Replace every occurrence of each secret (min. 4 chars, to avoid masking noise) with ***. */
export function redact(text: string, secrets: Iterable<string>): string {
  let out = text;
  for (const s of secrets) {
    if (s.length >= 4) out = out.split(s).join(MASK);
  }
  return out;
}

/** Strip user:password from a URL so it can be printed. */
export function redactUrlCredentials(url: string): string {
  try {
    const u = new URL(url);
    if (u.username || u.password) {
      u.username = MASK;
      u.password = "";
    }
    return u.toString();
  } catch {
    return url.replace(/\/\/[^@/]+@/, `//${MASK}@`);
  }
}

/** Headers that carry credentials: always fully masked, whatever their value. */
const SECRET_HEADER =
  /^(authorization|private-token|proxy-authorization|cookie|x-api-key|api-key)$/i;

export function redactHeaders(h: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) out[k] = SECRET_HEADER.test(k) ? MASK : v;
  return out;
}

/** First `max` characters on one line, with the full length, for console previews. */
export function preview(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const cut = flat.length > max ? `${flat.slice(0, max)}…` : flat;
  return `${cut} (${text.length} chars)`;
}

export function createLogger(opts: LoggerOptions): Logger {
  const secrets = new Set<string>();
  const write = opts.write ?? ((line: string) => process.stderr.write(`${line}\n`));
  const emit = (level: LogLevel, msg: string): void => {
    const safe = redact(msg, secrets);
    opts.sink?.line(level, safe);
    if (level === "debug" && !opts.verbose) return;
    const prefix = level === "info" ? "" : `${level}: `;
    write(`${prefix}${safe}`);
  };
  return {
    debug: (m) => emit("debug", m),
    info: (m) => emit("info", m),
    warn: (m) => emit("warn", m),
    error: (m) => emit("error", m),
    addSecret: (v) => {
      if (v) secrets.add(v);
    },
    trace: (t) => {
      if (!opts.sink) return;
      const r = (s: string | undefined) => (s === undefined ? undefined : redact(s, secrets));
      opts.sink.http({
        ...t,
        url: redact(redactUrlCredentials(t.url), secrets),
        requestHeaders: redactHeaders(t.requestHeaders),
        requestBody: r(t.requestBody),
        responseBody: r(t.responseBody),
        error: r(t.error),
      });
    },
    get previewChars() {
      return opts.previewChars ?? 300;
    },
  };
}

/** A logger that drops everything; handy in tests. */
export function silentLogger(): Logger {
  return createLogger({ verbose: true, write: () => {} });
}
