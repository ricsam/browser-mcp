/**
 * Redaction for page-derived diagnostics: console text, page errors, request summaries, stack
 * frames, CPU profiles, traces and heap profiles (ported from r5d-browser's diagnostic-redaction.ts).
 * Page data is untrusted; this is best effort, never a guarantee that no secret remains.
 */

/** Request and navigation URLs: credentials, fragments and every query value are redacted. Non-HTTP schemes are redacted whole. */
export function diagnosticUrl(raw: string): string {
  try {
    const u = new URL(raw);
    if (!["http:", "https:"].includes(u.protocol)) return `${u.protocol}[redacted]`;
    u.username = "";
    u.password = "";
    u.hash = "";
    for (const key of [...u.searchParams.keys()]) u.searchParams.set(key, "[redacted]");
    return u.href;
  } catch {
    return "[unavailable]";
  }
}

/** Untrusted page text: bounded, with URLs and common credential patterns redacted. */
export function diagnosticText(text: string): string {
  return text
    .slice(0, 4000)
    .replace(/https?:\/\/[^\s"'<>]+/g, diagnosticUrl)
    .replace(/\b(bearer\s+)[\w.+/=-]+/gi, "$1[redacted]")
    .replace(/\b(password|passwd|secret|token|authorization|cookie|api[-_]?key)\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]")
    .slice(0, 2000);
}

/** `[redacted]` as written, not percent-encoded by URL serialization. */
const readable = (href: string) => href.replaceAll("%5Bredacted%5D", "[redacted]");

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/**
 * Whether recorded text is a URL rather than other text with a colon, such as `key:value`: a
 * hierarchical URL, or one of the schemes that embed content.
 */
export function isRecordedUrl(text: string): boolean {
  return !/\s/.test(text) && (/^[a-z][a-z0-9+.-]*:\/\//i.test(text) || /^(data|javascript|blob|about):/i.test(text));
}

/**
 * The URL of a script or document as it appears in stack frames, CPU profiles, traces and heap
 * profiles. Unlike diagnosticUrl it keeps schemes that name code, such as chrome-extension:// or
 * webpack-internal://, exactly as written, but still drops credentials and fragments and redacts
 * every query value. data: and javascript: URLs embed content and are redacted whole.
 */
export function sourceUrl(raw: string): string {
  if (!raw) return "";
  const scheme = SCHEME.exec(raw)?.[0].toLowerCase();
  if (!scheme) return raw.slice(0, 500);
  if (scheme === "data:" || scheme === "javascript:") return `${scheme}[redacted]`;
  if (["http:", "https:", "ws:", "wss:", "file:"].includes(scheme)) {
    try {
      const u = new URL(raw);
      u.username = "";
      u.password = "";
      u.hash = "";
      for (const key of [...u.searchParams.keys()]) u.searchParams.set(key, "[redacted]");
      return readable(u.href).slice(0, 2000);
    } catch {
      return "[unavailable]";
    }
  }
  // Other schemes keep their own syntax; only the query and fragment are touched.
  const [base = "", query] = raw.split("#")[0]!.split(/\?(.*)/s);
  const redacted = query === undefined ? base : `${base}?${query.split("&").map((pair) => (pair.includes("=") ? `${pair.split("=")[0]}=[redacted]` : "[redacted]")).join("&")}`;
  return redacted.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, "$1").slice(0, 2000);
}

const EMBEDDED_URL = /\b(?:[a-z][a-z0-9+.-]*:\/\/|data:|javascript:)[^\s"'<>()]+/gi;

/** URLs inside longer recorded text (an eval origin, a resource name): each is redacted like sourceUrl, keeping a trailing `:line:column` position. */
export function redactEmbeddedUrls(text: string): string {
  if (!text.includes(":")) return text;
  return text.replace(EMBEDDED_URL, (token) => {
    const position = /:\d+:\d+$/.exec(token)?.[0] ?? "";
    return sourceUrl(token.slice(0, token.length - position.length)) + position;
  });
}

/** A string recorded by Chrome in a profile or trace: a URL is redacted as a whole, URLs inside other text one by one. */
export function recordedString(value: string): string {
  return isRecordedUrl(value) ? sourceUrl(value) : redactEmbeddedUrls(value);
}
