import {
  isRecording,
  startRecording,
  stopRecording,
  type StopResult,
} from "./recorder";

export type ToggleUi = {
  showRecording(): void;
  showStopped(result: StopResult): void;
  showFailure(what: string, error: unknown): void;
};

// The toolbar click. While a recording is in progress, a click on any tab
// stops it; otherwise the clicked tab starts recording.
export async function toggle(
  tab: chrome.tabs.Tab,
  ui: ToggleUi,
): Promise<void> {
  if (await isRecording()) {
    try {
      ui.showStopped(await stopRecording("user"));
    } catch (error: unknown) {
      ui.showFailure("could not save the log", error);
    }
    return;
  }
  if (tab.id === undefined) {
    ui.showFailure("could not start", new Error("The clicked tab has no id"));
    return;
  }
  try {
    await startRecording(tab.id);
    ui.showRecording();
  } catch (error: unknown) {
    ui.showFailure("could not start", error);
  }
}
