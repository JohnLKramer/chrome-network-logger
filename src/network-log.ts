import { config } from "./config";
import { redactBody, redactHeaders, redactUrl } from "./redact";

export type LogEntry = {
  seq: number;
  t: string;
  method: string;
  url: string;
  resourceType: string;
  initiator: { type: string; url?: string; lineNumber?: number };
  reqHeaders: Record<string, string>;
  reqBody?: unknown;
  status?: number;
  resHeaders?: Record<string, string>;
  resBody?: unknown;
  durationMs?: number;
  incomplete?: true;
};

export type BodyFetcher = (
  requestId: string,
  sessionId?: string,
) => Promise<{ body: string; base64Encoded: boolean }>;

type InFlight = {
  seq: number;
  startTimestamp: number;
  entry: LogEntry;
  resContentType?: string;
};

const TEXT_TYPE = /^text\/|json|xml|javascript|x-www-form-urlencoded/i;

function headerValue(
  headers: Record<string, string>,
  name: string,
): string | undefined {
  const lower = name.toLowerCase();
  return Object.entries(headers).find(([k]) => k.toLowerCase() === lower)?.[1];
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null && "message" in error) {
    return String((error as { message: unknown }).message);
  }
  return String(error);
}

const encoder = new TextEncoder();

function byteLength(text: string): number {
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
function buildBody(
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

function responseBody(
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

export class NetworkLog {
  private readonly inFlight = new Map<string, InFlight>();
  private readonly completed = new Map<number, LogEntry>();
  private readonly pending = new Set<Promise<void>>();
  private nextSeq: number;
  private nextRelease: number;

  constructor(
    private readonly startedAtMs: number,
    private readonly fetchBody: BodyFetcher,
    private readonly onEntry: (entry: LogEntry) => void,
    startSeq: number = 0,
  ) {
    this.nextSeq = startSeq;
    this.nextRelease = startSeq;
  }

  handle(method: string, params: any, sessionId?: string): void {
    switch (method) {
      case "Network.requestWillBeSent":
        this.onRequestWillBeSent(params, sessionId);
        break;
      case "Network.responseReceived":
        this.onResponseReceived(params, sessionId);
        break;
      case "Network.loadingFinished":
        this.onLoadingFinished(params, sessionId);
        break;
      case "Network.loadingFailed":
        this.onLoadingFailed(params, sessionId);
        break;
    }
  }

  async finish(): Promise<void> {
    for (const [key, state] of [...this.inFlight]) {
      this.inFlight.delete(key);
      state.entry.incomplete = true;
      this.complete(state);
    }
    await Promise.all(this.pending);
  }

  private key(requestId: string, sessionId?: string): string {
    return `${sessionId ?? ""}\u0000${requestId}`;
  }

  private onRequestWillBeSent(params: any, sessionId?: string): void {
    const key = this.key(params.requestId, sessionId);

    const previous = this.inFlight.get(key);
    if (previous && params.redirectResponse) {
      this.inFlight.delete(key);
      this.applyResponse(previous, params.redirectResponse);
      previous.entry.durationMs = this.duration(previous, params.timestamp);
      this.complete(previous);
    }

    if (!config.capturedResourceTypes.includes(params.type)) return;

    const request = params.request;
    const reqHeaders: Record<string, string> = request.headers ?? {};
    const initiator = params.initiator ?? { type: "other" };
    const entry: LogEntry = {
      seq: this.nextSeq++,
      t: this.relativeTime(params.wallTime),
      method: request.method,
      url: redactUrl(request.url),
      resourceType: params.type,
      initiator: {
        type: initiator.type,
        ...(initiator.url !== undefined && { url: redactUrl(initiator.url) }),
        ...(initiator.lineNumber !== undefined && {
          lineNumber: initiator.lineNumber,
        }),
      },
      reqHeaders: redactHeaders(reqHeaders),
    };
    if (typeof request.postData === "string") {
      entry.reqBody = buildBody(
        headerValue(reqHeaders, "content-type"),
        request.postData,
        byteLength(request.postData),
      );
    }
    this.inFlight.set(key, {
      seq: entry.seq,
      startTimestamp: params.timestamp,
      entry,
    });
  }

  private onResponseReceived(params: any, sessionId?: string): void {
    const state = this.inFlight.get(this.key(params.requestId, sessionId));
    if (state) this.applyResponse(state, params.response);
  }

  private onLoadingFinished(params: any, sessionId?: string): void {
    const key = this.key(params.requestId, sessionId);
    const state = this.inFlight.get(key);
    if (!state) return;
    this.inFlight.delete(key);
    state.entry.durationMs = this.duration(state, params.timestamp);

    const task = this.fetchBody(params.requestId, sessionId).then(
      (fetched) => {
        try {
          state.entry.resBody = responseBody(fetched, state.resContentType);
        } catch (error: unknown) {
          // Keep the log streaming: emit this entry as unavailable.
          console.error(
            `[network-logger] response body handling failed for request ${params.requestId}: ${errorMessage(error)}`,
          );
          state.entry.resBody = `[unavailable: ${errorMessage(error)}]`;
          state.entry.incomplete = true;
        }
      },
      (error: unknown) => {
        state.entry.resBody = `[unavailable: ${errorMessage(error)}]`;
        state.entry.incomplete = true;
      },
    );
    const tracked = task.then(() => {
      this.pending.delete(tracked);
      this.complete(state);
    });
    this.pending.add(tracked);
  }

  private onLoadingFailed(params: any, sessionId?: string): void {
    const key = this.key(params.requestId, sessionId);
    const state = this.inFlight.get(key);
    if (!state) return;
    this.inFlight.delete(key);
    state.entry.durationMs = this.duration(state, params.timestamp);
    state.entry.incomplete = true;
    this.complete(state);
  }

  private applyResponse(state: InFlight, response: any): void {
    const headers: Record<string, string> = response.headers ?? {};
    state.entry.status = response.status;
    state.entry.resHeaders = redactHeaders(headers);
    state.resContentType =
      headerValue(headers, "content-type") ?? response.mimeType;
  }

  private duration(state: InFlight, endTimestamp: number): number {
    return Math.round((endTimestamp - state.startTimestamp) * 1000);
  }

  private relativeTime(wallTimeSeconds: number): string {
    const elapsedMs = Math.max(0, wallTimeSeconds * 1000 - this.startedAtMs);
    return `+${(elapsedMs / 1000).toFixed(1)}s`;
  }

  private complete(state: InFlight): void {
    this.completed.set(state.seq, state.entry);
    while (this.completed.has(this.nextRelease)) {
      const entry = this.completed.get(this.nextRelease)!;
      this.completed.delete(this.nextRelease);
      this.nextRelease++;
      this.onEntry(entry);
    }
  }
}
