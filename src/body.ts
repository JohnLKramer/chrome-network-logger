import { config } from "./config";
import { redactBody } from "./redact";

const TEXT_TYPE = /^text\/|json|xml|javascript|x-www-form-urlencoded/i;

const encoder = new TextEncoder();

export function byteLength(text: string): number {
  return encoder.encode(text).length;
}

// Cuts to at most maxBytes of UTF-8 without splitting a character.
function truncateUtf8(text: string, maxBytes: number): string {
  const bytes = encoder.encode(text);
  if (bytes.length <= maxBytes) return text;
  let end = maxBytes;
  // Back up over continuation bytes (10xxxxxx) to a character start.
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return new TextDecoder().decode(bytes.subarray(0, end));
}

// Redacts the complete body first so truncation can never expose a
// sensitive field that a cut-off body would have hidden from the parser.
export function buildBody(
  contentType: string | undefined,
  text: string,
  originalBytes: number,
): unknown {
  const redacted = redactBody(contentType, text);
  if (originalBytes <= config.maxBodyBytes) return redacted;
  const serialized =
    typeof redacted === "string" ? redacted : JSON.stringify(redacted);
  return `${truncateUtf8(serialized, config.maxBodyBytes)}...[truncated, original ${originalBytes} bytes]`;
}

function decodeBase64(body: string): Uint8Array {
  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// A request or response body as CDP returns it, redacted and capped.
export function decodedBody(
  fetched: { body: string; base64Encoded: boolean },
  contentType: string | undefined,
): unknown {
  if (!fetched.base64Encoded) {
    return buildBody(contentType, fetched.body, byteLength(fetched.body));
  }
  const bytes = decodeBase64(fetched.body);
  if (!contentType || !TEXT_TYPE.test(contentType)) {
    return `[binary, ${bytes.length} bytes]`;
  }
  const text = new TextDecoder().decode(bytes);
  return buildBody(contentType, text, bytes.length);
}
