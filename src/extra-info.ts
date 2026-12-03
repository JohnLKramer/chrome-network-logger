// Matches Network.requestWillBeSentExtraInfo and
// Network.responseReceivedExtraInfo to the redirect hop they belong to.
// Chrome sends the wire headers (Cookie, Set-Cookie) only in these events,
// which can arrive before or after the matching requestWillBeSent and
// responseReceived. Each hop of a request id gets one of each, in order,
// so the n-th ExtraInfo of a kind belongs to the n-th hop.
//
// Only the `headers` field is ever kept; headersText, associatedCookies
// and blockedCookies carry raw cookie values and are never read.

export type Headers = Record<string, string>;

type Hops = {
  sent: number;
  requestExtras: number;
  responseExtras: number;
  early: { request: Map<number, Headers>; response: Map<number, Headers> };
};

// The open entry for a key: its hop, and whether its response has been
// applied (response headers can only be merged after that).
export type LiveHop = { hop: number; responseApplied: boolean };

export class ExtraInfoHeaders {
  private readonly byKey = new Map<string, Hops>();

  private hops(key: string): Hops {
    let hops = this.byKey.get(key);
    if (hops === undefined) {
      hops = {
        sent: 0,
        requestExtras: 0,
        responseExtras: 0,
        early: { request: new Map(), response: new Map() },
      };
      this.byKey.set(key, hops);
    }
    return hops;
  }

  // Call on each requestWillBeSent; returns the new hop's index.
  nextHop(key: string): number {
    return this.hops(key).sent++;
  }

  // Request headers that arrived before their requestWillBeSent.
  takeRequest(key: string, hop: number): Headers | undefined {
    return this.take(key, hop, "request");
  }

  // Response headers that arrived before their response.
  takeResponse(key: string, hop: number): Headers | undefined {
    return this.take(key, hop, "response");
  }

  // Returns true when the caller should merge the headers into `live` now;
  // otherwise they are held for a hop not yet seen, or dropped when their
  // hop's entry was already emitted.
  request(key: string, headers: Headers, live?: LiveHop): boolean {
    const hops = this.hops(key);
    const hop = hops.requestExtras++;
    if (live?.hop === hop) return true;
    if (hop >= hops.sent) hops.early.request.set(hop, headers);
    return false;
  }

  response(key: string, headers: Headers, live?: LiveHop): boolean {
    const hops = this.hops(key);
    const hop = hops.responseExtras++;
    if (live?.hop === hop && live.responseApplied) return true;
    if (live?.hop === hop || hop >= hops.sent) {
      hops.early.response.set(hop, headers);
    }
    return false;
  }

  // Call once a request id has finished for good.
  forget(key: string): void {
    this.byKey.delete(key);
  }

  forgetWhere(matches: (key: string) => boolean): void {
    for (const key of [...this.byKey.keys()]) {
      if (matches(key)) this.byKey.delete(key);
    }
  }

  clear(): void {
    this.byKey.clear();
  }

  private take(
    key: string,
    hop: number,
    kind: "request" | "response",
  ): Headers | undefined {
    const early = this.byKey.get(key)?.early[kind];
    const headers = early?.get(hop);
    early?.delete(hop);
    return headers;
  }
}
