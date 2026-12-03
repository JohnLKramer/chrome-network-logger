import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LogEntry } from "../src/network-log";

function fakeArea(data: Map<string, unknown>) {
  return {
    async get(key: string) {
      return data.has(key) ? { [key]: data.get(key) } : {};
    },
    async set(items: Record<string, unknown>) {
      for (const [k, v] of Object.entries(items)) data.set(k, v);
    },
    async remove(key: string) {
      data.delete(key);
    },
  };
}

let localData: Map<string, unknown>;
let sessionData: Map<string, unknown>;

function installFakeStorage(): void {
  localData = new Map();
  sessionData = new Map();
  (globalThis as { chrome?: unknown }).chrome = {
    storage: { local: fakeArea(localData), session: fakeArea(sessionData) },
  };
}

function entry(seq: number): LogEntry {
  return {
    seq,
    t: "2026-12-03T00:00:00.000Z",
    method: "GET",
    url: `https://example.com/${seq}`,
    resourceType: "XHR",
    initiator: { type: "script" },
    reqHeaders: {},
  };
}

const state = {
  tabId: 7,
  startedAtMs: 1000,
  folder: "logs",
  fileName: "a.jsonl",
};

describe("store", () => {
  beforeEach(async () => {
    installFakeStorage();
    vi.resetModules();
    const store = await import("../src/store");
    await store.clearAll();
  });

  it("appended entries come back from readEntries ordered by seq even when appended out of order", async () => {
    const store = await import("../src/store");
    await store.appendEntry(entry(2));
    await store.appendEntry(entry(0));
    await store.appendEntry(entry(1));
    expect((await store.readEntries()).map((e) => e.seq)).toEqual([0, 1, 2]);
  });

  it("re-appending a seq overwrites it", async () => {
    const store = await import("../src/store");
    await store.appendEntry(entry(1));
    await store.appendEntry({ ...entry(1), status: 200 });
    const all = await store.readEntries();
    expect(all).toHaveLength(1);
    expect(all[0].status).toBe(200);
  });

  it("loadState returns undefined when nothing saved", async () => {
    const store = await import("../src/store");
    expect(await store.loadState()).toBeUndefined();
  });

  it("state and entries survive a simulated worker restart", async () => {
    const first = await import("../src/store");
    await first.saveState(state);
    await first.appendEntry(entry(0));
    vi.resetModules();
    const second = await import("../src/store");
    expect(second).not.toBe(first);
    expect(await second.loadState()).toEqual(state);
    expect((await second.readEntries()).map((e) => e.seq)).toEqual([0]);
  });

  it("clearAll empties both state and entries", async () => {
    const store = await import("../src/store");
    await store.saveState(state);
    await store.appendEntry(entry(0));
    await store.clearAll();
    expect(await store.loadState()).toBeUndefined();
    expect(await store.readEntries()).toEqual([]);
  });

  it("keeps the recording state in chrome.storage.local, which survives a browser restart and an extension reload", async () => {
    const store = await import("../src/store");
    await store.saveState(state);
    expect([...localData.values()]).toEqual([state]);
    expect(sessionData.size).toBe(0);
    await store.clearAll();
    expect(localData.size).toBe(0);
  });
});
