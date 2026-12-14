/**
 * What the rep sees when something he did fails. A server or caught error
 * string reaches the screen only when it is already a short plain sentence a
 * person wrote for him ("Pick a day first."). Anything that smells of plumbing
 * (record ids, table names, HTTP codes, Postgres or Supabase text, stack
 * traces, JSON) becomes the fallback instead. The real error still goes to the
 * server log and the error capture; the rep only needs to know to try again.
 */

const MAX_LEN = 120;

/** Each pattern marks text as internal plumbing, never shown to the rep. */
const PLUMBING: RegExp[] = [
  /\d{4,}/, // long numbers: ids, HubSpot ids, timestamps
  /\ba_[0-9a-f]{6}/i, // OS record ids
  /\bnb_/i, // table names
  /\b[a-z]+_[a-z_]+\b/i, // any snake_case identifier
  /\b[a-z]{2,}[A-Z]\w*/, // camelCase identifiers (accountId), not iPhone
  /(?=[0-9a-f]*\d)\b[0-9a-f]{8,}\b/i, // hex runs, uuid pieces
  /\(\s*\d+\s*\)/, // "(500)"
  /\b[45]\d\d\b/, // bare HTTP status codes
  /\bhttps?\b/i,
  /\bstatus\b/i,
  /pgrst/i,
  /postgres/i,
  /supabase/i,
  /hubspot/i,
  /\bfetch/i,
  /exception/i,
  /\w*Error\b/, // TypeError, SyntaxError, NetworkError
  /violates/i,
  /constraint/i,
  /\bundefined\b/i,
  /\bnull\b/i,
  /json/i,
  /[{}[\]<>`]/,
  /\bat\s+\S+\s*\(/, // stack frame "at fn ("
  /:\d+:\d+/, // file:line:col
  /\n/,
  /\b(sql|rpc|jwt|api|rls|vercel|anthropic|env)\b/i,
  /duplicate key|row-level|permission denied|relation "|column "/i,
  /unauthori[sz]ed|forbidden|bad request|internal server|gateway|timed? ?out\b/i,
  /\babort/i,
  /load failed|network ?error|cannot read propert|is not a function|is not defined|unexpected token/i,
  /\bE[A-Z]{4,}\b/, // ECONNRESET, ENOTFOUND
  /\u2014/, // em dash
];

function textOf(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (raw instanceof Error) return raw.message;
  return "";
}

export function plainError(raw: unknown, fallback = "Didn't save. Try again."): string {
  const text = textOf(raw).trim();
  if (!text || text.length > MAX_LEN) return fallback;
  if (PLUMBING.some((re) => re.test(text))) return fallback;
  return text;
}
