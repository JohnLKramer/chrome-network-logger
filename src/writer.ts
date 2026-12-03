import { kebabCase, uniqueFolderName } from "./naming";
import type { LogEntry } from "./network-log";

const ROOT_FOLDER = "network-logs";

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function lastErrorMessage(): string | undefined {
  const error = chrome.runtime.lastError;
  return error === undefined || error === null
    ? undefined
    : (error.message ?? "unknown error");
}

function toBase64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function searchDownloads(
  filenameRegex: string,
): Promise<chrome.downloads.DownloadItem[]> {
  return new Promise((resolve, reject) => {
    chrome.downloads.search({ filenameRegex }, (items) => {
      const message = lastErrorMessage();
      if (message !== undefined) {
        reject(new Error(`chrome.downloads.search failed: ${message}`));
        return;
      }
      resolve(items);
    });
  });
}

export async function resolveSessionFolder(title: string): Promise<string> {
  const base = kebabCase(title);
  const sep = "[/\\\\]";
  const pattern = `${ROOT_FOLDER}${sep}${escapeRegex(base)}(-\\d+)?${sep}`;
  const items = await searchDownloads(pattern);
  const folderRegex = new RegExp(
    `${ROOT_FOLDER}${sep}(${escapeRegex(base)}(?:-\\d+)?)${sep}`,
  );
  const taken = new Set<string>();
  for (const item of items) {
    const match = folderRegex.exec(item.filename);
    if (match !== null) taken.add(match[1]);
  }
  return uniqueFolderName(base, taken);
}

export const MAX_PART_BYTES = 1_400_000;

const encoder = new TextEncoder();

function partFileName(fileName: string, part: number): string {
  if (part === 1) return fileName;
  const base = fileName.replace(/\.jsonl$/, "");
  return `${base}-part${part}.jsonl`;
}

function byteLength(text: string): number {
  return encoder.encode(text).length;
}

const BODY_FIELDS = ["reqBody", "resBody"] as const;

// One entry must never block the whole log, so an entry too big for a
// part file has its bodies replaced by a marker, largest first.
function fitLine(entry: LogEntry): string {
  let line = `${JSON.stringify(entry)}\n`;
  if (byteLength(line) <= MAX_PART_BYTES) return line;
  const bodies = BODY_FIELDS.filter((field) => entry[field] !== undefined)
    .map((field) => ({
      field,
      bytes: byteLength(JSON.stringify(entry[field])),
    }))
    .sort((a, b) => b.bytes - a.bytes);
  const fitted: LogEntry = { ...entry };
  for (const { field, bytes } of bodies) {
    fitted[field] = `[truncated, original ${bytes} bytes]`;
    line = `${JSON.stringify(fitted)}\n`;
    if (byteLength(line) <= MAX_PART_BYTES) return line;
  }
  throw new Error(
    `Log entry seq ${entry.seq} is ${byteLength(line)} bytes as JSONL even without its bodies, over the ${MAX_PART_BYTES} byte limit for one download file`,
  );
}

function splitIntoParts(entries: LogEntry[]): string[] {
  const parts: string[] = [];
  let current = "";
  let currentBytes = 0;
  for (const entry of entries) {
    const line = fitLine(entry);
    const lineBytes = byteLength(line);
    if (currentBytes + lineBytes > MAX_PART_BYTES) {
      parts.push(current);
      current = "";
      currentBytes = 0;
    }
    current += line;
    currentBytes += lineBytes;
  }
  if (current !== "" || parts.length === 0) parts.push(current);
  return parts;
}

function waitForCompletion(
  downloadId: number,
  filename: string,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = (error?: Error): void => {
      chrome.downloads.onChanged.removeListener(listener);
      if (error === undefined) resolve();
      else reject(error);
    };
    const interrupted = (reason: string | undefined): Error =>
      new Error(
        `chrome.downloads.download of ${filename} was interrupted: ${reason ?? "unknown error"}`,
      );
    const listener = (delta: chrome.downloads.DownloadDelta): void => {
      if (delta.id !== downloadId || delta.state === undefined) return;
      if (delta.state.current === "complete") finish();
      else if (delta.state.current === "interrupted") {
        finish(interrupted(delta.error?.current));
      }
    };
    chrome.downloads.onChanged.addListener(listener);
    // The download may have finished before the listener attached.
    chrome.downloads.search({ id: downloadId }, (items) => {
      const message = lastErrorMessage();
      if (message !== undefined) {
        finish(
          new Error(
            `chrome.downloads.search for ${filename} failed: ${message}`,
          ),
        );
        return;
      }
      const item = items[0];
      if (item === undefined) {
        finish(
          new Error(
            `download ${downloadId} of ${filename} not found after start`,
          ),
        );
      } else if (item.state === "complete") finish();
      else if (item.state === "interrupted") finish(interrupted(item.error));
    });
  });
}

function startDownload(url: string, filename: string): Promise<void> {
  return new Promise<number>((resolve, reject) => {
    chrome.downloads.download(
      { url, filename, conflictAction: "uniquify" },
      (downloadId) => {
        const message = lastErrorMessage();
        if (message !== undefined) {
          reject(
            new Error(
              `chrome.downloads.download of ${filename} failed: ${message}`,
            ),
          );
          return;
        }
        if (downloadId === undefined) {
          reject(
            new Error(
              `chrome.downloads.download of ${filename} returned no download id`,
            ),
          );
          return;
        }
        resolve(downloadId);
      },
    );
  }).then((id) => waitForCompletion(id, filename));
}

export async function writeLog(
  folder: string,
  fileName: string,
  entries: LogEntry[],
): Promise<void> {
  const parts = splitIntoParts(entries);
  const written: string[] = [];
  for (const [index, jsonl] of parts.entries()) {
    const url = `data:application/x-ndjson;base64,${toBase64Utf8(jsonl)}`;
    const filename = `${ROOT_FOLDER}/${folder}/${partFileName(fileName, index + 1)}`;
    try {
      await startDownload(url, filename);
    } catch (error: unknown) {
      if (written.length === 0) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Writing part ${index + 1} of ${parts.length} failed: ${reason}; already written: ${written.join(", ")}`,
      );
    }
    written.push(filename);
  }
}
