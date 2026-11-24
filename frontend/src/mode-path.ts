/**
 * §9.2 addendum — mode selection was previously taskCode-only, resolved
 * server-side from task_id via the workflow graph. That chain breaks the
 * moment uw-fe's launch URL doesn't carry a valid task_id (several distinct
 * causes hit in practice: an empty next_tasks lookup, a task rename changing
 * nothing code-wise but still confusing which task a human picks when wiring
 * external_app_integration, etc.) — and it's an unnecessary round-trip
 * dependency for something that's really just "which screen do I show."
 *
 * Each task's own `external_app_integration.web_app.url` in uw-be is
 * configured ONCE, per task, with a path matching its mode below (e.g.
 * BATCH_SPLIT's task gets ".../batch-split", never just the bare origin).
 * The path segment is keyed to the mode's own stable identity — the same
 * key modeRegistry uses — not the task's display `name`, which is exactly
 * the field that keeps getting renamed ("batch_split" -> "batching") without
 * changing what the task actually does. Renaming a task in uw-be's admin UI
 * never needs to touch this file or the configured external-app URL.
 */
const PATH_TO_TASK_CODE: Record<string, string> = {
  acquisition: 'ACQUISITION',
  'bulk-registration': 'BULK_REGISTRATION',
  'batch-split': 'BATCH_SPLIT',
  qualification: 'QUALIFICATION',
  transformation: 'TRANSFORMATION',
  download: 'DOWNLOAD',
  'sampling-review': 'SAMPLING_REVIEW',
};

/**
 * LAST non-empty path segment, e.g. "/batch-split" -> "batch-split" — and,
 * critically, "/ext/app/wa/batch-split" (the real deployed shape, nested
 * under the frontend's base path) -> "batch-split" too, not "ext". Using the
 * FIRST segment (the original implementation) silently returned undefined
 * for every mode on every real deployment — never caught before because the
 * App.tsx caller's own `?? state.taskContext.taskCode` fallback happened to
 * paper over it for every mode whose real uw-be task `code` column already
 * matched; confirmed broken via BULK_REGISTRATION, the first mode where that
 * fallback also failed (see task-context.ts's own doc comment on that bug).
 */
export function resolveModeFromPath(pathname: string = window.location.pathname): string | undefined {
  const segments = pathname.split('/').filter((s) => s.length > 0);
  const segment = segments[segments.length - 1];
  return segment ? PATH_TO_TASK_CODE[segment.toLowerCase()] : undefined;
}

/**
 * The queue (`/queue`, on rnd `/ext/app/wa/queue`) is not a task's screen: it
 * shows Orion's External page, the operator's files across all her tasks, in
 * this app's own tab. No task launches it and Orion never names it as an
 * app_screen, so it is kept out of PATH_TO_TASK_CODE and needs no task context.
 *
 * A file she is working from the queue has an address of its own under it,
 * `/queue/file/<file id>`, so the browser's Back returns to the queue.
 */
export function isQueuePath(pathname: string = window.location.pathname): boolean {
  return matchQueue(pathname) !== undefined;
}

/** The file named by a `/queue/file/<id>` address, or undefined on the queue itself. */
export function queueFileFromPath(pathname: string = window.location.pathname): string | undefined {
  return matchQueue(pathname)?.fileId;
}

/** The queue's own address, or a file's under it, kept under the same base path. */
export function queueAddress(fileId?: string, pathname: string = window.location.pathname): string {
  const base = matchQueue(pathname)?.base ?? [];
  return '/' + [...base, 'queue', ...(fileId ? ['file', encodeURIComponent(fileId)] : [])].join('/');
}

function matchQueue(pathname: string): { base: string[]; fileId?: string } | undefined {
  const segments = pathname.split('/').filter((s) => s.length > 0);
  const last = segments.length - 1;
  const at = (index: number) => segments[index]?.toLowerCase();
  if (at(last) === 'queue') return { base: segments.slice(0, last) };
  if (at(last - 2) === 'queue' && at(last - 1) === 'file' && /^\d+$/.test(segments[last] ?? '')) {
    return { base: segments.slice(0, last - 2), fileId: segments[last] };
  }
  return undefined;
}

/**
 * Mounted under a host, the screen arrives as Orion's `app_screen` prop instead
 * of a URL path — and its values are these same path keys, declared on the
 * app's registry row in Orion. An undeclared key comes back unchanged, so
 * App.tsx shows "Unknown mode" rather than silently falling back to uw-be's
 * task `code` column (the lookup that rendered the wrong screen in production).
 */
export function taskCodeForScreen(screen: string): string {
  return PATH_TO_TASK_CODE[screen.toLowerCase()] ?? screen;
}

/**
 * Opened by Orion in a tab or an iframe, the same key arrives as `?app_screen=`
 * on this app's own page address: a Web App has one page address for every
 * task, so the screen can't live in its path. Unlike the prop above, an
 * undeclared or absent key returns undefined, leaving the caller on the path /
 * task_code lookup it had before — a typed-address launch sends no app_screen
 * and must keep resolving exactly as it did.
 */
export function resolveModeFromQuery(search: string = window.location.search): string | undefined {
  const screen = new URLSearchParams(search).get('app_screen');
  return screen ? PATH_TO_TASK_CODE[screen.toLowerCase()] : undefined;
}
