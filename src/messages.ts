import type { StopResult } from "./recorder";

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const REASON_PREFIX: Record<StopResult["reason"], string> = {
  user: "",
  "tab-closed": "Tab closed. ",
  detached: "Debugger detached. ",
};

export function stoppedMessage(result: StopResult): string {
  const prefix = REASON_PREFIX[result.reason];
  if (!result.written) return `${prefix}No requests captured; no file written`;
  const noun = result.entryCount === 1 ? "request" : "requests";
  return `${prefix}Saved ${result.entryCount} ${noun} to Downloads/network-logs/${result.folder}/${result.fileName}`;
}
