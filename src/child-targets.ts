import { AUTO_ATTACH, NETWORK_ENABLE, message, sendCommand } from "./cdp";

// Chrome's errors when the target or session went away before the command
// ran: a removed iframe, say. Nothing is lost, so these are only logged.
const TARGET_GONE = /no target|not found|no session/i;

// Sets up a child session (iframe, worker) that Target.setAutoAttach
// attached: records its traffic and auto-attaches its own children. Runs
// in the background; a failure that is not the target going away is
// passed to `warn`, because that child's traffic may be missing.
export function setUpChildSession(
  tabId: number,
  sessionId: string,
  isGone: () => boolean,
  warn: (text: string) => void,
): void {
  const target = { tabId, sessionId };
  const steps: [string, object][] = [
    ["Network.enable", NETWORK_ENABLE],
    ["Target.setAutoAttach", AUTO_ATTACH],
  ];
  for (const [method, params] of steps) {
    sendCommand(target, method, params).catch((error: unknown) => {
      const text = message(error);
      console.error(`[network-logger] child target setup: ${text}`);
      if (isGone() || TARGET_GONE.test(text)) return;
      warn(`Traffic from a frame or worker may be missing: ${text}`);
    });
  }
}
