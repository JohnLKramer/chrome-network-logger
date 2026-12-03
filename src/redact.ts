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

function looksLikeAbsoluteUrl(value: string): boolean {
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
}

function redactOtherHeaderValue(name: string, value: string): string {
  const isUrlValued =
    config.urlHeaderNames.includes(name.toLowerCase()) ||
    looksLikeAbsoluteUrl(value);
  return isUrlValued ? redactUrl(value) : redactPatterns(value);
}

export function redactHeaders(
  headers: Record<string, string>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    result[name] = isSensitiveHeader(name)
      ? redactHeaderValue(name, value)
      : redactOtherHeaderValue(name, value);
  }
  return result;
}

export function isSensitiveField(name: string): boolean {
  const normalized = name.toLowerCase().replace(/[-_]/g, "");
  return (
    config.sensitiveFieldNames.includes(normalized) ||
    config.sensitiveFieldSubstrings.some((part) => normalized.includes(part))
  );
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

// Redacts "name=value" params separated by & or ;, keeping separators.
// With hashRoute, a name like "/cb?access_token" is checked after its last "?".
function redactParams(text: string, hashRoute = false): string {
  return text
    .split(/([&;])/)
    .map((param) => {
      const eq = param.indexOf("=");
      if (eq === -1) return param;
      const name = param.slice(0, eq);
      const checked = hashRoute ? name.slice(name.lastIndexOf("?") + 1) : name;
      return isSensitiveField(decodeName(checked))
        ? `${name}=${REDACTED}`
        : param;
    })
    .join("");
}

// Works on absolute and relative URLs and on arbitrary strings: anything
// after a "?" or "#" is treated as params, which can only over-redact.
export function redactUrl(url: string): string {
  const fragmentStart = url.indexOf("#");
  const beforeFragment =
    fragmentStart === -1 ? url : url.slice(0, fragmentStart);
  const fragment = fragmentStart === -1 ? "" : url.slice(fragmentStart);

  const queryStart = beforeFragment.indexOf("?");
  const withQuery =
    queryStart === -1
      ? beforeFragment
      : beforeFragment.slice(0, queryStart + 1) +
        redactParams(beforeFragment.slice(queryStart + 1));
  const withFragment = fragment
    ? `#${redactParams(fragment.slice(1), true)}`
    : "";

  return redactPatterns(withQuery + withFragment);
}

const JSON_PAIR =
  /("(?:[^"\\]|\\.)*"\s*:\s*)("(?:[^"\\]|\\.)*"|[^\s,{}[\]"]+)/g;
const KEY_VALUE = /([\w.%-]+)=([^&;\s"']+)/g;

// For bodies that look like JSON but do not parse: redact by pattern.
function redactUnparsed(text: string): string {
  const pairs = text.replace(JSON_PAIR, (match, key: string, _value) => {
    const name = key.slice(0, key.lastIndexOf('"') + 1);
    let parsed: string;
    try {
      parsed = JSON.parse(name) as string;
    } catch {
      parsed = name.slice(1, -1);
    }
    return isSensitiveField(parsed) ? `${key}"${REDACTED}"` : match;
  });
  const keyValues = pairs.replace(KEY_VALUE, (match, name: string) =>
    isSensitiveField(decodeName(name)) ? `${name}=${REDACTED}` : match,
  );
  return redactPatterns(keyValues);
}

function redactJsonString(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.stringify(redactJson(JSON.parse(trimmed)));
    } catch {
      return redactUnparsed(value);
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

function looksLikeJson(body: string): boolean {
  const trimmed = body.trimStart();
  return trimmed.startsWith("{") || trimmed.startsWith("[");
}

// Whole-body JSON first, then NDJSON (every non-empty line must parse).
function redactJsonBody(body: string): unknown {
  try {
    return redactJson(JSON.parse(body));
  } catch {
    // Not a single JSON document; try NDJSON below.
  }
  const lines = body.split(/\r?\n/).filter((line) => line.trim() !== "");
  if (lines.length > 1) {
    try {
      return lines
        .map((line) => JSON.stringify(redactJson(JSON.parse(line))))
        .join("\n");
    } catch {
      // Not NDJSON either.
    }
  }
  return redactUnparsed(body);
}

export function redactBody(
  contentType: string | undefined,
  body: string,
): unknown {
  const [rawType = "", ...params] = (contentType ?? "").split(";");
  const type = rawType.trim().toLowerCase();

  if (type === "application/json" || type.endsWith("+json")) {
    return redactJsonBody(body);
  }
  if (type === "application/x-www-form-urlencoded") return redactForm(body);
  if (type === "multipart/form-data") {
    const boundary = params
      .map((param) => /^\s*boundary\s*=\s*"?([^";]+)"?\s*$/i.exec(param)?.[1])
      .find((match) => match !== undefined);
    // Without a boundary we cannot find field names, so withhold the body.
    return boundary ? redactMultipart(boundary, body) : REDACTED;
  }
  if (looksLikeJson(body)) return redactJsonBody(body);
  return redactPatterns(body);
}
