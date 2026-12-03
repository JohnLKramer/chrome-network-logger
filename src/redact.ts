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
