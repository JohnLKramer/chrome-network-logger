import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LogEntry } from "../src/network-log";
import type { RecordingState } from "../src/store";

type Fn = (...args: any[]) => void;

class FakeEvent {
  listeners: Fn[] = [];
  addListener(l: Fn): void {
    this.listeners.push(l);
  }
  removeListener(l: Fn): void {
    this.listeners = this.listeners.filter((x) => x !== l);
  }
  hasListener(l: Fn): boolean {
    return this.listeners.includes(l);
  }
  fire(...args: unknown[]): void {
    for (const l of [...this.listeners]) l(...args);
  }
}

type Command = {
  target: chrome.debugger.DebuggerSession;
  method: string;
  params?: unknown;
};
type Tab = { id: number; url?: string; title?: string };

const TAB = 1;
let tabs: Map<number, Tab>;
let attached: Set<number>;
let attachError: string | undefined;
let commands: Command[];
// Keyed "<sessionId>:<method>"; the command rejects with the message.
let commandErrors: Map<string, string>;
let detaches: number[];
let downloads: { url: string; filename: string }[];
let downloadError: string | undefined;
let responseBody: { body: string; base64Encoded: boolean };
let lastError: { message: string } | undefined;
let localStorage: Map<string, unknown>;
let events: Record<string, FakeEvent>;

function newEvents(): Record<string, FakeEvent> {
  return {
    onEvent: new FakeEvent(),
    onDetach: new FakeEvent(),
    onRemoved: new FakeEvent(),
    onChanged: new FakeEvent(),
  };
}

function installFakeChrome(): void {
  const fake = {
    runtime: {
      get lastError() {
        return lastError;
      },
    },
    storage: {
      local: {
        async get(key: string) {
          return localStorage.has(key) ? { [key]: localStorage.get(key) } : {};
        },
        async set(items: Record<string, unknown>) {
          for (const [k, v] of Object.entries(items)) localStorage.set(k, v);
        },
        async remove(key: string) {
          localStorage.delete(key);
        },
      },
    },
    tabs: {
      async get(tabId: number) {
        const tab = tabs.get(tabId);
        if (tab === undefined) throw new Error(`No tab with id: ${tabId}.`);
        return tab;
      },
      get onRemoved() {
        return events.onRemoved;
      },
    },
    debugger: {
      async attach(target: { tabId: number }, version: string) {
        commands.push({ target, method: `attach@${version}` });
        if (attachError !== undefined) throw new Error(attachError);
        attached.add(target.tabId);
      },
      async detach(target: { tabId: number }) {
        detaches.push(target.tabId);
        if (!attached.has(target.tabId)) {
          throw new Error(
            `Debugger is not attached to the tab with id: ${target.tabId}.`,
          );
        }
        attached.delete(target.tabId);
      },
      async sendCommand(
        target: chrome.debugger.DebuggerSession,
        method: string,
        params?: unknown,
      ) {
        commands.push({ target, method, params });
        const failure = commandErrors.get(`${target.sessionId}:${method}`);
        if (failure !== undefined) throw new Error(failure);
        if (method === "Network.getResponseBody") {
          return responseBody;
        }
        if (method === "Network.getRequestPostData") {
          return { postData: "big body" };
        }
        return {};
      },
      async getTargets() {
        return [...tabs.values()].map((t) => ({
          type: "page",
          id: `target-${t.id}`,
          tabId: t.id,
          attached: attached.has(t.id),
          title: t.title ?? "",
          url: t.url ?? "",
        }));
      },
      get onEvent() {
        return events.onEvent;
      },
      get onDetach() {
        return events.onDetach;
      },
    },
    downloads: {
      get onChanged() {
        return events.onChanged;
      },
      search(query: { id?: number }, cb: (items: unknown[]) => void) {
        if (query.id !== undefined) cb([{ id: query.id, state: "complete" }]);
        else cb([]);
      },
      download(
        options: { url: string; filename: string },
        cb: (id: number | undefined) => void,
      ) {
        if (downloadError !== undefined) {
          lastError = { message: downloadError };
          cb(undefined);
          lastError = undefined;
          return;
        }
        downloads.push(options);
        cb(downloads.length);
      },
    },
  };
  (globalThis as unknown as { chrome: unknown }).chrome = fake;
}

type Recorder = typeof import("../src/recorder");
type Store = typeof import("../src/store");

async function load(): Promise<{ recorder: Recorder; store: Store }> {
  const recorder = await import("../src/recorder");
  const store = await import("../src/store");
  return { recorder, store };
}

// A worker restart loses module state and every registered listener but
// keeps chrome.storage.local, IndexedDB and the debugger attachment.
async function simulateWorkerRestart(): Promise<{
  recorder: Recorder;
  store: Store;
}> {
  events = newEvents();
  vi.resetModules();
  return load();
}

function cdp(
  method: string,
  params: Record<string, unknown>,
  sessionId?: string,
): void {
  events.onEvent.fire(
    { tabId: TAB, ...(sessionId !== undefined && { sessionId }) },
    method,
    params,
  );
}

function requestSent(requestId: string, url: string, sessionId?: string): void {
  cdp(
    "Network.requestWillBeSent",
    {
      requestId,
      timestamp: 10,
      wallTime: Date.now() / 1000,
      type: "Fetch",
      initiator: { type: "script" },
      request: { method: "GET", url, headers: {} },
    },
    sessionId,
  );
}

function requestDone(requestId: string, sessionId?: string): void {
  cdp(
    "Network.responseReceived",
    {
      requestId,
      timestamp: 10.1,
      type: "Fetch",
      response: {
        status: 200,
        headers: { "content-type": "application/json" },
      },
    },
    sessionId,
  );
  cdp("Network.loadingFinished", { requestId, timestamp: 10.2 }, sessionId);
}

function writtenLines(index = 0): LogEntry[] {
  const url = downloads[index].url;
  const base64 = url.slice(url.indexOf(",") + 1);
  const text = new TextDecoder().decode(
    Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)),
  );
  return text
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as LogEntry);
}

async function persistedCount(store: Store, n: number): Promise<void> {
  await vi.waitFor(async () =>
    expect(await store.readEntries()).toHaveLength(n),
  );
}

function commandsNamed(method: string): Command[] {
  return commands.filter((c) => c.method === method);
}

let recorder: Recorder;
let store: Store;

beforeEach(async () => {
  tabs = new Map([
    [
      TAB,
      {
        id: TAB,
        url: "https://app.example.com/orders",
        title: "My Orders Page",
      },
    ],
  ]);
  attached = new Set();
  attachError = undefined;
  commands = [];
  commandErrors = new Map();
  detaches = [];
  downloads = [];
  downloadError = undefined;
  responseBody = { body: '{"ok":true}', base64Encoded: false };
  lastError = undefined;
  localStorage = new Map();
  events = newEvents();
  installFakeChrome();
  vi.resetModules();
  ({ recorder, store } = await load());
  await store.clearAll();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  delete (globalThis as unknown as { chrome?: unknown }).chrome;
});

describe("startRecording", () => {
  it("attaches, enables Network, calls Target.setAutoAttach with flatten true and waitForDebuggerOnStart false, and saves state with the folder from the tab title", async () => {
    recorder.registerListeners();
    const before = Date.now();
    await recorder.startRecording(TAB);

    expect(commands[0]).toEqual({
      target: { tabId: TAB },
      method: "attach@1.3",
      params: undefined,
    });
    expect(commandsNamed("Network.enable")[0]).toEqual({
      target: { tabId: TAB },
      method: "Network.enable",
      params: { maxPostDataSize: 500_000 },
    });
    expect(commandsNamed("Target.setAutoAttach")).toEqual([
      {
        target: { tabId: TAB },
        method: "Target.setAutoAttach",
        params: {
          autoAttach: true,
          waitForDebuggerOnStart: false,
          flatten: true,
        },
      },
    ]);
    const state = (await store.loadState()) as RecordingState;
    expect(state.tabId).toBe(TAB);
    expect(state.folder).toBe("my-orders-page");
    expect(state.fileName).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-session-app-example-com\.jsonl$/,
    );
    expect(state.startedAtMs).toBeGreaterThanOrEqual(before);
    expect(await recorder.isRecording()).toBe(true);
  });

  it("rejects with a descriptive error when attach fails and leaves no state and no attached debugger", async () => {
    recorder.registerListeners();
    attachError = "Cannot access a chrome:// URL";

    await expect(recorder.startRecording(TAB)).rejects.toThrow(
      /could not attach the debugger to tab 1.*Cannot access a chrome:\/\/ URL/i,
    );
    expect(await store.loadState()).toBeUndefined();
    expect(attached.size).toBe(0);
    expect(await recorder.isRecording()).toBe(false);
  });

  it("detaches and leaves no state when enabling the Network domain fails after attaching", async () => {
    recorder.registerListeners();
    const fakeDebugger = (globalThis as any).chrome.debugger;
    const original = fakeDebugger.sendCommand;
    fakeDebugger.sendCommand = async (
      target: any,
      method: string,
      params?: unknown,
    ) => {
      if (method === "Network.enable") throw new Error("boom");
      return original(target, method, params);
    };

    await expect(recorder.startRecording(TAB)).rejects.toThrow(
      /Network\.enable.*boom/,
    );
    expect(attached.size).toBe(0);
    expect(await store.loadState()).toBeUndefined();
  });

  it("rejects before attaching when the tab URL cannot be parsed", async () => {
    recorder.registerListeners();
    tabs.set(TAB, { id: TAB, url: "", title: "New Tab" });

    await expect(recorder.startRecording(TAB)).rejects.toThrow(/tab 1.*URL/i);
    expect(commands).toEqual([]);
    expect(await store.loadState()).toBeUndefined();
  });

  it("redacts an unparsable tab URL in the start error", async () => {
    recorder.registerListeners();
    tabs.set(TAB, {
      id: TAB,
      url: "weird url?access_token=s3cr3t",
      title: "Weird",
    });

    const error = await recorder.startRecording(TAB).catch((e: unknown) => e);
    expect(String(error)).toMatch(/access_token=\[REDACTED\]/);
    expect(String(error)).not.toContain("s3cr3t");
    expect(String((console.error as any).mock.calls)).not.toContain("s3cr3t");
  });

  it("rejects before attaching when the tab title is not available", async () => {
    recorder.registerListeners();
    tabs.set(TAB, { id: TAB, url: "https://app.example.com/" });

    await expect(recorder.startRecording(TAB)).rejects.toThrow(/tab 1.*title/i);
    expect(commands).toEqual([]);
  });

  it("starting a second recording while one is active rejects", async () => {
    recorder.registerListeners();
    tabs.set(2, { id: 2, url: "https://other.example.com/", title: "Other" });
    await recorder.startRecording(TAB);

    await expect(recorder.startRecording(2)).rejects.toThrow(
      /already recording/i,
    );
    expect(attached).toEqual(new Set([TAB]));
    expect(((await store.loadState()) as RecordingState).tabId).toBe(TAB);
  });

  it("a second startRecording issued while the first is still starting rejects", async () => {
    recorder.registerListeners();
    const first = recorder.startRecording(TAB);
    await expect(recorder.startRecording(TAB)).rejects.toThrow(
      /already recording/i,
    );
    await first;
    expect(commandsNamed("attach@1.3")).toHaveLength(1);
  });

  it("clears stale entries left by a crashed session before saving new state", async () => {
    recorder.registerListeners();
    await store.appendEntry({
      seq: 5,
      t: "+0.0s",
      method: "GET",
      url: "https://stale.example.com/",
      resourceType: "XHR",
      initiator: { type: "other" },
      reqHeaders: {},
    });
    await recorder.startRecording(TAB);
    requestSent("r1", "https://app.example.com/api/new");
    requestDone("r1");
    await recorder.stopRecording("user");

    expect(writtenLines().map((e) => e.url)).toEqual([
      "https://app.example.com/api/new",
    ]);
  });
});

describe("stopRecording", () => {
  it("flushes in-flight requests as incomplete, writes one file, detaches, clears the store", async () => {
    recorder.registerListeners();
    await recorder.startRecording(TAB);
    const state = (await store.loadState()) as RecordingState;
    requestSent("done", "https://app.example.com/api/done");
    requestDone("done");
    requestSent("pending", "https://app.example.com/api/pending");

    const result = await recorder.stopRecording("user");

    expect(downloads).toHaveLength(1);
    expect(downloads[0].filename).toBe(
      `network-logs/${state.folder}/${state.fileName}`,
    );
    const lines = writtenLines();
    expect(lines.map((e) => [e.seq, e.url, e.incomplete])).toEqual([
      [0, "https://app.example.com/api/done", undefined],
      [1, "https://app.example.com/api/pending", true],
    ]);
    expect(lines[0].resBody).toEqual({ ok: true });
    expect(commandsNamed("Network.getResponseBody")[0]).toEqual({
      target: { tabId: TAB },
      method: "Network.getResponseBody",
      params: { requestId: "done" },
    });
    expect(detaches).toEqual([TAB]);
    expect(attached.size).toBe(0);
    expect(await store.loadState()).toBeUndefined();
    expect(await store.readEntries()).toEqual([]);
    expect(result).toEqual({
      reason: "user",
      written: true,
      entryCount: 2,
      folder: state.folder,
      fileName: state.fileName,
    });
    expect(await recorder.isRecording()).toBe(false);
  });

  it("skips writing the file when no requests were captured", async () => {
    recorder.registerListeners();
    await recorder.startRecording(TAB);

    const result = await recorder.stopRecording("user");

    expect(downloads).toEqual([]);
    expect(result).toMatchObject({ written: false, entryCount: 0 });
    expect(detaches).toEqual([TAB]);
    expect(await store.loadState()).toBeUndefined();
  });

  it("keeps the buffer and state, detaches and rethrows when writing the log fails, and a retry writes it", async () => {
    recorder.registerListeners();
    await recorder.startRecording(TAB);
    requestSent("r1", "https://app.example.com/api/1");
    requestDone("r1");
    downloadError = "Invalid filename";

    await expect(recorder.stopRecording("user")).rejects.toThrow(
      /Invalid filename/,
    );
    expect(attached.size).toBe(0);
    expect(await store.loadState()).toBeDefined();
    expect((await store.readEntries()).map((e) => e.seq)).toEqual([0]);
    expect(await recorder.isRecording()).toBe(true);

    downloadError = undefined;
    const result = await recorder.stopRecording("user");
    expect(result).toMatchObject({ written: true, entryCount: 1 });
    expect(writtenLines().map((e) => e.seq)).toEqual([0]);
    expect(await store.loadState()).toBeUndefined();
    expect(await store.readEntries()).toEqual([]);
  });

  it("still writes the file when one entry is too big for a part file, replacing its body with a truncation marker", async () => {
    recorder.registerListeners();
    await recorder.startRecording(TAB);
    // Raw control characters keep it under the body cap, but JSON
    // escaping turns each one into six bytes in the file.
    responseBody = { body: "\u0001".repeat(400_000), base64Encoded: false };
    requestSent("big", "https://app.example.com/api/big");
    requestDone("big");
    requestSent("small", "https://app.example.com/api/small");

    const result = await recorder.stopRecording("user");

    expect(result).toMatchObject({ written: true, entryCount: 2 });
    expect(downloads).toHaveLength(1);
    const lines = writtenLines();
    expect(lines.map((e) => e.url)).toEqual([
      "https://app.example.com/api/big",
      "https://app.example.com/api/small",
    ]);
    expect(lines[0].resBody).toMatch(/^\[truncated, original \d+ bytes\]$/);
    expect(await store.loadState()).toBeUndefined();
  });

  it("writes Cookie and Set-Cookie from ExtraInfo events redacted and never their raw cookie fields", async () => {
    recorder.registerListeners();
    await recorder.startRecording(TAB);
    requestSent("r1", "https://app.example.com/api/1");
    cdp("Network.requestWillBeSentExtraInfo", {
      requestId: "r1",
      headers: { cookie: "sid=RAW_COOKIE" },
      associatedCookies: [{ cookie: { name: "sid", value: "RAW_COOKIE" } }],
    });
    cdp("Network.responseReceivedExtraInfo", {
      requestId: "r1",
      headers: { "set-cookie": "sid=RAW_SET_COOKIE" },
      headersText: "Set-Cookie: sid=RAW_SET_COOKIE",
      blockedCookies: [{ cookieLine: "x=RAW_BLOCKED" }],
    });
    requestDone("r1");
    await recorder.stopRecording("user");

    const [line] = writtenLines();
    expect(line.reqHeaders.cookie).toBe("[REDACTED]");
    expect(line.resHeaders!["set-cookie"]).toBe("[REDACTED]");
    expect(JSON.stringify(writtenLines())).not.toMatch(/RAW_/);
  });

  it("fetches a request body that did not come inline with getRequestPostData", async () => {
    recorder.registerListeners();
    await recorder.startRecording(TAB);
    cdp("Network.requestWillBeSent", {
      requestId: "post",
      timestamp: 10,
      wallTime: Date.now() / 1000,
      type: "Fetch",
      initiator: { type: "script" },
      request: {
        method: "POST",
        url: "https://app.example.com/api/upload",
        headers: { "Content-Type": "text/plain" },
        hasPostData: true,
      },
    });
    requestDone("post");
    await recorder.stopRecording("user");

    expect(commandsNamed("Network.getRequestPostData")).toEqual([
      {
        target: { tabId: TAB },
        method: "Network.getRequestPostData",
        params: { requestId: "post" },
      },
    ]);
    expect(writtenLines()[0].reqBody).toBe("big body");
  });

  it("rejects when no recording is in progress", async () => {
    recorder.registerListeners();
    await expect(recorder.stopRecording("user")).rejects.toThrow(
      /no recording/i,
    );
  });
});

describe("automatic stop", () => {
  it("tab removed while recording writes the partial file", async () => {
    const stops: unknown[] = [];
    recorder.registerListeners((event) => stops.push(event));
    await recorder.startRecording(TAB);
    requestSent("r1", "https://app.example.com/api/1");
    requestDone("r1");
    requestSent("r2", "https://app.example.com/api/2");
    await persistedCount(store, 1);

    // Chrome fires both when a debugged tab closes.
    tabs.delete(TAB);
    attached.delete(TAB);
    events.onDetach.fire({ tabId: TAB }, "target_closed");
    events.onRemoved.fire(TAB, { windowId: 1, isWindowClosing: false });

    await vi.waitFor(() => expect(stops).toHaveLength(1));
    expect(stops[0]).toMatchObject({
      reason: "tab-closed",
      result: { written: true, entryCount: 2 },
    });
    expect(downloads).toHaveLength(1);
    expect(writtenLines().map((e) => [e.seq, e.incomplete])).toEqual([
      [0, undefined],
      [1, true],
    ]);
    expect(detaches).toEqual([]);
    expect(await store.loadState()).toBeUndefined();
  });

  it("the user cancelling the debugger banner counts as detached and writes what was captured", async () => {
    const stops: unknown[] = [];
    recorder.registerListeners((event) => stops.push(event));
    await recorder.startRecording(TAB);
    requestSent("r1", "https://app.example.com/api/1");
    requestDone("r1");
    await persistedCount(store, 1);

    attached.delete(TAB);
    events.onDetach.fire({ tabId: TAB }, "canceled_by_user");

    await vi.waitFor(() => expect(stops).toHaveLength(1));
    expect(stops[0]).toMatchObject({
      reason: "detached",
      result: { written: true, entryCount: 1 },
    });
    expect(downloads).toHaveLength(1);
  });

  it("reports a failed automatic stop to the listener and console.error", async () => {
    const stops: { kind: string; reason?: string; error?: unknown }[] = [];
    recorder.registerListeners((event) => stops.push(event));
    await recorder.startRecording(TAB);
    requestSent("r1", "https://app.example.com/api/1");
    requestDone("r1");
    await persistedCount(store, 1);
    downloadError = "Disk full";

    attached.delete(TAB);
    events.onDetach.fire({ tabId: TAB }, "canceled_by_user");

    await vi.waitFor(() => expect(stops).toHaveLength(1));
    expect(stops[0].reason).toBe("detached");
    expect(String(stops[0].error)).toMatch(/Disk full/);
    expect(console.error).toHaveBeenCalled();
    expect(await store.loadState()).toBeDefined();
  });

  it("ignores events and detaches from other tabs", async () => {
    recorder.registerListeners();
    await recorder.startRecording(TAB);
    events.onEvent.fire({ tabId: 99 }, "Network.requestWillBeSent", {
      requestId: "x",
      timestamp: 1,
      wallTime: 1,
      type: "Fetch",
      request: { method: "GET", url: "https://x.example.com/", headers: {} },
    });
    events.onDetach.fire({ tabId: 99 }, "target_closed");
    events.onRemoved.fire(99, {});
    requestSent("r1", "https://app.example.com/api/1");
    requestDone("r1");

    const result = await recorder.stopRecording("user");
    expect(result.entryCount).toBe(1);
    expect(writtenLines()[0].url).toBe("https://app.example.com/api/1");
    expect(downloads).toHaveLength(1);
  });
});

describe("child targets", () => {
  it("enables Network on auto-attached child sessions and records their traffic with the session id", async () => {
    recorder.registerListeners();
    await recorder.startRecording(TAB);

    cdp("Target.attachedToTarget", {
      sessionId: "child-1",
      targetInfo: { type: "iframe", targetId: "t1" },
      waitingForDebugger: false,
    });
    await vi.waitFor(() =>
      expect(
        commandsNamed("Network.enable").map((c) => c.target),
      ).toContainEqual({
        tabId: TAB,
        sessionId: "child-1",
      }),
    );

    requestSent("same-id", "https://app.example.com/api/top");
    requestSent("same-id", "https://frame.example.com/api/child", "child-1");
    requestDone("same-id", "child-1");
    requestDone("same-id");
    await recorder.stopRecording("user");

    expect(writtenLines().map((e) => e.url)).toEqual([
      "https://app.example.com/api/top",
      "https://frame.example.com/api/child",
    ]);
    expect(
      commandsNamed("Network.getResponseBody").map((c) => c.target),
    ).toContainEqual({
      tabId: TAB,
      sessionId: "child-1",
    });
  });
});

describe("child target setup", () => {
  function attachChild(sessionId: string, parentSessionId?: string): void {
    cdp(
      "Target.attachedToTarget",
      {
        sessionId,
        targetInfo: { type: "iframe", targetId: `t-${sessionId}` },
        waitingForDebugger: false,
      },
      parentSessionId,
    );
  }

  function commandsOn(sessionId: string): unknown[] {
    return commands
      .filter((c) => c.target.sessionId === sessionId)
      .map((c) => [c.method, c.params]);
  }

  it("enables Network with maxPostDataSize and auto-attach on each child, so grandchildren are attached too", async () => {
    recorder.registerListeners();
    await recorder.startRecording(TAB);

    attachChild("child-1");
    attachChild("grand-1", "child-1");

    const expected = [
      ["Network.enable", { maxPostDataSize: 500_000 }],
      [
        "Target.setAutoAttach",
        { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
      ],
    ];
    await vi.waitFor(() => {
      expect(commandsOn("child-1")).toEqual(expected);
      expect(commandsOn("grand-1")).toEqual(expected);
    });
  });

  it("reports a failed child setup as a warning and keeps recording", async () => {
    const events: { kind: string; message?: string }[] = [];
    recorder.registerListeners((event) => events.push(event));
    await recorder.startRecording(TAB);
    commandErrors.set("child-1:Network.enable", "Internal error");

    attachChild("child-1");

    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0].kind).toBe("warning");
    expect(events[0].message).toMatch(
      /Network\.enable.*child-1.*Internal error/,
    );
    expect(console.error).toHaveBeenCalled();
    requestSent("r1", "https://app.example.com/api/1");
    requestDone("r1");
    const result = await recorder.stopRecording("user");
    expect(result.entryCount).toBe(1);
  });

  it("only logs a child setup that failed because the target is already gone", async () => {
    const events: unknown[] = [];
    recorder.registerListeners((event) => events.push(event));
    await recorder.startRecording(TAB);
    commandErrors.set(
      "child-1:Network.enable",
      "No target with given id found",
    );
    commandErrors.set("child-2:Target.setAutoAttach", "Session not found");

    attachChild("child-1");
    attachChild("child-2");

    await vi.waitFor(() =>
      expect(console.error).toHaveBeenCalledWith(
        expect.stringMatching(/child-2/),
      ),
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.stringMatching(/child-1/),
    );
    expect(events).toEqual([]);
  });

  it("only logs a failure on a child session that has already detached", async () => {
    const events: unknown[] = [];
    recorder.registerListeners((event) => events.push(event));
    await recorder.startRecording(TAB);
    commandErrors.set("child-1:Target.setAutoAttach", "Internal error");

    attachChild("child-1");
    cdp("Target.detachedFromTarget", { sessionId: "child-1" });

    await vi.waitFor(() =>
      expect(console.error).toHaveBeenCalledWith(
        expect.stringMatching(/child-1/),
      ),
    );
    expect(events).toEqual([]);
  });

  it("a detached child's in-flight requests are written as incomplete so later entries are not held back", async () => {
    recorder.registerListeners();
    await recorder.startRecording(TAB);
    attachChild("child-1");
    requestSent("c1", "https://frame.example.com/api/hang", "child-1");
    requestSent("r1", "https://app.example.com/api/1");
    requestDone("r1");

    cdp("Target.detachedFromTarget", { sessionId: "child-1" });

    await persistedCount(store, 2);
    const entries = await store.readEntries();
    expect(entries.map((e) => [e.url, e.incomplete])).toEqual([
      ["https://frame.example.com/api/hang", true],
      ["https://app.example.com/api/1", undefined],
    ]);
    expect(entries[0].resBody).toBe("[unavailable: target detached]");
  });
});

describe("resumeIfRecording", () => {
  it("does nothing when no recording was persisted", async () => {
    recorder.registerListeners();
    await recorder.resumeIfRecording();
    expect(await recorder.isRecording()).toBe(false);
    expect(commands).toEqual([]);
  });

  it("resumeIfRecording after a restart keeps earlier entries and the final file contains both old and new entries", async () => {
    recorder.registerListeners();
    await recorder.startRecording(TAB);
    requestSent("before", "https://app.example.com/api/before");
    requestDone("before");
    await persistedCount(store, 1);

    ({ recorder, store } = await simulateWorkerRestart());
    recorder.registerListeners();
    await recorder.resumeIfRecording();
    expect(await recorder.isRecording()).toBe(true);

    requestSent("after", "https://app.example.com/api/after");
    requestDone("after");
    await recorder.stopRecording("user");

    expect(writtenLines().map((e) => [e.seq, e.url])).toEqual([
      [0, "https://app.example.com/api/before"],
      [1, "https://app.example.com/api/after"],
    ]);
    expect(detaches).toEqual([TAB]);
    expect(commandsNamed("attach@1.3")).toHaveLength(1);
  });

  it("continues seq numbering after the highest persisted seq even when there are gaps", async () => {
    recorder.registerListeners();
    await recorder.startRecording(TAB);
    const base = {
      t: "+0.0s",
      method: "GET",
      resourceType: "XHR",
      initiator: { type: "other" },
      reqHeaders: {},
    };
    await store.appendEntry({
      ...base,
      seq: 0,
      url: "https://a.example.com/0",
    });
    await store.appendEntry({
      ...base,
      seq: 2,
      url: "https://a.example.com/2",
    });

    ({ recorder, store } = await simulateWorkerRestart());
    recorder.registerListeners();
    await recorder.resumeIfRecording();
    requestSent("after", "https://app.example.com/api/after");
    requestDone("after");
    await recorder.stopRecording("user");

    expect(writtenLines().map((e) => e.seq)).toEqual([0, 2, 3]);
  });

  it("handles events that arrive while the resume is still loading state", async () => {
    recorder.registerListeners();
    await recorder.startRecording(TAB);

    ({ recorder, store } = await simulateWorkerRestart());
    recorder.registerListeners();
    const resuming = recorder.resumeIfRecording();
    requestSent("early", "https://app.example.com/api/early");
    requestDone("early");
    await resuming;
    await recorder.stopRecording("user");

    expect(writtenLines().map((e) => e.url)).toEqual([
      "https://app.example.com/api/early",
    ]);
  });

  it("writes the partial file when the tab closed while the worker was not running", async () => {
    const stops: unknown[] = [];
    recorder.registerListeners();
    await recorder.startRecording(TAB);
    requestSent("r1", "https://app.example.com/api/1");
    requestDone("r1");
    await persistedCount(store, 1);
    tabs.delete(TAB);
    attached.delete(TAB);

    ({ recorder, store } = await simulateWorkerRestart());
    recorder.registerListeners((event) => stops.push(event));
    await recorder.resumeIfRecording();

    expect(stops).toEqual([expect.objectContaining({ reason: "tab-closed" })]);
    expect(writtenLines().map((e) => e.seq)).toEqual([0]);
    expect(await store.loadState()).toBeUndefined();
  });

  it("a user stop issued before the resume finishes waits for it, detaches and leaves the recorder able to start again", async () => {
    recorder.registerListeners();
    await recorder.startRecording(TAB);
    requestSent("before", "https://app.example.com/api/before");
    requestDone("before");
    await persistedCount(store, 1);

    ({ recorder, store } = await simulateWorkerRestart());
    recorder.registerListeners();
    // The toolbar click that woke the worker runs while the resume is
    // still loading state; nothing awaits the resume first.
    const resuming = recorder.resumeIfRecording();
    expect(await recorder.isRecording()).toBe(true);
    const result = await recorder.stopRecording("user");
    await resuming;

    expect(result).toMatchObject({ written: true, entryCount: 1 });
    expect(detaches).toEqual([TAB]);
    expect(attached.size).toBe(0);
    expect(await recorder.isRecording()).toBe(false);
    requestSent("late", "https://app.example.com/api/late");
    expect(await store.readEntries()).toEqual([]);
    await expect(recorder.startRecording(TAB)).resolves.toBeUndefined();
  });

  it("a user stop issued while the resume finds a dead recording writes the file once and reports no second stop", async () => {
    const stops: unknown[] = [];
    recorder.registerListeners();
    await recorder.startRecording(TAB);
    requestSent("r1", "https://app.example.com/api/1");
    requestDone("r1");
    await persistedCount(store, 1);
    tabs.delete(TAB);
    attached.delete(TAB);

    ({ recorder, store } = await simulateWorkerRestart());
    recorder.registerListeners((event) => stops.push(event));
    const resuming = recorder.resumeIfRecording();
    const result = await recorder.stopRecording("user");
    await resuming;

    expect(result).toMatchObject({ written: true, entryCount: 1 });
    expect(downloads).toHaveLength(1);
    expect(stops).toEqual([]);
    expect(await store.loadState()).toBeUndefined();
  });

  it("a user stop after a failed resume still detaches the debugger it finds attached", async () => {
    recorder.registerListeners();
    await recorder.startRecording(TAB);
    requestSent("r1", "https://app.example.com/api/1");
    requestDone("r1");
    await persistedCount(store, 1);

    ({ recorder, store } = await simulateWorkerRestart());
    const fakeDebugger = (globalThis as any).chrome.debugger;
    const getTargets = fakeDebugger.getTargets;
    fakeDebugger.getTargets = async () => {
      fakeDebugger.getTargets = getTargets;
      throw new Error("getTargets unavailable");
    };
    recorder.registerListeners();
    await expect(recorder.resumeIfRecording()).rejects.toThrow(
      /getTargets unavailable/,
    );

    const result = await recorder.stopRecording("user");
    expect(result).toMatchObject({ written: true, entryCount: 1 });
    expect(detaches).toEqual([TAB]);
    expect(attached.size).toBe(0);
  });

  it("a detach that throws during a user stop is logged and the log is still written", async () => {
    recorder.registerListeners();
    await recorder.startRecording(TAB);
    requestSent("r1", "https://app.example.com/api/1");
    requestDone("r1");
    // The tab closed at the same moment as the click.
    attached.delete(TAB);

    const result = await recorder.stopRecording("user");

    expect(result).toMatchObject({ written: true, entryCount: 1 });
    expect(downloads).toHaveLength(1);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringMatching(/detach.*tab 1/i),
    );
  });

  it("after a browser restart or extension reload, writes the partial file of the recording that was cut off", async () => {
    const stops: unknown[] = [];
    recorder.registerListeners();
    await recorder.startRecording(TAB);
    requestSent("r1", "https://app.example.com/api/1");
    requestDone("r1");
    await persistedCount(store, 1);
    // The tab is still there (restored, or the extension reloaded) but
    // nothing is attached to it any more.
    attached.delete(TAB);

    ({ recorder, store } = await simulateWorkerRestart());
    recorder.registerListeners((event) => stops.push(event));
    await recorder.resumeIfRecording();

    expect(stops).toEqual([expect.objectContaining({ reason: "detached" })]);
    expect(writtenLines().map((e) => e.seq)).toEqual([0]);
    expect(await store.loadState()).toBeUndefined();
  });

  it("registering listeners and resuming twice does not double-register", async () => {
    recorder.registerListeners();
    recorder.registerListeners();
    await recorder.startRecording(TAB);
    ({ recorder, store } = await simulateWorkerRestart());
    recorder.registerListeners();
    await recorder.resumeIfRecording();
    recorder.registerListeners();
    await recorder.resumeIfRecording();

    expect(events.onEvent.listeners).toHaveLength(1);
    expect(events.onDetach.listeners).toHaveLength(1);
    expect(events.onRemoved.listeners).toHaveLength(1);
  });
});

describe("toggle", () => {
  type Toggle = typeof import("../src/toggle");

  function fakeUi() {
    const calls: string[] = [];
    return {
      calls,
      ui: {
        showRecording: () => calls.push("recording"),
        showStopped: (result: { entryCount: number }) =>
          calls.push(`stopped ${result.entryCount}`),
        showFailure: (what: string, error: unknown) =>
          calls.push(`failure ${what}: ${String(error)}`),
      },
    };
  }

  it("a click that wakes the worker mid-recording stops it even though the resume is still running", async () => {
    recorder.registerListeners();
    await recorder.startRecording(TAB);
    requestSent("r1", "https://app.example.com/api/1");
    requestDone("r1");
    await persistedCount(store, 1);

    ({ recorder, store } = await simulateWorkerRestart());
    const { toggle } = (await import("../src/toggle")) as Toggle;
    const { calls, ui } = fakeUi();
    recorder.registerListeners();
    const resuming = recorder.resumeIfRecording();
    await toggle({ id: TAB } as chrome.tabs.Tab, ui);
    await resuming;

    expect(calls).toEqual(["stopped 1"]);
    expect(detaches).toEqual([TAB]);

    await toggle({ id: TAB } as chrome.tabs.Tab, ui);
    expect(calls).toEqual(["stopped 1", "recording"]);
  });

  it("a click on another tab while recording stops the recording", async () => {
    const { toggle } = (await import("../src/toggle")) as Toggle;
    const { calls, ui } = fakeUi();
    tabs.set(2, { id: 2, url: "https://other.example.com/", title: "Other" });
    await toggle({ id: TAB } as chrome.tabs.Tab, ui);
    await toggle({ id: 2 } as chrome.tabs.Tab, ui);

    expect(calls).toEqual(["recording", "stopped 0"]);
    expect(detaches).toEqual([TAB]);
  });
});
