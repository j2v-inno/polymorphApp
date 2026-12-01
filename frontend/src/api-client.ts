import { BACKEND_URL } from './config';
import { getAppToken, NoAppTokenError, tabSessionOver } from './host';
import type { LaunchedContext } from './task-context';
import type { TaskContext } from './types';

/** Calls the Fluid App Backend only — this app never talks to uw-be from the browser (§2). */

// What the operator reads when Orion issues no app token. Nothing is sent
// without one and nothing is retried: they act on it, or reopen the task.
const NO_APP_TOKEN: Record<string, string> = {
  file_not_yours: 'You no longer have this file in process in Orion. Reopen it from Orion to carry on.',
  cannot_register: 'You can no longer register files at this task in Orion.',
  app_inactive: 'This app has been switched off in Orion. Ask your Orion admin.',
};

function noAppTokenMessage(err: unknown): string {
  const reason = err instanceof NoAppTokenError ? err.reason : 'unavailable';
  return NO_APP_TOKEN[reason] ?? `Orion did not confirm who you are (${reason}). Open this task from Orion and try again.`;
}

/**
 * What a call reads when this app's server gave no answer at all (down,
 * connection refused or reset). An ordinary failed result, so every screen
 * shows it and lets the operator press again.
 */
export const NO_ANSWER = "Transapp's server did not answer. Try again.";

export interface BackendResult<T> {
  ok: boolean;
  data: T | null;
  error: string | null;
}

interface RequestOptions {
  method?: 'GET' | 'POST';
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  formData?: FormData;
}

async function callBackend<T>(path: string, opts: RequestOptions = {}): Promise<BackendResult<T>> {
  // new URL(path, BACKEND_URL) is wrong whenever BACKEND_URL has its own path
  // (e.g. deployed under /ext/app/api): a leading "/" on `path` makes the
  // WHATWG URL parser treat it as absolute-from-origin, silently discarding
  // BACKEND_URL's own path entirely (https://host/ext/app/api + /api/x
  // resolves to https://host/api/x, not .../ext/app/api/api/x — the latter
  // is what nginx's prefix-stripping proxy actually expects on the deployed
  // path, matching the plain http://localhost:4100/api/x shape locally
  // since there BACKEND_URL has no path to lose in the first place).
  // Plain string concatenation avoids that resolution behavior entirely.
  const url = new URL(BACKEND_URL.replace(/\/+$/, '') + path);
  if (opts.query) {
    for (const [key, value] of Object.entries(opts.query)) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
  }

  // Asked before every request and never kept here: Orion's page hands back
  // the one it holds, and a fresh one when that is about to expire.
  let appToken: string;
  try {
    appToken = await getAppToken();
  } catch (err) {
    return { ok: false, data: null, error: noAppTokenMessage(err) };
  }
  const headers: Record<string, string> = { Authorization: `Bearer ${appToken}` };

  let body: BodyInit | undefined;
  if (opts.formData) {
    body = opts.formData;
  } else if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }

  let response: Response;
  try {
    response = await fetch(url.toString(), { method: opts.method ?? 'GET', headers, body });
  } catch {
    return { ok: false, data: null, error: NO_ANSWER };
  }
  const json = (await response.json().catch(() => ({}))) as { ok?: boolean; data?: T; error?: string; code?: string };

  // The server ended this tab's session: the operator held, finished or sent
  // back the file, or the session ran out. The tab says so and stops, as it
  // does for a stale link; the screen that made this call is on its way out.
  if (json.code === 'stale_link' && tabSessionOver()) {
    return { ok: false, data: null, error: 'Open this task from Orion.' };
  }

  if (!response.ok || json.ok === false) {
    return { ok: false, data: null, error: json.error ?? `request failed (HTTP ${response.status})` };
  }
  return { ok: true, data: json.data ?? null, error: null };
}

// A tab keeps its session for a reload, and only for itself: sessionStorage
// is per tab, so a link copied into another tab or browser starts from the
// code again and Orion is asked afresh.
const tabSessionKey = (ct: string) => `transapp:tab-session:${ct}`;

function storedTabSession(ct: string): string | undefined {
  try {
    return window.sessionStorage.getItem(tabSessionKey(ct)) ?? undefined;
  } catch {
    return undefined;
  }
}

export interface LaunchResult extends BackendResult<{ session: string; context: LaunchedContext }> {
  /**
   * The link has gone stale: Orion does not know the code or it has expired,
   * or the operator no longer has the work. Nothing broke, and the tab does
   * not ask again with the same code. Unset for every other failure.
   */
  stale?: boolean;
}

/**
 * Opened by Orion in its own tab: hands the launch code from the link to this
 * app's server, which exchanges it with Orion. The answer is a session for
 * this tab (the bearer for every call after) and the work Orion opened the
 * tab for. Sent with no bearer: this is where the tab gets one.
 */
export async function startFromLaunchCode(ct: string): Promise<LaunchResult> {
  const url = BACKEND_URL.replace(/\/+$/, '') + '/api/launch';

  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ct, session: storedTabSession(ct) }),
    });
  } catch {
    return { ok: false, data: null, error: 'Could not reach this app\'s server.' };
  }

  const json = (await response.json().catch(() => ({}))) as {
    ok?: boolean;
    data?: { session: string; context: LaunchedContext };
    error?: string;
    code?: string;
  };
  if (!response.ok || json.ok === false || !json.data) {
    return {
      ok: false,
      data: null,
      error: json.error ?? `request failed (HTTP ${response.status})`,
      stale: json.code === 'stale_link',
    };
  }

  try {
    window.sessionStorage.setItem(tabSessionKey(ct), json.data.session);
  } catch {
    // Without it a reload exchanges the code again, which Orion allows.
  }
  return { ok: true, data: json.data, error: null };
}

/** §3.3 — re-validate a raw context pointer before rendering any mode screen. */
export function revalidateTaskContext(pointer: TaskContext): Promise<BackendResult<TaskContext>> {
  return callBackend<TaskContext>('/api/task-context/resolve', { method: 'POST', body: pointer });
}

// ---------------------------------------------------------------------------
// §6.1 /acquisition
// ---------------------------------------------------------------------------

export interface AcquisitionResult {
  fileId: number;
  taskUid: string;
  gate: { isTextExtractable: boolean; totalPages: number; extractedCharCount: number };
  gateMode: 'flag' | 'reject';
}

export function registerAndUploadAcquisition(
  taskContext: TaskContext,
  file: File,
): Promise<BackendResult<AcquisitionResult>> {
  const formData = new FormData();
  formData.append('file', file);
  formData.append('projectCode', taskContext.projectCode);
  formData.append('workflowId', taskContext.workflowId !== undefined ? String(taskContext.workflowId) : '');
  // workflowCode (e.g. "MAINFLOW") — NOT taskCode (the mode key, e.g. "ACQUISITION").
  // firstTaskUid must be the real task_uid string, NOT the internal numeric taskId.
  formData.append('workflowCode', taskContext.workflowCode ?? '');
  formData.append('firstTaskUid', taskContext.taskUid ?? '');
  formData.append('fileName', file.name);
  // jobId/batchId don't exist yet for a fresh "register new file" launch (no file yet) —
  // taskId + a timestamp is unique enough for this identifier's purpose.
  formData.append('fileUniqueIdentifier', `${taskContext.taskId}-${file.name}-${Date.now()}`);
  // The operator, so the registration is theirs: Orion's register page lists
  // what an operator registered by the file_task_users row this creates.
  if (Number.isFinite(taskContext.userId)) formData.append('userId', String(taskContext.userId));
  return callBackend<AcquisitionResult>('/api/acquisition/register-and-upload', { method: 'POST', formData });
}

// ---------------------------------------------------------------------------
// /bulk-registration — another content-acquisition entry point, not in
// FLUID_APP_DEV_CONTEXT.md's original §6. Takes a spreadsheet (one row per
// file to register) instead of a single manual upload; every row gets the
// same placeholder PDF, with a filename and metadata picked from the sheet's
// own columns. See README.md's "Bulk registration" section.
// ---------------------------------------------------------------------------

export interface ParsedSheet {
  sheetId: string;
  columns: string[];
  rowCount: number;
}

export function parseBulkRegistrationSheet(file: File): Promise<BackendResult<ParsedSheet>> {
  const formData = new FormData();
  formData.append('file', file);
  return callBackend<ParsedSheet>('/api/bulk-registration/parse', { method: 'POST', formData });
}

/** Distinct values a column actually takes across the sheet — backs the routing-rule picker (one input per real value, not free text, to avoid typos against a large sheet). */
export function getBulkRegistrationColumnValues(sheetId: string, column: string): Promise<BackendResult<{ values: string[] }>> {
  return callBackend(`/api/bulk-registration/${sheetId}/column-values`, { method: 'GET', query: { column } });
}

export interface BulkRegistrationRowResult {
  rowIndex: number;
  fileName: string;
  fileId?: number;
  ok: boolean;
  error?: string;
}

export interface BulkRegistrationResult {
  total: number;
  succeeded: number;
  failed: number;
  rows: BulkRegistrationRowResult[];
}

export interface StartBulkRegistrationOptions {
  workflowCode: string;
  sheetId: string;
  fileNameColumn: string;
  metadataColumns: string[];
  /** Caps how many of the sheet's rows (in row order) get registered. Omit to process every row. */
  limit?: number;
  /** Which column's value picks a per-row completion target task (e.g. route Grad-level rows to one team's task, Undergrad to another). Omit for the original single-destination behavior. */
  routingColumn?: string;
  /** Column value -> target task_uid. Must cover every value routingColumn actually takes — the backend validates this upfront and rejects the whole run (before touching any row) if any value is unmapped. */
  routingRules?: Record<string, string>;
}

export function startBulkRegistration(
  taskContext: TaskContext,
  options: StartBulkRegistrationOptions,
): Promise<BackendResult<BulkRegistrationResult>> {
  return callBackend<BulkRegistrationResult>('/api/bulk-registration/start', {
    method: 'POST',
    body: {
      projectCode: taskContext.projectCode,
      workflowCode: options.workflowCode,
      workflowId: taskContext.workflowId,
      firstTaskUid: taskContext.taskUid,
      sheetId: options.sheetId,
      fileNameColumn: options.fileNameColumn,
      metadataColumns: options.metadataColumns,
      limit: options.limit,
      routingColumn: options.routingColumn,
      routingRules: options.routingRules,
      userId: taskContext.userId,
    },
  });
}

export interface BulkRegistrationStatus {
  phase: string;
  total: number;
  completed: number;
  failed: number;
}

/** Polled while startBulkRegistration's request is in flight — same in-process progress the backend resumes from on retry (see batch-split's own status-polling). */
export function getBulkRegistrationStatus(sheetId: string): Promise<BackendResult<BulkRegistrationStatus>> {
  return callBackend(`/api/bulk-registration/status/${sheetId}`);
}

// ---------------------------------------------------------------------------
// §6.2 /qualification
// ---------------------------------------------------------------------------

/** An earlier task the file may be sent back to, as Orion lists it in the task's Flow Back settings. */
export interface FlowBackTarget {
  task_id: number;
  task_name: string;
  file_task_id: number;
}

export interface QualificationContext {
  id: number;
  task_uid: string;
  file_name: string;
  /** Confirmed field name from get-task-next-file-with-start — NOT file_download_url. Can be null even for a legitimately-uploaded file; see backend/src/routes/qualification.ts. */
  input_download_url?: string | null;
  meta_data?: Record<string, unknown> | null;
  /** Where Rework may send the file. Empty when the task has no Flow Back settings. */
  flow_back_targets?: FlowBackTarget[];
}

export function getQualificationContext(taskContext: TaskContext, workflowCode: string): Promise<BackendResult<QualificationContext>> {
  return callBackend<QualificationContext>('/api/qualification/context', {
    method: 'GET',
    query: {
      projectId: taskContext.projectId,
      projectCode: taskContext.projectCode,
      workflowCode,
      workflowId: taskContext.workflowId,
      taskId: taskContext.taskId,
      fileId: taskContext.fileId,
      jobId: taskContext.jobId,
    },
  });
}

export function postPagesViewed(taskContext: TaskContext, taskUid: string, pagesViewed: number[]): Promise<BackendResult<null>> {
  return callBackend<null>('/api/qualification/pages-viewed', {
    method: 'POST',
    body: {
      projectCode: taskContext.projectCode,
      workflowId: taskContext.workflowId,
      taskUid,
      fileId: taskContext.fileId,
      jobId: taskContext.jobId,
      pagesViewed,
    },
  });
}

export function updateQualificationMetadata(
  taskContext: TaskContext,
  taskUid: string,
  metaData: Record<string, string>,
): Promise<BackendResult<null>> {
  return callBackend<null>('/api/qualification/metadata', {
    method: 'POST',
    body: {
      projectCode: taskContext.projectCode,
      workflowId: taskContext.workflowId,
      taskUid,
      fileId: taskContext.fileId,
      jobId: taskContext.jobId,
      metaData,
    },
  });
}

export type QualificationOutcome = 'clean' | 'rework' | 'archive';

export function completeQualification(
  taskContext: TaskContext,
  taskUid: string,
  outcome: QualificationOutcome,
  pagesWithErrors: number[],
  flowbackReason?: string,
  flowBackToFileTaskId?: number,
): Promise<BackendResult<{ outcome: QualificationOutcome }>> {
  return callBackend('/api/qualification/complete', {
    method: 'POST',
    body: {
      projectId: taskContext.projectId,
      projectCode: taskContext.projectCode,
      workflowId: taskContext.workflowId,
      taskId: taskContext.taskId,
      taskUid,
      fileId: taskContext.fileId,
      jobId: taskContext.jobId,
      pagesWithErrors,
      outcome,
      flowbackReason,
      flowBackToFileTaskId,
      userId: taskContext.userId,
    },
  });
}

/**
 * Fetches the raw text of this task's file via the backend (avoids the browser
 * hitting CORS on the presigned S3/MinIO URL directly). Used for the
 * structured-content viewer when meta_data.content_format is 'xml'|'json'
 * instead of the PDF iframe. Sends the task context, not a URL — the backend
 * resolves the file's download URL itself, so a caller can't point it anywhere
 * else.
 */
export function fetchQualificationContent(taskContext: TaskContext, workflowCode: string): Promise<BackendResult<{ content: string }>> {
  return callBackend<{ content: string }>('/api/qualification/content', {
    method: 'GET',
    query: {
      projectId: taskContext.projectId,
      projectCode: taskContext.projectCode,
      workflowCode,
      taskId: taskContext.taskId,
      fileId: taskContext.fileId,
      jobId: taskContext.jobId,
    },
  });
}

// ---------------------------------------------------------------------------
// §6.3 /batch
// ---------------------------------------------------------------------------

export type SplitMethod = 'equal-pages' | 'by-chapter';
export type ChapterDetectionMethod = 'outline' | 'text-scan' | 'equal-pages';

export interface BatchSplitChild {
  fileId: number;
  taskUid: string;
  splitIndex: number;
  pageNumbers: number[];
  routedTo: 'manual-fix' | 'download-ready' | 'transformation';
  label?: string;
}

export interface BatchSplitResult {
  children: BatchSplitChild[];
  splitMethod: SplitMethod;
  /** True when by-chapter was requested but no chapters were found any way, so it fell back to equal-pages. */
  usedFallback: boolean;
  /** How chapters were actually found — only present when splitMethod is 'by-chapter'. */
  detectionMethod?: ChapterDetectionMethod;
}

export function splitBatch(
  taskContext: TaskContext,
  workflowCode: string,
  splitMethod: SplitMethod,
): Promise<BackendResult<BatchSplitResult>> {
  return callBackend('/api/batch/split', {
    method: 'POST',
    body: {
      projectId: taskContext.projectId,
      projectCode: taskContext.projectCode,
      workflowCode,
      workflowId: taskContext.workflowId,
      taskId: taskContext.taskId,
      jobId: taskContext.jobId,
      batchId: taskContext.batchId,
      fileId: taskContext.fileId,
      fileName: taskContext.fileName ?? `file-${taskContext.fileId}.pdf`,
      userId: taskContext.userId,
      splitMethod,
    },
  });
}

export interface BatchSplitStatus {
  phase: string;
  totalChunks: number;
  chunksReleased: number;
  parentCompleted: boolean;
}

/** Polled while splitBatch's request is in flight — same in-process progress the backend resumes from on retry. */
export function getBatchSplitStatus(fileId: number): Promise<BackendResult<BatchSplitStatus>> {
  return callBackend(`/api/batch/split-status/${fileId}`);
}

// ---------------------------------------------------------------------------
// /transformation — new task, not in FLUID_APP_DEV_CONTEXT.md's original §6
// (see README.md's "Transformation" section for the deliberate scope change)
// ---------------------------------------------------------------------------

export type TransformFormat = 'xml' | 'json';

export interface TransformResult {
  fileId: number;
  taskUid: string;
  format: TransformFormat;
  pageCount: number;
}

export function transformFile(
  taskContext: TaskContext,
  workflowCode: string,
  format: TransformFormat,
): Promise<BackendResult<TransformResult>> {
  return callBackend('/api/transformation/transform', {
    method: 'POST',
    body: {
      projectId: taskContext.projectId,
      projectCode: taskContext.projectCode,
      workflowCode,
      workflowId: taskContext.workflowId,
      taskId: taskContext.taskId,
      jobId: taskContext.jobId,
      batchId: taskContext.batchId,
      fileId: taskContext.fileId,
      fileName: taskContext.fileName,
      format,
      userId: taskContext.userId,
    },
  });
}

// ---------------------------------------------------------------------------
// §6.4 /download
// ---------------------------------------------------------------------------

export interface DownloadLink {
  fileId: number;
  ok: boolean;
  downloadUrl: string | null;
  fileName: string | null;
  status: string | null;
  error: string | null;
}

export function getDownloadLinks(
  taskContext: TaskContext,
  workflowCode: string,
  fileIds: number[],
): Promise<BackendResult<{ links: DownloadLink[] }>> {
  return callBackend('/api/download', {
    method: 'GET',
    query: {
      projectId: taskContext.projectId,
      projectCode: taskContext.projectCode,
      workflowCode,
      workflowId: taskContext.workflowId,
      taskId: taskContext.taskId,
      fileIds: fileIds.join(','),
    },
  });
}

// ---------------------------------------------------------------------------
// Sample review (Orion sampling batches)
// ---------------------------------------------------------------------------

export interface SamplingBatchSummary {
  uid: string;
  status: 'in_review' | 'released' | string;
  reviewer: string | null;
  assigned_at: string | null;
  file_count: number;
  sample_count: number;
  pending_count: number;
  approved_count: number;
  rejected_count: number;
  ready_for_release: boolean;
  release_error: string | null;
  created_at: string;
  released_at: string | null;
}

export interface SamplingBatchFile {
  file_id: number;
  file_name: string;
  file_status: string | null;
  is_sampled: boolean;
  review_status: 'pending' | 'approved' | 'rejected' | null;
  reviewed_by: string | null;
  reviewed_at: string | null;
  review_comment: string | null;
  reject_count: number;
  removed: boolean;
}

export function listSamplingBatches(): Promise<BackendResult<{ batches: SamplingBatchSummary[]; taskCode: string }>> {
  return callBackend('/api/sampling-review/batches');
}

export function getSamplingBatch(uid: string): Promise<BackendResult<SamplingBatchSummary & { files: SamplingBatchFile[] }>> {
  return callBackend(`/api/sampling-review/batches/${encodeURIComponent(uid)}`);
}

/** The sample Orion has the reviewer on now. */
export interface NextSample {
  batch_uid: string;
  file_id: number;
  file_name: string;
  file_status: string;
  sampled_position: number;
  sample_count: number;
  reject_count: number;
  review_comment: string | null;
  reviewer: string;
}

/** The reviewer's current sample and its content; null when no batch is waiting. The first call assigns a batch. */
export function getNextSample(): Promise<BackendResult<{ sample: NextSample; fileName: string; content: string } | null>> {
  return callBackend('/api/sampling-review/next', { method: 'POST' });
}

export function reviewSample(
  fileId: number,
  decision: 'approve' | 'reject',
  comment?: string,
): Promise<BackendResult<{ batchUid: string }>> {
  return callBackend(`/api/sampling-review/samples/${fileId}/${decision}`, {
    method: 'POST',
    body: decision === 'reject' ? { comment } : {},
  });
}

/** Cuts batches from the files waiting at the sampling task now, instead of waiting for Orion's scheduler. */
export function createSamplingBatches(): Promise<BackendResult<{ created: number; waitingCount: number }>> {
  return callBackend('/api/sampling-review/create', { method: 'POST' });
}

export function releaseSamplingBatches(): Promise<
  BackendResult<{ released: Array<{ uid: string; routed: number }>; failed: Array<{ uid: string; error: string }> }>
> {
  return callBackend('/api/sampling-review/release', { method: 'POST' });
}

// ---------------------------------------------------------------------------
// Put on hold, from a work screen the queue opened
// ---------------------------------------------------------------------------

/** Orion's limit for a hold reason (backend `docs/api/file-status-update.md`). */
export const HOLD_REASON_MAX = 500;

/**
 * Puts the file on hold in Orion, as the operator, with her reason. The server
 * holds only the file Orion's app token covers, resuming it first if she had
 * paused it.
 */
export function holdFile(taskContext: TaskContext, reason: string): Promise<BackendResult<null>> {
  return callBackend<null>('/api/hold', {
    method: 'POST',
    body: {
      reason,
      projectCode: taskContext.projectCode,
      taskUid: taskContext.taskUid,
      fileId: taskContext.fileId,
    },
  });
}
