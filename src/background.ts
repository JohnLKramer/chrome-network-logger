import { errorText, stoppedMessage } from "./messages";
import {
  isRecording,
  registerListeners,
  resumeIfRecording,
  startRecording,
  stopRecording,
  type AutoStopEvent,
} from "./recorder";

const NOTIFICATION_ICON = "icons/icon-128.png";

function showRecording(): void {
  chrome.action.setBadgeText({ text: "●" });
  chrome.action.setBadgeBackgroundColor({ color: "#d93025" });
}

function clearBadge(): void {
  chrome.action.setBadgeText({ text: "" });
}

function notify(title: string, message: string): void {
  chrome.notifications.create({
    type: "basic",
    iconUrl: NOTIFICATION_ICON,
    title,
    message,
  });
}

let failureShown = false;

function showFailure(what: string, error: unknown): void {
  failureShown = true;
  const text = errorText(error);
  console.error(`[network-logger] ${what}: ${text}`);
  chrome.action.setBadgeText({ text: "ERR" });
  chrome.action.setBadgeBackgroundColor({ color: "#e8710a" });
  notify(`Network Logger: ${what}`, text);
}

function onAutoStop(event: AutoStopEvent): void {
  if (event.result === undefined) {
    showFailure("could not save the log", event.error);
    return;
  }
  clearBadge();
  notify("Network Logger stopped", stoppedMessage(event.result));
}

async function toggle(tab: chrome.tabs.Tab): Promise<void> {
  if (await isRecording()) {
    try {
      const result = await stopRecording("user");
      clearBadge();
      notify("Network Logger stopped", stoppedMessage(result));
    } catch (error: unknown) {
      showFailure("could not save the log", error);
    }
    return;
  }
  if (tab.id === undefined) {
    showFailure("could not start", new Error("The clicked tab has no id"));
    return;
  }
  try {
    await startRecording(tab.id);
    showRecording();
  } catch (error: unknown) {
    showFailure("could not start", error);
  }
}

// Top level, so the listeners exist whenever Chrome wakes the worker.
registerListeners(onAutoStop);
chrome.action.onClicked.addListener((tab) => void toggle(tab));

resumeIfRecording()
  .then(async () => {
    if (!failureShown && (await isRecording())) showRecording();
  })
  .catch((error: unknown) => showFailure("could not resume recording", error));
