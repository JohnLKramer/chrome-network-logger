import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LogEntry } from "../src/network-log";
import { MAX_PART_BYTES, resolveSessionFolder, writeLog } from "../src/writer";

type FakeItem = { filename: string };
type DownloadOptions = {
  url: string;
  filename: string;
  conflictAction: string;
};

let existing: FakeItem[];
let downloads: DownloadOptions[];
let searchQueries: { filenameRegex?: string }[];
let lastError: { message: string } | undefined;
let failDownloadWith: string | undefined;
let outcome: { state: "complete" | "interrupted"; error?: string };
let outcomeTiming: "after-listener" | "before-listener";
let listeners: ((d: unknown) => void)[];
let nextId: number;
let states: Map<number, { state: string; error?: string }>;

function installFakeChrome(): void {
  const fake = {
    runtime: {
      get lastError() {
        return lastError;
      },
    },
    downloads: {
      onChanged: {
        addListener: (l: (d: unknown) => void) => listeners.push(l),
        removeListener: (l: (d: unknown) => void) => {
          listeners = listeners.filter((x) => x !== l);
        },
      },
      search(
        query: { filenameRegex?: string; id?: number },
        cb: (items: unknown[]) => void,
      ) {
        if (query.id !== undefined) {
          const st = states.get(query.id);
          cb(st === undefined ? [] : [{ id: query.id, ...st }]);
          return;
        }
        searchQueries.push(query);
        const re = new RegExp(query.filenameRegex ?? "");
        cb(existing.filter((i) => re.test(i.filename)));
      },
      download(options: DownloadOptions, cb: (id: number | undefined) => void) {
        downloads.push(options);
        if (failDownloadWith !== undefined) {
          lastError = { message: failDownloadWith };
          cb(undefined);
          lastError = undefined;
        } else {
          const id = nextId++;
          if (outcomeTiming === "before-listener") {
            states.set(id, { state: outcome.state, error: outcome.error });
          } else {
            states.set(id, { state: "in_progress" });
            queueMicrotask(() => {
              states.set(id, { state: outcome.state, error: outcome.error });
              for (const l of [...listeners]) {
                l({
                  id,
                  state: { current: outcome.state },
                  ...(outcome.error
                    ? { error: { current: outcome.error } }
                    : {}),
                });
              }
            });
          }
          cb(id);
        }
      },
    },
  };
  (globalThis as unknown as { chrome: unknown }).chrome = fake;
}

beforeEach(() => {
  existing = [];
  downloads = [];
  searchQueries = [];
  lastError = undefined;
  failDownloadWith = undefined;
  outcome = { state: "complete" };
  outcomeTiming = "after-listener";
  listeners = [];
  nextId = 1;
  states = new Map();
  installFakeChrome();
});

afterEach(() => {
  delete (globalThis as unknown as { chrome?: unknown }).chrome;
});

function entry(n: number): LogEntry {
  return { n, note: "héllo ✓" } as unknown as LogEntry;
}

function decodeDataUrl(url: string): string {
  const prefix = "data:application/x-ndjson;base64,";
  expect(url.startsWith(prefix)).toBe(true);
  return new TextDecoder().decode(
    Uint8Array.from(atob(url.slice(prefix.length)), (c) => c.charCodeAt(0)),
  );
}

describe("resolveSessionFolder", () => {
  it('returns "orders-2" when a prior download is under network-logs/orders/', async () => {
    existing = [
      { filename: "/Users/me/Downloads/network-logs/orders/a.jsonl" },
    ];
    expect(await resolveSessionFolder("Orders")).toBe("orders-2");
  });

  it("returns the base name when nothing exists", async () => {
    expect(await resolveSessionFolder("Orders")).toBe("orders");
  });

  it("skips taken suffixes and handles backslash separators", async () => {
    existing = [
      { filename: "C:\\Users\\me\\Downloads\\network-logs\\orders\\a.jsonl" },
      { filename: "/d/network-logs/orders-2/a.jsonl" },
      { filename: "/d/network-logs/orders-extra/a.jsonl" },
    ];
    expect(await resolveSessionFolder("Orders")).toBe("orders-3");
  });

  it("rejects with lastError message when search fails", async () => {
    (globalThis as any).chrome.downloads.search = (
      _q: unknown,
      cb: (items: FakeItem[]) => void,
    ) => {
      lastError = { message: "search boom" };
      cb([]);
      lastError = undefined;
    };
    await expect(resolveSessionFolder("Orders")).rejects.toThrow(/search boom/);
  });
});

describe("writeLog", () => {
  it("downloads one line per entry, each valid JSON, to network-logs/<folder>/<file>", async () => {
    await writeLog("orders", "log.jsonl", [entry(1), entry(2)]);
    expect(downloads).toHaveLength(1);
    expect(downloads[0].filename).toBe("network-logs/orders/log.jsonl");
    expect(downloads[0].conflictAction).toBe("uniquify");
    const text = decodeDataUrl(downloads[0].url);
    const lines = text.split("\n").filter((l) => l !== "");
    expect(lines.map((l) => JSON.parse(l))).toEqual([entry(1), entry(2)]);
    expect(text.endsWith("\n")).toBe(true);
  });

  it("rejects when chrome.runtime.lastError is set after download", async () => {
    failDownloadWith = "Invalid filename";
    await expect(writeLog("orders", "log.jsonl", [entry(1)])).rejects.toThrow(
      /Invalid filename/,
    );
  });

  it("resolves only after onChanged reports complete and removes its listener", async () => {
    await writeLog("orders", "log.jsonl", [entry(1)]);
    expect(listeners).toHaveLength(0);
  });

  it("rejects with the download error when the download is interrupted", async () => {
    outcome = { state: "interrupted", error: "FILE_NO_SPACE" };
    await expect(writeLog("orders", "log.jsonl", [entry(1)])).rejects.toThrow(
      /FILE_NO_SPACE/,
    );
    expect(listeners).toHaveLength(0);
  });

  it("handles a download that finished before the listener attached", async () => {
    outcomeTiming = "before-listener";
    await writeLog("orders", "log.jsonl", [entry(1)]);
    outcome = { state: "interrupted", error: "SERVER_FAILED" };
    await expect(writeLog("orders", "log.jsonl", [entry(1)])).rejects.toThrow(
      /SERVER_FAILED/,
    );
  });

  it("splits into ordered parts named <file>, <base>-part2.jsonl, ... without splitting lines", async () => {
    const big = (n: number): LogEntry =>
      ({ seq: n, pad: "x".repeat(600_000) }) as unknown as LogEntry;
    await writeLog("orders", "log.jsonl", [
      big(1),
      big(2),
      big(3),
      big(4),
      big(5),
    ]);
    expect(downloads.map((d) => d.filename)).toEqual([
      "network-logs/orders/log.jsonl",
      "network-logs/orders/log-part2.jsonl",
      "network-logs/orders/log-part3.jsonl",
    ]);
    const seqs: number[] = [];
    for (const d of downloads) {
      const text = decodeDataUrl(d.url);
      expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(
        MAX_PART_BYTES,
      );
      for (const line of text.split("\n").filter((l) => l !== "")) {
        seqs.push(JSON.parse(line).seq);
      }
    }
    expect(seqs).toEqual([1, 2, 3, 4, 5]);
  });

  it("writes parts sequentially, stopping at the first failed part", async () => {
    const big = (n: number): LogEntry =>
      ({ seq: n, pad: "x".repeat(800_000) }) as unknown as LogEntry;
    outcome = { state: "interrupted", error: "DISK_FULL" };
    await expect(writeLog("o", "log.jsonl", [big(1), big(2)])).rejects.toThrow(
      /DISK_FULL/,
    );
    expect(downloads).toHaveLength(1);
  });

  it("replaces the bodies of an oversized entry with a truncation marker so the log is still written", async () => {
    const huge = {
      seq: 42,
      url: "https://example.com/big",
      reqBody: "€".repeat(200_000),
      resBody: { text: "\u0001".repeat(300_000) },
    } as unknown as LogEntry;
    await writeLog("o", "log.jsonl", [entry(1), huge, entry(3)]);

    expect(downloads).toHaveLength(1);
    const text = decodeDataUrl(downloads[0].url);
    expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(
      MAX_PART_BYTES,
    );
    const lines = text
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l));
    expect(lines.map((l) => l.n ?? l.seq)).toEqual([1, 42, 3]);
    expect(lines[1].url).toBe("https://example.com/big");
    expect(lines[1].resBody).toBe("[truncated, original 1800011 bytes]");
    // The request body alone fits once the response body is replaced.
    expect(lines[1].reqBody).toBe("€".repeat(200_000));
  });

  it("replaces both bodies when replacing the larger one is not enough", async () => {
    const huge = {
      seq: 43,
      reqBody: "x".repeat(1_400_000),
      resBody: "y".repeat(1_400_000),
    } as unknown as LogEntry;
    await writeLog("o", "log.jsonl", [huge]);
    const line = JSON.parse(decodeDataUrl(downloads[0].url));
    expect(line.reqBody).toBe("[truncated, original 1400002 bytes]");
    expect(line.resBody).toBe("[truncated, original 1400002 bytes]");
  });

  it("rejects an entry that is oversized without its bodies, naming its seq and size", async () => {
    const huge = {
      seq: 42,
      pad: "x".repeat(MAX_PART_BYTES),
    } as unknown as LogEntry;
    await expect(writeLog("o", "log.jsonl", [huge])).rejects.toThrow(
      /seq 42 is \d+ bytes/,
    );
    expect(downloads).toHaveLength(0);
  });

  it("names the parts already written when a later part fails", async () => {
    const big = (n: number): LogEntry =>
      ({ seq: n, pad: "x".repeat(800_000) }) as unknown as LogEntry;
    const fakeDownloads = (globalThis as any).chrome.downloads;
    const download = fakeDownloads.download;
    fakeDownloads.download = (options: DownloadOptions, cb: () => void) => {
      if (downloads.length === 1) failDownloadWith = "FILE_FAILED";
      download(options, cb);
    };
    await expect(
      writeLog("o", "log.jsonl", [big(1), big(2), big(3)]),
    ).rejects.toThrow(
      /part 2 of 3.*FILE_FAILED.*already written: network-logs\/o\/log\.jsonl/,
    );
  });

  it("measures entries in UTF-8 bytes, not characters", async () => {
    const wide = (n: number): LogEntry =>
      ({ seq: n, pad: "€".repeat(300_000) }) as unknown as LogEntry;
    await writeLog("o", "log.jsonl", [wide(1), wide(2)]);
    expect(downloads).toHaveLength(2);
    const tooWide = { seq: 7, pad: "€".repeat(500_000) } as unknown as LogEntry;
    await expect(writeLog("o", "log.jsonl", [tooWide])).rejects.toThrow(
      /seq 7 is 15\d{5} bytes/,
    );
  });
});
