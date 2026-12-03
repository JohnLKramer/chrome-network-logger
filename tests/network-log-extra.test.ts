import { describe, expect, it, vi } from "vitest";
import {
  NetworkLog,
  type BodyFetcher,
  type LogEntry,
  type PostDataFetcher,
} from "../src/network-log";

const START_MS = 1_000_000;

function setup(
  options: { fetchBody?: BodyFetcher; fetchPostData?: PostDataFetcher } = {},
) {
  const entries: LogEntry[] = [];
  const log = new NetworkLog(
    START_MS,
    {
      responseBody:
        options.fetchBody ??
        (async () => ({ body: '{"ok":true}', base64Encoded: false })),
      postData:
        options.fetchPostData ??
        (async () => {
          throw new Error("no post data in this test");
        }),
    },
    (entry) => entries.push(entry),
  );
  return { log, entries };
}

function sent(
  requestId: string,
  url = "https://example.com/api",
  extra: Record<string, unknown> = {},
  request: Record<string, unknown> = {},
) {
  return {
    requestId,
    timestamp: 100,
    wallTime: START_MS / 1000 + 1,
    type: "Fetch",
    initiator: { type: "script" },
    request: {
      url,
      method: "GET",
      headers: { Accept: "application/json" },
      ...request,
    },
    ...extra,
  };
}

function received(requestId: string, status = 200) {
  return {
    requestId,
    timestamp: 100.1,
    type: "Fetch",
    response: {
      status,
      headers: { "Content-Type": "application/json" },
      mimeType: "application/json",
    },
  };
}

const COOKIE = "sid=SECRET_SESSION_VALUE; theme=dark";
const SET_COOKIE = "sid=SECRET_SET_VALUE; HttpOnly\nother=SECRET_OTHER";

function requestExtra(requestId: string, cookie = COOKIE) {
  return {
    requestId,
    headers: { cookie, "x-wire-only": "1" },
    associatedCookies: [
      {
        cookie: { name: "sid", value: "SECRET_ASSOCIATED" },
        blockedReasons: [],
      },
    ],
  };
}

function responseExtra(requestId: string) {
  return {
    requestId,
    statusCode: 200,
    headers: { "set-cookie": SET_COOKIE, "content-type": "application/json" },
    headersText: "HTTP/1.1 200 OK\r\nSet-Cookie: sid=SECRET_HEADERS_TEXT\r\n",
    blockedCookies: [
      { cookieLine: "x=SECRET_BLOCKED", blockedReasons: ["SameSiteLax"] },
    ],
  };
}

function expectNoSecrets(entries: LogEntry[]): void {
  expect(JSON.stringify(entries)).not.toMatch(/SECRET/);
}

describe("NetworkLog ExtraInfo headers", () => {
  it("merges a Cookie header from requestWillBeSentExtraInfo arriving after the request, redacted", async () => {
    const { log, entries } = setup();
    log.handle("Network.requestWillBeSent", sent("1"));
    log.handle("Network.requestWillBeSentExtraInfo", requestExtra("1"));
    log.handle("Network.responseReceived", received("1"));
    log.handle("Network.loadingFinished", { requestId: "1", timestamp: 101 });
    await log.finish();

    expect(entries[0]!.reqHeaders).toEqual({
      Accept: "application/json",
      cookie: "[REDACTED]",
      "x-wire-only": "1",
    });
    expectNoSecrets(entries);
  });

  it("merges a Cookie header from requestWillBeSentExtraInfo arriving before the request", async () => {
    const { log, entries } = setup();
    log.handle("Network.requestWillBeSentExtraInfo", requestExtra("1"));
    log.handle("Network.requestWillBeSent", sent("1"));
    await log.finish();

    expect(entries[0]!.reqHeaders.cookie).toBe("[REDACTED]");
    expectNoSecrets(entries);
  });

  it("merges Set-Cookie from responseReceivedExtraInfo arriving after the response, redacted, without headersText or blockedCookies", async () => {
    const { log, entries } = setup();
    log.handle("Network.requestWillBeSent", sent("1"));
    log.handle("Network.responseReceived", received("1"));
    log.handle("Network.responseReceivedExtraInfo", responseExtra("1"));
    log.handle("Network.loadingFinished", { requestId: "1", timestamp: 101 });
    await log.finish();

    // The wire's "content-type" replaces the parsed "Content-Type".
    expect(entries[0]!.resHeaders).toEqual({
      "set-cookie": "[REDACTED]",
      "content-type": "application/json",
    });
    expectNoSecrets(entries);
  });

  it("merges Set-Cookie from responseReceivedExtraInfo arriving before the response", async () => {
    const { log, entries } = setup();
    log.handle("Network.requestWillBeSent", sent("1"));
    log.handle("Network.responseReceivedExtraInfo", responseExtra("1"));
    log.handle("Network.responseReceived", received("1"));
    log.handle("Network.loadingFinished", { requestId: "1", timestamp: 101 });
    await log.finish();

    expect(entries[0]!.resHeaders!["set-cookie"]).toBe("[REDACTED]");
    expectNoSecrets(entries);
  });

  it("merges Set-Cookie arriving after loadingFinished while the body is still being fetched", async () => {
    let release!: () => void;
    const { log, entries } = setup({
      fetchBody: () =>
        new Promise((resolve) => {
          release = () => resolve({ body: "{}", base64Encoded: false });
        }),
    });
    log.handle("Network.requestWillBeSent", sent("1"));
    log.handle("Network.responseReceived", received("1"));
    log.handle("Network.loadingFinished", { requestId: "1", timestamp: 101 });
    log.handle("Network.responseReceivedExtraInfo", responseExtra("1"));
    release();
    await log.finish();

    expect(entries[0]!.resHeaders!["set-cookie"]).toBe("[REDACTED]");
  });

  it("gives each redirect hop its own ExtraInfo headers", async () => {
    const { log, entries } = setup();
    log.handle("Network.requestWillBeSent", sent("1", "https://a.example/1"));
    log.handle("Network.requestWillBeSentExtraInfo", {
      requestId: "1",
      headers: { "x-hop": "first" },
    });
    log.handle("Network.responseReceivedExtraInfo", {
      requestId: "1",
      headers: { "x-res-hop": "first", "set-cookie": "a=SECRET_1" },
    });
    // The second hop's request headers arrive before its requestWillBeSent.
    log.handle("Network.requestWillBeSentExtraInfo", {
      requestId: "1",
      headers: { "x-hop": "second", cookie: "a=SECRET_2" },
    });
    log.handle(
      "Network.requestWillBeSent",
      sent("1", "https://a.example/2", {
        redirectResponse: { status: 302, headers: { Location: "/2" } },
      }),
    );
    log.handle("Network.responseReceived", received("1"));
    log.handle("Network.loadingFinished", { requestId: "1", timestamp: 101 });
    await log.finish();

    expect(entries.map((e) => e.reqHeaders["x-hop"])).toEqual([
      "first",
      "second",
    ]);
    expect(entries[0]!.resHeaders).toMatchObject({
      Location: "/2",
      "x-res-hop": "first",
      "set-cookie": "[REDACTED]",
    });
    expect(entries[1]!.reqHeaders.cookie).toBe("[REDACTED]");
    expect(entries[1]!.resHeaders!["x-res-hop"]).toBeUndefined();
    expectNoSecrets(entries);
  });

  it("keeps ExtraInfo of a child session apart from the same request id at top level", async () => {
    const { log, entries } = setup();
    log.handle("Network.requestWillBeSent", sent("1", "https://top.example/"));
    log.handle(
      "Network.requestWillBeSent",
      sent("1", "https://child.example/"),
      "child-1",
    );
    log.handle(
      "Network.requestWillBeSentExtraInfo",
      { requestId: "1", headers: { "x-from": "child" } },
      "child-1",
    );
    await log.finish();

    expect(entries.map((e) => e.reqHeaders["x-from"])).toEqual([
      undefined,
      "child",
    ]);
  });
});

describe("NetworkLog request bodies not sent inline", () => {
  it("fetches the body with getRequestPostData when hasPostData is true and postData is missing", async () => {
    const fetchPostData = vi.fn(async () => ({
      postData: '{"user":"a","password":"hunter2"}',
    }));
    const { log, entries } = setup({ fetchPostData });
    log.handle(
      "Network.requestWillBeSent",
      sent(
        "1",
        undefined,
        {},
        {
          method: "POST",
          hasPostData: true,
          headers: { "Content-Type": "application/json" },
        },
      ),
    );
    log.handle("Network.responseReceived", received("1"));
    log.handle("Network.loadingFinished", { requestId: "1", timestamp: 101 });
    await log.finish();

    expect(fetchPostData).toHaveBeenCalledWith("1", undefined);
    expect(entries[0]!.reqBody).toEqual({ user: "a", password: "[REDACTED]" });
    expect(entries[0]!.incomplete).toBeUndefined();
  });

  it("decodes a base64 post body", async () => {
    const { log, entries } = setup({
      fetchPostData: async () => ({
        postData: btoa("a=1&token=abc"),
        base64Encoded: true,
      }),
    });
    log.handle(
      "Network.requestWillBeSent",
      sent(
        "1",
        undefined,
        {},
        {
          method: "POST",
          hasPostData: true,
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
        },
      ),
    );
    await log.finish();
    expect(entries[0]!.reqBody).toBe("a=1&token=[REDACTED]");
  });

  it('marks the body "[unavailable: <reason>]" and the entry incomplete when it cannot be fetched', async () => {
    const { log, entries } = setup({
      fetchPostData: async () => {
        throw new Error("No post data available for the request");
      },
    });
    log.handle(
      "Network.requestWillBeSent",
      sent("1", undefined, {}, { method: "POST", hasPostData: true }),
    );
    log.handle("Network.responseReceived", received("1"));
    log.handle("Network.loadingFinished", { requestId: "1", timestamp: 101 });
    await log.finish();

    expect(entries[0]!.reqBody).toBe(
      "[unavailable: No post data available for the request]",
    );
    expect(entries[0]!.incomplete).toBe(true);
    expect(entries[0]!.resBody).toEqual({ ok: true });
  });
});

describe("NetworkLog unavailable response bodies", () => {
  it("loadingFailed records the CDP errorText as the reason", async () => {
    const { log, entries } = setup();
    log.handle("Network.requestWillBeSent", sent("1"));
    log.handle("Network.loadingFailed", {
      requestId: "1",
      timestamp: 101,
      errorText: "net::ERR_CONNECTION_REFUSED",
    });
    await log.finish();
    expect(entries[0]).toMatchObject({
      resBody: "[unavailable: net::ERR_CONNECTION_REFUSED]",
      incomplete: true,
    });
  });

  it("a canceled request is recorded as request canceled", async () => {
    const { log, entries } = setup();
    log.handle("Network.requestWillBeSent", sent("1"));
    log.handle("Network.loadingFailed", {
      requestId: "1",
      timestamp: 101,
      errorText: "net::ERR_ABORTED",
      canceled: true,
    });
    await log.finish();
    expect(entries[0]!.resBody).toBe("[unavailable: request canceled]");
  });

  it("requests in flight at finish are recorded as recording stopped", async () => {
    const { log, entries } = setup();
    log.handle("Network.requestWillBeSent", sent("1"));
    await log.finish();
    expect(entries[0]).toMatchObject({
      resBody: "[unavailable: recording stopped]",
      incomplete: true,
    });
  });
});

describe("NetworkLog.flushSession", () => {
  it("emits a detached session's in-flight requests as incomplete so later entries are not held back", () => {
    const { log, entries } = setup();
    log.handle(
      "Network.requestWillBeSent",
      sent("1", "https://frame.example/"),
      "child-1",
    );
    log.handle("Network.requestWillBeSent", sent("2", "https://top.example/"));
    log.handle("Network.loadingFailed", {
      requestId: "2",
      timestamp: 101,
      errorText: "net::ERR_FAILED",
    });
    expect(entries).toEqual([]);

    log.flushSession("child-1");

    expect(entries.map((e) => [e.url, e.resBody, e.incomplete])).toEqual([
      ["https://frame.example/", "[unavailable: target detached]", true],
      ["https://top.example/", "[unavailable: net::ERR_FAILED]", true],
    ]);
  });
});
