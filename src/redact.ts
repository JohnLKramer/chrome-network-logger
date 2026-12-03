import { REDACTED, config } from "./config";

const JWT_PATTERN = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
const BEARER_PATTERN = /Bearer\s+[A-Za-z0-9._~+/=-]+/gi;

function isSensitiveHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    config.sensitiveHeaderNames.includes(lower) ||
    config.sensitiveHeaderPatterns.some((pattern) => pattern.test(lower))
  );
}

function redactHeaderValue(name: string, value: string): string {
  if (name.toLowerCase() !== "authorization") return REDACTED;
  const scheme = value.trim().split(/\s+/)[0];
  const hasCredentials = /\s/.test(value.trim());
  return hasCredentials && scheme
    ? `[REDACTED:${scheme.toLowerCase()}]`
    : REDACTED;
}

export function redactHeaders(
  headers: Record<string, string>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    result[name] = isSensitiveHeader(name)
      ? redactHeaderValue(name, value)
      : value;
  }
  return result;
}

export function isSensitiveField(name: string): boolean {
  const normalized = name.toLowerCase().replace(/[-_]/g, "");
  return config.sensitiveFieldNames.includes(normalized);
}

export function redactPatterns(text: string): string {
  return text.replace(JWT_PATTERN, REDACTED).replace(BEARER_PATTERN, REDACTED);
}

function decodeName(name: string): string {
  try {
    return decodeURIComponent(name.replace(/\+/g, " "));
  } catch {
    return name;
  }
}

export function redactUrl(url: string): string {
  try {
    new URL(url);
  } catch {
    return redactPatterns(url);
  }

  const queryStart = url.indexOf("?");
  if (queryStart === -1) return redactPatterns(url);

  const fragmentStart = url.indexOf("#", queryStart);
  const queryEnd = fragmentStart === -1 ? url.length : fragmentStart;
  const query = url.slice(queryStart + 1, queryEnd);

  const redactedQuery = query
    .split("&")
    .map((param) => {
      const eq = param.indexOf("=");
      if (eq === -1) return param;
      const name = param.slice(0, eq);
      return isSensitiveField(decodeName(name)) ? `${name}=${REDACTED}` : param;
    })
    .join("&");

  return redactPatterns(
    url.slice(0, queryStart + 1) + redactedQuery + url.slice(queryEnd),
  );
}

function redactJsonString(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.stringify(redactJson(JSON.parse(trimmed)));
    } catch {
      // Not valid JSON; fall through to pattern redaction.
    }
  }
  return redactPatterns(value);
}

export function redactJson(value: unknown): unknown {
  if (typeof value === "string") return redactJsonString(value);
  if (Array.isArray(value)) return value.map(redactJson);
  if (value !== null && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      result[key] = isSensitiveField(key) ? REDACTED : redactJson(child);
    }
    return result;
  }
  return value;
}

function redactForm(body: string): string {
  const redacted = body
    .split("&")
    .map((param) => {
      const eq = param.indexOf("=");
      if (eq === -1) return param;
      const name = param.slice(0, eq);
      return isSensitiveField(decodeName(name)) ? `${name}=${REDACTED}` : param;
    })
    .join("&");
  return redactPatterns(redacted);
}

function redactMultipart(boundary: string, body: string): string {
  const delimiter = `--${boundary}`;
  const parts = body.split(delimiter);
  const redacted = parts.map((part, index) => {
    // parts[0] is the preamble; a part starting with "--" is the closing marker.
    if (index === 0 || part.startsWith("--")) return redactPatterns(part);
    const separator = /\r?\n\r?\n/.exec(part);
    if (!separator) return redactPatterns(part);
    const headerEnd = separator.index + separator[0].length;
    const headers = part.slice(0, headerEnd);
    const content = part.slice(headerEnd);
    const name = /content-disposition:[^\r\n]*?\bname="([^"]*)"/i.exec(
      headers,
    )?.[1];
    if (name !== undefined && isSensitiveField(name)) {
      const trailing = /(\r?\n)$/.exec(content)?.[1] ?? "";
      return headers + REDACTED + trailing;
    }
    return redactPatterns(part);
  });
  return redacted.join(delimiter);
}

export function redactBody(
  contentType: string | undefined,
  body: string,
): unknown {
  const [rawType = "", ...params] = (contentType ?? "").split(";");
  const type = rawType.trim().toLowerCase();

  if (type === "application/json" || type.endsWith("+json")) {
    try {
      return redactJson(JSON.parse(body));
    } catch {
      return redactPatterns(body);
    }
  }
  if (type === "application/x-www-form-urlencoded") return redactForm(body);
  if (type === "multipart/form-data") {
    const boundary = params
      .map((param) => /^\s*boundary\s*=\s*"?([^";]+)"?\s*$/i.exec(param)?.[1])
      .find((match) => match !== undefined);
    // Without a boundary we cannot find field names, so withhold the body.
    return boundary ? redactMultipart(boundary, body) : REDACTED;
  }
  return redactPatterns(body);
}
