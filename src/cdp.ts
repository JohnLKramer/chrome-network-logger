import { config } from "./config";

export const PROTOCOL_VERSION = "1.3";

// Bodies up to the cap come inline; larger ones are fetched on demand.
export const NETWORK_ENABLE = { maxPostDataSize: config.maxBodyBytes };

// waitForDebuggerOnStart stays false: pausing new targets until they are
// set up risks frames that hang if a setup command is lost.
export const AUTO_ATTACH = {
  autoAttach: true,
  waitForDebuggerOnStart: false,
  flatten: true,
};

export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function sendCommand(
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

export async function fetchBody(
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

export async function fetchPostData(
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
