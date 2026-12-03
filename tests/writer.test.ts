import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LogEntry } from "../src/network-log";
import { resolveSessionFolder, writeLog } from "../src/writer";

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

function installFakeChrome(): void {
  const fake = {
    runtime: {
      get lastError() {
        return lastError;
      },
    },
    downloads: {
      search(
        query: { filenameRegex?: string },
        cb: (items: FakeItem[]) => void,
      ) {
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
          cb(1);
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
});
