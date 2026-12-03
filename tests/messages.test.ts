import { describe, expect, it } from "vitest";
import { errorText, stoppedMessage } from "../src/messages";
import type { StopResult } from "../src/recorder";

const base: StopResult = {
  reason: "user",
  written: true,
  entryCount: 3,
  folder: "my-site",
  fileName: "2026-12-03T10-00-session-example-com.jsonl",
};

describe("stoppedMessage", () => {
  it("names the written file and entry count", () => {
    expect(stoppedMessage(base)).toBe(
      "Saved 3 requests to Downloads/network-logs/my-site/2026-12-03T10-00-session-example-com.jsonl",
    );
  });

  it("uses singular for one request", () => {
    expect(stoppedMessage({ ...base, entryCount: 1 })).toContain(
      "Saved 1 request to",
    );
  });

  it("says no requests were captured when nothing was written", () => {
    expect(stoppedMessage({ ...base, written: false, entryCount: 0 })).toBe(
      "No requests captured; no file written",
    );
  });

  it("explains why an automatic stop happened", () => {
    expect(stoppedMessage({ ...base, reason: "tab-closed" })).toMatch(
      /^Tab closed\. Saved/,
    );
    expect(stoppedMessage({ ...base, reason: "detached" })).toMatch(
      /^Debugger detached\. Saved/,
    );
  });
});

describe("errorText", () => {
  it("uses the message of an Error", () => {
    expect(errorText(new Error("boom"))).toBe("boom");
  });

  it("stringifies anything else", () => {
    expect(errorText("plain")).toBe("plain");
  });
});
