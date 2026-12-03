import { config } from "./config";
import { logFileName } from "./naming";
import { NetworkLog, type LogEntry } from "./network-log";
import { redactUrl } from "./redact";
import {
  appendEntry,
  clearAll,
  loadState,
  readEntries,
  saveState,
  type RecordingState,
} from "./store";
import { resolveSessionFolder, writeLog } from "./writer";

export type StopReason = "user" | "tab-closed" | "detached";

export type StopResult = {
  reason: StopReason;
  written: boolean;
  entryCount: number;
  folder: string;
  fileName: string;
};

// Reported for stops the recorder starts itself: tab closed, debugger
// detached, or a dead recording found on resume.
export type AutoStopEvent =
  | { reason: StopReason; result: StopResult; error?: undefined }
  | { reason: StopReason; error: unknown; result?: undefined };

const PROTOCOL_VERSION = "1.3";

// Bodies up to the cap come inline; larger ones are fetched on demand.
const NETWORK_ENABLE = { maxPostDataSize: config.maxBodyBytes };

type Active = {
  state: RecordingState;
  log: NetworkLog;
  appends: Set<Promise<void>>;
  appendErrors: unknown[];
};

let active: Active | undefined;
let starting = false;
let stopping: Promise<StopResult> | undefined;
let resuming: Promise<StopReason | undefined> | undefined;
let listenersRegistered = false;
let onAutoStop: (event: AutoStopEvent) => void = () => {};

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sendCommand(
  target: chrome.debugger.DebuggerSession,
  method: string,
  params?: object,
): Promise<object | undefined> {
  return chrome.debugger
    .sendCommand(target, method, params)
    .catch((error: unknown) => {
      const where =
        target.sessionId === undefined
          ? `tab ${target.tabId}`
          : `tab ${target.tabId} session ${target.sessionId}`;
      throw new Error(`CDP ${method} failed on ${where}: ${message(error)}`);
    });
}

async function fetchBody(
  tabId: number,
  requestId: string,
  sessionId?: string,
): Promise<{ body: string; base64Encoded: boolean }> {
  const result = await sendCommand(
    { tabId, ...(sessionId !== undefined && { sessionId }) },
    "Network.getResponseBody",
    { requestId },
  );
  if (result === undefined) {
    throw new Error(
      `Network.getResponseBody returned nothing for ${requestId}`,
    );
  }
  return result as { body: string; base64Encoded: boolean };
}

async function fetchPostData(
  tabId: number,
  requestId: string,
  sessionId?: string,
): Promise<{ postData: string; base64Encoded?: boolean }> {
  const result = await sendCommand(
    { tabId, ...(sessionId !== undefined && { sessionId }) },
    "Network.getRequestPostData",
    { requestId },
  );
  if (result === undefined) {
    throw new Error(
      `Network.getRequestPostData returned nothing for ${requestId}`,
    );
  }
  return result as { postData: string; base64Encoded?: boolean };
}

function newActive(state: RecordingState, startSeq: number): Active {
  const appends = new Set<Promise<void>>();
  const appendErrors: unknown[] = [];
  const onEntry = (entry: LogEntry): void => {
    const task: Promise<void> = appendEntry(entry)
      .catch((error: unknown) => {
        console.error(
          `[network-logger] failed to persist log entry seq ${entry.seq}: ${message(error)}`,
        );
        appendErrors.push(error);
      })
      .finally(() => appends.delete(task));
    appends.add(task);
  };
  const log = new NetworkLog(
    state.startedAtMs,
    {
      responseBody: (requestId, sessionId) =>
        fetchBody(state.tabId, requestId, sessionId),
      postData: (requestId, sessionId) =>
        fetchPostData(state.tabId, requestId, sessionId),
    },
    onEntry,
    startSeq,
  );
  return { state, log, appends, appendErrors };
}

// Events that arrive while a restarted worker is still loading its
// persisted recording are queued behind the resume, in arrival order.
function whenReady(run: () => void): void {
  if (resuming === undefined) run();
  else resuming.then(run, run);
}

function enableChildSession(tabId: number, sessionId: string): void {
  sendCommand({ tabId, sessionId }, "Network.enable").catch(
    (error: unknown) => {
      console.error(`[network-logger] ${message(error)}`);
    },
  );
}

function handleEvent(
  source: chrome.debugger.DebuggerSession,
  method: string,
  params?: { [key: string]: unknown },
): void {
  whenReady(() => {
    if (active === undefined || source.tabId !== active.state.tabId) return;
    if (method === "Target.attachedToTarget") {
      enableChildSession(active.state.tabId, String(params?.sessionId));
      return;
    }
    active.log.handle(method, params, source.sessionId);
  });
}

function handleDetach(source: chrome.debugger.Debuggee, reason: string): void {
  whenReady(() => {
    if (active === undefined || source.tabId !== active.state.tabId) return;
    void autoStop(reason === "target_closed" ? "tab-closed" : "detached");
  });
}

function handleTabRemoved(tabId: number): void {
  whenReady(() => {
    if (active === undefined || tabId !== active.state.tabId) return;
    void autoStop("tab-closed");
  });
}

// stopRecording already logs failures; this hands the outcome to whoever
// registered for automatic stops so it can notify the user.
async function autoStop(reason: StopReason): Promise<void> {
  try {
    const result = await stopRecording(reason);
    onAutoStop({ reason, result });
  } catch (error: unknown) {
    onAutoStop({ reason, error });
  }
}

// Call at the top level of the service worker so Chrome can wake it for
// these events. Safe to call repeatedly: listeners are added only once, and
// a passed callback replaces the previous one.
export function registerListeners(
  onStopped?: (event: AutoStopEvent) => void,
): void {
  if (onStopped !== undefined) onAutoStop = onStopped;
  if (listenersRegistered) return;
  listenersRegistered = true;
  chrome.debugger.onEvent.addListener(handleEvent);
  chrome.debugger.onDetach.addListener(handleDetach);
  chrome.tabs.onRemoved.addListener(handleTabRemoved);
}

function namesFor(
  tab: chrome.tabs.Tab,
  tabId: number,
  startedAtMs: number,
): { title: string; fileName: string } {
  if (tab.title === undefined) {
    throw new Error(
      `Cannot start recording tab ${tabId}: its title is not available`,
    );
  }
  if (tab.url === undefined) {
    throw new Error(
      `Cannot start recording tab ${tabId}: its URL is not available`,
    );
  }
  try {
    return {
      title: tab.title,
      fileName: logFileName(new Date(startedAtMs), tab.url),
    };
  } catch (error: unknown) {
    throw new Error(
      `Cannot start recording tab ${tabId}: its URL "${redactUrl(tab.url)}" cannot be parsed (${message(error)})`,
    );
  }
}

async function attachAndEnable(tabId: number): Promise<void> {
  try {
    await chrome.debugger.attach({ tabId }, PROTOCOL_VERSION);
  } catch (error: unknown) {
    throw new Error(
      `Could not attach the debugger to tab ${tabId}: ${message(error)}`,
    );
  }
  try {
    await sendCommand({ tabId }, "Network.enable", NETWORK_ENABLE);
    await sendCommand({ tabId }, "Target.setAutoAttach", {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    });
  } catch (error: unknown) {
    await chrome.debugger.detach({ tabId }).catch((detachError: unknown) => {
      console.error(
        `[network-logger] detach after failed start also failed on tab ${tabId}: ${message(detachError)}`,
      );
    });
    throw error;
  }
}

export async function startRecording(tabId: number): Promise<void> {
  registerListeners();
  if (active !== undefined || starting || stopping !== undefined) {
    throw new Error("Already recording; stop the current recording first");
  }
  starting = true;
  try {
    const existing = await loadState();
    if (existing !== undefined) {
      throw new Error(
        `Already recording tab ${existing.tabId}; stop the current recording first`,
      );
    }
    const tab = await chrome.tabs.get(tabId);
    const startedAtMs = Date.now();
    const { title, fileName } = namesFor(tab, tabId, startedAtMs);
    const folder = await resolveSessionFolder(title);
    // IndexedDB outlives the browser session, so a crashed recording can
    // leave entries behind that must not leak into this log.
    await clearAll();
    const state: RecordingState = { tabId, startedAtMs, folder, fileName };
    // Set before Network.enable so the first events are not dropped.
    active = newActive(state, 0);
    try {
      await attachAndEnable(tabId);
      await saveState(state);
    } catch (error: unknown) {
      active = undefined;
      throw error;
    }
  } catch (error: unknown) {
    console.error(`[network-logger] ${message(error)}`);
    throw error;
  } finally {
    starting = false;
  }
}

// Logged, not thrown: a detach failing on a user stop (the tab closed at
// the same moment, say) must not stop the captured log being written.
async function detachForUserStop(tabId: number): Promise<void> {
  try {
    await chrome.debugger.detach({ tabId });
  } catch (error: unknown) {
    console.error(
      `[network-logger] detach on user stop failed on tab ${tabId}: ${message(error)}`,
    );
  }
}

// Without an in-memory recording (a failed resume, or a retry after a
// failed write) the debugger may still be attached; detach it if so.
async function detachIfAttached(tabId: number): Promise<void> {
  const target = (await chrome.debugger.getTargets()).find(
    (t) => t.tabId === tabId,
  );
  if (target?.attached === true) await detachForUserStop(tabId);
}

async function flushActive(reason: StopReason, current: Active): Promise<void> {
  try {
    // Pending body fetches need the debugger, so detach afterwards.
    await current.log.finish();
    await Promise.all([...current.appends]);
    if (current.appendErrors.length > 0) {
      throw new Error(
        `${current.appendErrors.length} log entries could not be saved: ${message(current.appendErrors[0])}`,
      );
    }
  } finally {
    // For tab-closed and detached, Chrome has already ended the session.
    if (reason === "user") await detachForUserStop(current.state.tabId);
  }
}

async function finishAndWrite(reason: StopReason): Promise<StopResult> {
  // A resume still loading state would otherwise set up the recording
  // after this stop and leave the debugger attached. Its failure is
  // reported by whoever called resumeIfRecording; stopping goes on from
  // the persisted state either way.
  if (resuming !== undefined) await resuming.catch(() => undefined);
  const current = active;
  active = undefined;
  const state = current?.state ?? (await loadState());
  if (state === undefined) throw new Error("No recording in progress");
  if (current !== undefined) await flushActive(reason, current);
  else if (reason === "user") await detachIfAttached(state.tabId);
  const entries = await readEntries();
  const result: StopResult = {
    reason,
    written: entries.length > 0,
    entryCount: entries.length,
    folder: state.folder,
    fileName: state.fileName,
  };
  // Clear only once the download has completed, so a failed write keeps
  // the buffer and state and a later stop can retry.
  if (result.written) await writeLog(state.folder, state.fileName, entries);
  await clearAll();
  return result;
}

export function stopRecording(reason: StopReason): Promise<StopResult> {
  if (stopping !== undefined) return stopping;
  stopping = finishAndWrite(reason)
    .catch((error: unknown) => {
      console.error(
        `[network-logger] stopping the recording (${reason}) failed: ${message(error)}`,
      );
      throw error;
    })
    .finally(() => {
      stopping = undefined;
    });
  return stopping;
}

export async function isRecording(): Promise<boolean> {
  // The resume's failure is reported by whoever called resumeIfRecording.
  if (resuming !== undefined) await resuming.catch(() => undefined);
  return (await loadState()) !== undefined;
}

// Returns the reason to auto-stop when the persisted recording is dead.
// The stop itself runs after `resuming` settles, because stopRecording
// waits for the resume.
async function resume(): Promise<StopReason | undefined> {
  // A stop already under way owns the recording; setting `active` now
  // would bring it back to life after that stop cleared it.
  if (active !== undefined || stopping !== undefined) return undefined;
  const state = await loadState();
  if (state === undefined) return undefined;
  const target = (await chrome.debugger.getTargets()).find(
    (t) => t.tabId === state.tabId,
  );
  if (target === undefined || !target.attached) {
    // The tab closed or the debugger went away while the worker was not
    // running: write what was captured.
    return target === undefined ? "tab-closed" : "detached";
  }
  const entries = await readEntries();
  // Use the highest seq, not the count: requests in flight when the worker
  // stopped are lost and leave gaps.
  const startSeq =
    entries.length === 0 ? 0 : entries[entries.length - 1].seq + 1;
  active = newActive(state, startSeq);
  return undefined;
}

// Call at service worker start. Picks up a recording persisted by an
// earlier worker instance; a no-op when nothing was recording.
export async function resumeIfRecording(): Promise<void> {
  registerListeners();
  if (resuming === undefined) {
    resuming = resume().finally(() => {
      resuming = undefined;
    });
  }
  const deadReason = await resuming;
  // A stop requested meanwhile (a user click) already writes the file.
  if (deadReason !== undefined && stopping === undefined) {
    await autoStop(deadReason);
  }
}
