import { buildBody, byteLength, decodedBody } from "./body";
import { config } from "./config";
import { ExtraInfoHeaders, type Headers } from "./extra-info";
import { redactHeaders, redactUrl } from "./redact";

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

// Network.getRequestPostData, for bodies too large to come inline.
export type PostDataFetcher = (
  requestId: string,
  sessionId?: string,
) => Promise<{ postData: string; base64Encoded?: boolean }>;

export type Fetchers = { responseBody: BodyFetcher; postData: PostDataFetcher };

type InFlight = {
  seq: number;
  hop: number;
  sessionId?: string;
  startTimestamp: number;
  entry: LogEntry;
  resContentType?: string;
  responseApplied: boolean;
  // Resolves (never rejects) once a fetched request body is in the entry.
  requestBody?: Promise<void>;
};

function headerValue(
  headers: Record<string, string>,
  name: string,
): string | undefined {
  const lower = name.toLowerCase();
  return Object.entries(headers).find(([k]) => k.toLowerCase() === lower)?.[1];
}

// Wire headers from ExtraInfo replace same-named (any case) parsed ones.
function mergeHeaders(
  redacted: Record<string, string>,
  extra: Headers,
): Record<string, string> {
  const names = new Set(Object.keys(extra).map((k) => k.toLowerCase()));
  const kept = Object.entries(redacted).filter(
    ([k]) => !names.has(k.toLowerCase()),
  );
  return { ...Object.fromEntries(kept), ...redactHeaders(extra) };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null && "message" in error) {
    return String((error as { message: unknown }).message);
  }
  return String(error);
}

function unavailable(reason: string): string {
  return `[unavailable: ${reason}]`;
}

export class NetworkLog {
  private readonly inFlight = new Map<string, InFlight>();
  // Finished on the wire, waiting for the response body fetch.
  private readonly fetching = new Map<string, InFlight>();
  private readonly completed = new Map<number, LogEntry>();
  private readonly pending = new Set<Promise<void>>();
  private readonly extraInfo = new ExtraInfoHeaders();
  private nextSeq: number;
  private nextRelease: number;

  constructor(
    private readonly startedAtMs: number,
    private readonly fetchers: Fetchers,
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
      case "Network.requestWillBeSentExtraInfo":
        this.onRequestExtraInfo(params, sessionId);
        break;
      case "Network.responseReceived":
        this.onResponseReceived(params, sessionId);
        break;
      case "Network.responseReceivedExtraInfo":
        this.onResponseExtraInfo(params, sessionId);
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
      this.abandon(state, "recording stopped");
    }
    this.extraInfo.clear();
    await Promise.all(this.pending);
  }

  // A child target went away: its requests will get no more events, and
  // left open they would hold back every later entry.
  flushSession(sessionId: string): void {
    for (const [key, state] of [...this.inFlight]) {
      if (state.sessionId !== sessionId) continue;
      this.inFlight.delete(key);
      this.abandon(state, "target detached");
    }
    const prefix = `${sessionId}\u0000`;
    this.extraInfo.forgetWhere((key) => key.startsWith(prefix));
  }

  private key(requestId: string, sessionId?: string): string {
    return `${sessionId ?? ""}\u0000${requestId}`;
  }

  private live(key: string): InFlight | undefined {
    return this.inFlight.get(key) ?? this.fetching.get(key);
  }

  private onRequestWillBeSent(params: any, sessionId?: string): void {
    const key = this.key(params.requestId, sessionId);

    const previous = this.inFlight.get(key);
    if (previous && params.redirectResponse) {
      this.inFlight.delete(key);
      this.applyResponse(key, previous, params.redirectResponse);
      previous.entry.durationMs = this.duration(previous, params.timestamp);
      this.settle(previous);
    }

    const hop = this.extraInfo.nextHop(key);
    const early = this.extraInfo.takeRequest(key, hop);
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
    if (early !== undefined) {
      entry.reqHeaders = mergeHeaders(entry.reqHeaders, early);
    }
    const state: InFlight = {
      seq: entry.seq,
      hop,
      ...(sessionId !== undefined && { sessionId }),
      startTimestamp: params.timestamp,
      entry,
      responseApplied: false,
    };
    const contentType = headerValue(reqHeaders, "content-type");
    if (typeof request.postData === "string") {
      entry.reqBody = buildBody(
        contentType,
        request.postData,
        byteLength(request.postData),
      );
    } else if (request.hasPostData === true) {
      // Too large (or not text) to come inline with the event.
      state.requestBody = this.fetchRequestBody(
        state,
        params.requestId,
        contentType,
      );
    }
    this.inFlight.set(key, state);
  }

  private fetchRequestBody(
    state: InFlight,
    requestId: string,
    contentType: string | undefined,
  ): Promise<void> {
    return this.fetchers.postData(requestId, state.sessionId).then(
      (fetched) => {
        try {
          state.entry.reqBody = decodedBody(
            {
              body: fetched.postData,
              base64Encoded: fetched.base64Encoded === true,
            },
            contentType,
          );
        } catch (error: unknown) {
          console.error(
            `[network-logger] request body handling failed for request ${requestId}: ${errorMessage(error)}`,
          );
          state.entry.reqBody = unavailable(errorMessage(error));
          state.entry.incomplete = true;
        }
      },
      (error: unknown) => {
        state.entry.reqBody = unavailable(errorMessage(error));
        state.entry.incomplete = true;
      },
    );
  }

  private onRequestExtraInfo(params: any, sessionId?: string): void {
    const key = this.key(params.requestId, sessionId);
    const headers: Headers = params.headers ?? {};
    const live = this.live(key);
    if (this.extraInfo.request(key, headers, live) && live !== undefined) {
      live.entry.reqHeaders = mergeHeaders(live.entry.reqHeaders, headers);
    }
  }

  private onResponseExtraInfo(params: any, sessionId?: string): void {
    const key = this.key(params.requestId, sessionId);
    const headers: Headers = params.headers ?? {};
    const live = this.live(key);
    if (this.extraInfo.response(key, headers, live) && live !== undefined) {
      live.entry.resHeaders = mergeHeaders(
        live.entry.resHeaders ?? {},
        headers,
      );
    }
  }

  private onResponseReceived(params: any, sessionId?: string): void {
    const key = this.key(params.requestId, sessionId);
    const state = this.inFlight.get(key);
    if (state) this.applyResponse(key, state, params.response);
  }

  private onLoadingFinished(params: any, sessionId?: string): void {
    const key = this.key(params.requestId, sessionId);
    const state = this.inFlight.get(key);
    if (!state) {
      this.extraInfo.forget(key);
      return;
    }
    this.inFlight.delete(key);
    this.fetching.set(key, state);
    state.entry.durationMs = this.duration(state, params.timestamp);

    const body = this.fetchers.responseBody(params.requestId, sessionId).then(
      (fetched) => {
        try {
          state.entry.resBody = decodedBody(fetched, state.resContentType);
        } catch (error: unknown) {
          // Keep the log streaming: emit this entry as unavailable.
          console.error(
            `[network-logger] response body handling failed for request ${params.requestId}: ${errorMessage(error)}`,
          );
          state.entry.resBody = unavailable(errorMessage(error));
          state.entry.incomplete = true;
        }
      },
      (error: unknown) => {
        state.entry.resBody = unavailable(errorMessage(error));
        state.entry.incomplete = true;
      },
    );
    const done = body.then(() => {
      this.fetching.delete(key);
      this.extraInfo.forget(key);
    });
    this.settle(state, done);
  }

  private onLoadingFailed(params: any, sessionId?: string): void {
    const key = this.key(params.requestId, sessionId);
    this.extraInfo.forget(key);
    const state = this.inFlight.get(key);
    if (!state) return;
    this.inFlight.delete(key);
    state.entry.durationMs = this.duration(state, params.timestamp);
    const reason =
      params.canceled === true
        ? "request canceled"
        : (params.errorText ?? "loading failed");
    this.abandon(state, reason);
  }

  // Emits an entry that will get no response body.
  private abandon(state: InFlight, reason: string): void {
    state.entry.incomplete = true;
    if (state.entry.resBody === undefined) {
      state.entry.resBody = unavailable(reason);
    }
    this.settle(state);
  }

  private applyResponse(key: string, state: InFlight, response: any): void {
    const headers: Record<string, string> = response.headers ?? {};
    state.entry.status = response.status;
    state.entry.resHeaders = redactHeaders(headers);
    const early = this.extraInfo.takeResponse(key, state.hop);
    if (early !== undefined) {
      state.entry.resHeaders = mergeHeaders(state.entry.resHeaders, early);
    }
    state.responseApplied = true;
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

  // Completes the entry once its request body fetch and `task` are done.
  private settle(state: InFlight, task?: Promise<void>): void {
    const waits = [state.requestBody, task].filter(
      (p): p is Promise<void> => p !== undefined,
    );
    if (waits.length === 0) {
      this.complete(state);
      return;
    }
    const tracked = Promise.all(waits).then(() => {
      this.pending.delete(tracked);
      this.complete(state);
    });
    this.pending.add(tracked);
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
