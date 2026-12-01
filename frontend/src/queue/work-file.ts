import { taskCodeForScreen } from '../mode-path';

/**
 * The screens that can work a file Orion has already started, and finish it
 * through Orion's API: each ends in notifyTaskComplete. The register screens
 * (Content Acquisition, bulk registration) are handed no file, sample review
 * works batches, and Download finishes nothing, so a file started at a task
 * that picked one of them cannot be worked from the queue.
 */
const WORK_SCREENS = new Set(['QUALIFICATION', 'BATCH_SPLIT', 'TRANSFORMATION']);

export const NO_SCREEN_MESSAGE = 'Transapp has no screen for this task.';

/** Orion shows at most 200 characters of a `file-failed` message; keep ours short. */
export function failedMessage(prefix: string, detail: string | null | undefined): string {
  const text = detail?.trim() ? `${prefix}: ${detail.trim()}` : prefix;
  return text.length > 200 ? `${text.slice(0, 199)}…` : text;
}

/** Which screen opens for the task's `app_screen`, or the `file-failed` message when none can. */
export function workScreenFor(appScreen: string | null): { ok: true; taskCode: string } | { ok: false; message: string } {
  const taskCode = appScreen ? taskCodeForScreen(appScreen) : undefined;
  if (!taskCode || !WORK_SCREENS.has(taskCode)) return { ok: false, message: NO_SCREEN_MESSAGE };
  return { ok: true, taskCode };
}
