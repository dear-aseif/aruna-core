/**
 * The one server-side error logger. Writes a single JSON line to stderr (picked up by the journal).
 * Only whitelisted context fields are written. User message text, tokens and environment values are
 * never logged: the error message is truncated and known secret values are redacted from it.
 */
export interface ErrorLogContext {
  tenantId?: string | null;
  threadId?: string | null;
  taskId?: string | null;
  /** Free scalar facts such as an HTTP status or error code. Never user text. */
  [extra: string]: string | number | boolean | null | undefined;
}
const SECRET_ENV_NAMES = ["AUTH_SECRET", "CRON_SECRET", "DATABASE_URL_MIGRATOR", "DATABASE_URL_APP", "DATABASE_URL_SERVICE"];
const MAX_MESSAGE = 300;
const MAX_FIELD = 128;
function redact(text: string): string {
  let out = text;
  for (const name of SECRET_ENV_NAMES) {
    const v = process.env[name];
    if (v && v.length >= 6) out = out.split(v).join("[redacted]");
  }
  // Connection strings and bearer/session-looking tokens that were not in the env list.
  out = out.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"']*@[^\s"']+/gi, "[redacted-url]");
  out = out.replace(/\b[A-Za-z0-9_-]{40,}\b/g, "[redacted-token]");
  return out.length > MAX_MESSAGE ? `${out.slice(0, MAX_MESSAGE)}…` : out;
}
function field(v: unknown): string | number | boolean | null | undefined {
  if (v === undefined || v === null) return v as null | undefined;
  if (typeof v === "string") return v.length > MAX_FIELD ? `${v.slice(0, MAX_FIELD)}…` : v;
  if (typeof v === "number" || typeof v === "boolean") return v;
  return undefined;
}
export function logServerError(scope: string, error: unknown, context: ErrorLogContext = {}): void {
  try {
    const e = error instanceof Error ? error : null;
    const entry: Record<string, unknown> = { ts: new Date().toISOString(), level: "error", scope };
    for (const [k, v] of Object.entries(context)) {
      const f = field(v);
      if (f !== undefined && f !== null) entry[k] = f;
    }
    entry.errorName = e ? e.name : typeof error;
    entry.errorMessage = redact(e ? e.message : typeof error === "string" ? error : "non-error value thrown");
    process.stderr.write(`${JSON.stringify(entry)}\n`);
  } catch {
    /* logging must never change the response */
  }
}
