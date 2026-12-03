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

export function writeLog(
  folder: string,
  fileName: string,
  entries: LogEntry[],
): Promise<void> {
  const jsonl = entries.map((e) => `${JSON.stringify(e)}\n`).join("");
  const url = `data:application/x-ndjson;base64,${toBase64Utf8(jsonl)}`;
  const filename = `${ROOT_FOLDER}/${folder}/${fileName}`;
  return new Promise((resolve, reject) => {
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
        resolve();
      },
    );
  });
}
