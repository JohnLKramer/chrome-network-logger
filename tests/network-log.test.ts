import { describe, expect, it, vi } from "vitest";
import { config } from "../src/config";
import {
  NetworkLog,
  type BodyFetcher,
  type LogEntry,
} from "../src/network-log";

const START_MS = 1_000_000;

function setup(
  fetchBody: BodyFetcher = async () => ({ body: "", base64Encoded: false }),
  startSeq?: number,
) {
  const entries: LogEntry[] = [];
  const log = new NetworkLog(
    START_MS,
    {
      responseBody: fetchBody,
      postData: async () => {
        throw new Error("no post data in this test");
      },
    },
    (entry) => entries.push(entry),
    startSeq,
  );
  return { log, entries };
}

function willBeSent(
  requestId: string,
  overrides: Record<string, unknown> = {},
  request: Record<string, unknown> = {},
) {
  return {
    requestId,
    timestamp: 100,
    wallTime: START_MS / 1000 + 3.2,
    type: "Fetch",
    initiator: { type: "script" },
    request: {
      url: "https://example.com/api",
      method: "POST",
      headers: { "Content-Type": "application/json" },
      ...request,
    },
    ...overrides,
  };
}

function responseReceived(
  requestId: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    requestId,
    timestamp: 100.1,
    type: "Fetch",
    response: {
      status: 200,
      headers: { "Content-Type": "application/json" },
      mimeType: "application/json",
    },
    ...overrides,
  };
}

function finished(requestId: string, timestamp = 100.25) {
  return { requestId, timestamp };
}

describe("NetworkLog", () => {
  it("emits one entry with redacted headers, parsed request body and parsed response body for a fetch POST", async () => {
    const fetchBody = vi.fn(async () => ({
      body: '{"ok":true,"token":"abc"}',
      base64Encoded: false,
    }));
    const { log, entries } = setup(fetchBody);

    log.handle(
      "Network.requestWillBeSent",
      willBeSent(
        "1",
        {},
        {
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer abc.def",
          },
          postData: '{"name":"a","password":"hunter2"}',
        },
      ),
    );
    log.handle("Network.responseReceived", responseReceived("1"));
    log.handle("Network.loadingFinished", finished("1"));
    await log.finish();

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      seq: 0,
      method: "POST",
      url: "https://example.com/api",
      resourceType: "Fetch",
      initiator: { type: "script" },
      reqHeaders: {
        "Content-Type": "application/json",
        Authorization: "[REDACTED:bearer]",
      },
      reqBody: { name: "a", password: "[REDACTED]" },
      status: 200,
      resBody: { ok: true, token: "[REDACTED]" },
    });
    expect(entries[0]!.incomplete).toBeUndefined();
    expect(fetchBody).toHaveBeenCalledWith("1", undefined);
  });

  it("skips requests whose resource type is not XHR, Fetch or Document", async () => {
    const { log, entries } = setup();
    log.handle("Network.requestWillBeSent", willBeSent("1", { type: "Image" }));
    log.handle(
      "Network.responseReceived",
      responseReceived("1", { type: "Image" }),
    );
    log.handle("Network.loadingFinished", finished("1"));
    await log.finish();
    expect(entries).toEqual([]);
  });

  it("logs each redirect hop as its own entry", async () => {
    const { log, entries } = setup(async () => ({
      body: "done",
      base64Encoded: false,
    }));
    log.handle(
      "Network.requestWillBeSent",
      willBeSent(
        "1",
        { type: "Document" },
        { url: "https://example.com/a", method: "GET" },
      ),
    );
    log.handle(
      "Network.requestWillBeSent",
      willBeSent(
        "1",
        {
          type: "Document",
          timestamp: 100.05,
          redirectResponse: {
            status: 302,
            headers: { Location: "https://example.com/b" },
          },
        },
        { url: "https://example.com/b", method: "GET" },
      ),
    );
    log.handle(
      "Network.responseReceived",
      responseReceived("1", {
        timestamp: 100.1,
        response: {
          status: 200,
          headers: { "Content-Type": "text/html" },
          mimeType: "text/html",
        },
      }),
    );
    log.handle("Network.loadingFinished", finished("1"));
    await log.finish();

    expect(entries.map((e) => [e.seq, e.url, e.status])).toEqual([
      [0, "https://example.com/a", 302],
      [1, "https://example.com/b", 200],
    ]);
    expect(entries[0]!.resHeaders).toEqual({
      Location: "https://example.com/b",
    });
    expect(entries[0]!.durationMs).toBe(50);
    expect(entries[1]!.resBody).toBe("done");
  });

  it("seq increases in order of request start even when responses finish out of order", async () => {
    const { log, entries } = setup();
    log.handle(
      "Network.requestWillBeSent",
      willBeSent("1", {}, { url: "https://example.com/first" }),
    );
    log.handle(
      "Network.requestWillBeSent",
      willBeSent("2", {}, { url: "https://example.com/second" }),
    );
    log.handle("Network.responseReceived", responseReceived("2"));
    log.handle("Network.loadingFinished", finished("2"));
    await Promise.resolve();
    await Promise.resolve();
    expect(entries).toEqual([]);

    log.handle("Network.responseReceived", responseReceived("1"));
    log.handle("Network.loadingFinished", finished("1"));
    await log.finish();

    expect(entries.map((e) => [e.seq, e.url])).toEqual([
      [0, "https://example.com/first"],
      [1, "https://example.com/second"],
    ]);
  });

  it('t is "+3.2s" style relative to startedAtMs; durationMs from CDP timestamps', async () => {
    const { log, entries } = setup();
    log.handle("Network.requestWillBeSent", willBeSent("1"));
    log.handle("Network.responseReceived", responseReceived("1"));
    log.handle("Network.loadingFinished", finished("1", 100.25));
    await log.finish();
    expect(entries[0]!.t).toBe("+3.2s");
    expect(entries[0]!.durationMs).toBe(250);
  });

  it('binary response (base64Encoded body, non-text content type) is logged as "[binary, N bytes]"', async () => {
    const bytes = String.fromCharCode(1, 2, 3, 4, 5);
    const { log, entries } = setup(async () => ({
      body: btoa(bytes),
      base64Encoded: true,
    }));
    log.handle("Network.requestWillBeSent", willBeSent("1"));
    log.handle(
      "Network.responseReceived",
      responseReceived("1", {
        response: {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
          mimeType: "application/octet-stream",
        },
      }),
    );
    log.handle("Network.loadingFinished", finished("1"));
    await log.finish();
    expect(entries[0]!.resBody).toBe("[binary, 5 bytes]");
  });

  it("body over config.maxBodyBytes is truncated and the string ends with a marker containing the original byte count", async () => {
    const big = "x".repeat(config.maxBodyBytes + 500);
    const { log, entries } = setup(async () => ({
      body: big,
      base64Encoded: false,
    }));
    log.handle("Network.requestWillBeSent", willBeSent("1"));
    log.handle(
      "Network.responseReceived",
      responseReceived("1", {
        response: {
          status: 200,
          headers: { "Content-Type": "text/plain" },
          mimeType: "text/plain",
        },
      }),
    );
    log.handle("Network.loadingFinished", finished("1"));
    await log.finish();
    const body = entries[0]!.resBody as string;
    expect(typeof body).toBe("string");
    expect(body.length).toBeLessThan(big.length);
    expect(body.endsWith(String(config.maxBodyBytes + 500) + " bytes]")).toBe(
      true,
    );
  });

  it("caps bodies in UTF-8 bytes, so multi-byte text is cut to at most maxBodyBytes", async () => {
    const big = "漢".repeat(200_000);
    const { log, entries } = setup(async () => ({
      body: big,
      base64Encoded: false,
    }));
    log.handle("Network.requestWillBeSent", willBeSent("1"));
    log.handle(
      "Network.responseReceived",
      responseReceived("1", {
        response: {
          status: 200,
          headers: { "Content-Type": "text/plain" },
          mimeType: "text/plain",
        },
      }),
    );
    log.handle("Network.loadingFinished", finished("1"));
    await log.finish();
    const body = entries[0]!.resBody as string;
    const marker = "...[truncated, original 600000 bytes]";
    expect(body.endsWith(marker)).toBe(true);
    const kept = body.slice(0, -marker.length);
    expect(new TextEncoder().encode(kept).length).toBeLessThanOrEqual(
      config.maxBodyBytes,
    );
    expect(kept).toBe("漢".repeat(Math.floor(config.maxBodyBytes / 3)));
  });

  it('fetchBody rejection yields resBody "[unavailable: <message>]" and incomplete true', async () => {
    const { log, entries } = setup(async () => {
      throw new Error("No resource with given identifier");
    });
    log.handle("Network.requestWillBeSent", willBeSent("1"));
    log.handle("Network.responseReceived", responseReceived("1"));
    log.handle("Network.loadingFinished", finished("1"));
    await log.finish();
    expect(entries[0]!.resBody).toBe(
      "[unavailable: No resource with given identifier]",
    );
    expect(entries[0]!.incomplete).toBe(true);
  });

  it("redacts query secrets in a redirect Location header", async () => {
    const { log, entries } = setup();
    log.handle("Network.requestWillBeSent", willBeSent("1"));
    log.handle(
      "Network.requestWillBeSent",
      willBeSent("1", {
        timestamp: 100.05,
        redirectResponse: {
          status: 302,
          headers: { Location: "https://example.com/b?access_token=opaque" },
        },
      }),
    );
    await log.finish();
    expect(entries[0]!.resHeaders).toEqual({
      Location: "https://example.com/b?access_token=[REDACTED]",
    });
  });

  it("a body handling exception is logged, emitted as unavailable, and does not block later entries", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchBody: BodyFetcher = async (requestId) =>
      requestId === "1"
        ? { body: "!!!not base64!!!", base64Encoded: true }
        : { body: '{"ok":true}', base64Encoded: false };
    const { log, entries } = setup(fetchBody);
    log.handle("Network.requestWillBeSent", willBeSent("1"));
    log.handle("Network.requestWillBeSent", willBeSent("2"));
    log.handle("Network.responseReceived", responseReceived("1"));
    log.handle("Network.responseReceived", responseReceived("2"));
    log.handle("Network.loadingFinished", finished("1"));
    log.handle("Network.loadingFinished", finished("2"));
    await expect(log.finish()).resolves.toBeUndefined();

    expect(entries.map((e) => e.seq)).toEqual([0, 1]);
    expect(entries[0]!.resBody).toMatch(/^\[unavailable: .+\]$/);
    expect(entries[0]!.incomplete).toBe(true);
    expect(entries[1]!.resBody).toEqual({ ok: true });
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0]![0])).toContain("1");
    errorSpy.mockRestore();
  });

  it("loadingFailed yields an entry with incomplete true and no status", async () => {
    const { log, entries } = setup();
    log.handle("Network.requestWillBeSent", willBeSent("1"));
    log.handle("Network.loadingFailed", {
      requestId: "1",
      timestamp: 100.3,
      errorText: "net::ERR_FAILED",
    });
    await log.finish();
    expect(entries).toHaveLength(1);
    expect(entries[0]!.incomplete).toBe(true);
    expect(entries[0]!.status).toBeUndefined();
    expect(entries[0]!.durationMs).toBe(300);
  });

  it("finish() emits in-flight requests with incomplete true", async () => {
    const { log, entries } = setup();
    log.handle("Network.requestWillBeSent", willBeSent("1"));
    await log.finish();
    expect(entries).toHaveLength(1);
    expect(entries[0]!.incomplete).toBe(true);
    expect(entries[0]!.seq).toBe(0);
  });

  it("events from a child session id are included", async () => {
    const fetchBody = vi.fn(async () => ({
      body: '{"a":1}',
      base64Encoded: false,
    }));
    const { log, entries } = setup(fetchBody);
    log.handle("Network.requestWillBeSent", willBeSent("1"), "child-1");
    log.handle("Network.requestWillBeSent", willBeSent("1"));
    log.handle("Network.responseReceived", responseReceived("1"), "child-1");
    log.handle("Network.loadingFinished", finished("1"), "child-1");
    await log.finish();

    expect(fetchBody).toHaveBeenCalledWith("1", "child-1");
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      seq: 0,
      status: 200,
      resBody: { a: 1 },
    });
    expect(entries[1]).toMatchObject({ seq: 1, incomplete: true });
  });

  it("initiator url is run through redactUrl", async () => {
    const { log, entries } = setup();
    log.handle(
      "Network.requestWillBeSent",
      willBeSent("1", {
        initiator: {
          type: "script",
          url: "https://example.com/app.js?token=secret123&x=1",
        },
      }),
    );
    await log.finish();
    expect(entries[0]!.initiator.url).toBe(
      "https://example.com/app.js?token=[REDACTED]&x=1",
    );
  });

  it("seq numbering starts at startSeq", async () => {
    const { log, entries } = setup(undefined, 5);
    log.handle("Network.requestWillBeSent", willBeSent("1"));
    log.handle("Network.requestWillBeSent", willBeSent("2"));
    await log.finish();
    expect(entries.map((e) => e.seq)).toEqual([5, 6]);
  });
});
