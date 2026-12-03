import type { LogEntry } from "./network-log";

export type RecordingState = {
  tabId: number;
  startedAtMs: number;
  folder: string;
  fileName: string;
};

const DB_NAME = "network-logger";
const STORE_NAME = "entries";
const STATE_KEY = "recordingState";

function errorMessage(action: string, error: unknown): Error {
  const reason = error instanceof Error ? error.message : String(error);
  return new Error(`IndexedDB ${action} failed: ${reason}`);
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE_NAME, { keyPath: "seq" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(errorMessage("open", request.error));
    request.onblocked = () =>
      reject(errorMessage("open", "blocked by another connection"));
  });
}

// Opens a fresh connection per call so a restarted service worker never
// depends on a stale handle; resolves once the transaction commits.
async function withStore<T>(
  action: string,
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, mode);
      const request = run(tx.objectStore(STORE_NAME));
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = () => reject(errorMessage(action, tx.error));
      tx.onabort = () => reject(errorMessage(action, tx.error ?? "aborted"));
    });
  } finally {
    db.close();
  }
}

// The state lives in chrome.storage.local, not .session, so it outlives a
// browser restart and an extension reload: the next worker start then
// finds the recording cut off and writes what IndexedDB holds.
export async function saveState(state: RecordingState): Promise<void> {
  await chrome.storage.local.set({ [STATE_KEY]: state });
}

export async function loadState(): Promise<RecordingState | undefined> {
  const result = await chrome.storage.local.get(STATE_KEY);
  return result[STATE_KEY] as RecordingState | undefined;
}

export async function appendEntry(entry: LogEntry): Promise<void> {
  await withStore("append", "readwrite", (s) => s.put(entry));
}

export async function readEntries(): Promise<LogEntry[]> {
  // Keyed by seq, so getAll returns ascending seq order.
  return withStore(
    "read",
    "readonly",
    (s) => s.getAll() as IDBRequest<LogEntry[]>,
  );
}

export async function clearAll(): Promise<void> {
  await chrome.storage.local.remove(STATE_KEY);
  await withStore("clear", "readwrite", (s) => s.clear());
}
