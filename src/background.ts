import { errorText, stoppedMessage } from "./messages";
import {
  isRecording,
  registerListeners,
  resumeIfRecording,
  type AutoStopEvent,
  type StopResult,
} from "./recorder";
import { toggle, type ToggleUi } from "./toggle";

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
  showStopped(event.result);
}

function showStopped(result: StopResult): void {
  clearBadge();
  notify("Network Logger stopped", stoppedMessage(result));
}

const ui: ToggleUi = { showRecording, showStopped, showFailure };

// Top level, so the listeners exist whenever Chrome wakes the worker.
registerListeners(onAutoStop);
chrome.action.onClicked.addListener((tab) => void toggle(tab, ui));

resumeIfRecording()
  .then(async () => {
    if (!failureShown && (await isRecording())) showRecording();
  })
  .catch((error: unknown) => showFailure("could not resume recording", error));
