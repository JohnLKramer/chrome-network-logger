import {
  AUTO_ATTACH,
  NETWORK_ENABLE,
  PROTOCOL_VERSION,
  fetchBody,
  fetchPostData,
  message,
  sendCommand,
} from "./cdp";
import { setUpChildSession } from "./child-targets";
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
  | {
      kind: "stopped";
      reason: StopReason;
      result: StopResult;
      error?: undefined;
    }
  | { kind: "stopped"; reason: StopReason; error: unknown; result?: undefined };

// Something went wrong that leaves a gap in the log while recording goes
// on (a child frame whose traffic could not be enabled, say).
export type WarningEvent = { kind: "warning"; message: string };

export type RecorderEvent = AutoStopEvent | WarningEvent;

type Active = {
  state: RecordingState;
  log: NetworkLog;
  appends: Set<Promise<void>>;
  appendErrors: unknown[];
  // Child sessions Chrome has reported detached.
  goneSessions: Set<string>;
};

let active: Active | undefined;
let starting = false;
let stopping: Promise<StopResult> | undefined;
let resuming: Promise<StopReason | undefined> | undefined;
let listenersRegistered = false;
let report: (event: RecorderEvent) => void = () => {};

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
  return { state, log, appends, appendErrors, goneSessions: new Set() };
}

// Events that arrive while a restarted worker is still loading its
// persisted recording are queued behind the resume, in arrival order.
function whenReady(run: () => void): void {
  if (resuming === undefined) run();
  else resuming.then(run, run);
}

function handleEvent(
  source: chrome.debugger.DebuggerSession,
  method: string,
  params?: { [key: string]: unknown },
): void {
  whenReady(() => {
    if (active === undefined || source.tabId !== active.state.tabId) return;
    const current = active;
    if (method === "Target.attachedToTarget") {
      const sessionId = String(params?.sessionId);
      setUpChildSession(
        current.state.tabId,
        sessionId,
        () => current.goneSessions.has(sessionId),
        (text) => report({ kind: "warning", message: text }),
      );
      return;
    }
    if (method === "Target.detachedFromTarget") {
      const sessionId = String(params?.sessionId);
      current.goneSessions.add(sessionId);
      current.log.flushSession(sessionId);
      return;
    }
    current.log.handle(method, params, source.sessionId);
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
// registered for recorder events so it can notify the user.
async function autoStop(reason: StopReason): Promise<void> {
  try {
    const result = await stopRecording(reason);
    report({ kind: "stopped", reason, result });
  } catch (error: unknown) {
    report({ kind: "stopped", reason, error });
  }
}

// Call at the top level of the service worker so Chrome can wake it for
// these events. Safe to call repeatedly: listeners are added only once, and
// a passed callback replaces the previous one. The callback hears about
// automatic stops and about warnings while recording goes on.
export function registerListeners(
  onEvent?: (event: RecorderEvent) => void,
): void {
  if (onEvent !== undefined) report = onEvent;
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
    await sendCommand({ tabId }, "Target.setAutoAttach", AUTO_ATTACH);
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
    // Entries without a saved state (a crash between clearing the state
    // and the entries, say) must not leak into this log.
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
