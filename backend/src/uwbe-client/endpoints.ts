import { absoluteOrionUrl, callUwbe, assertProjectCode } from './http.js';
import type { UwbeResult } from '../types.js';

/**
 * Typed wrappers for every uw-be endpoint this app calls (FLUID_APP_DEV_CONTEXT.md §6).
 * Shapes below are verified against the real controllers (TaskProcessController.php,
 * FileController.php, TaskController.php in uw-be), not just the design doc — several
 * doc-stated field names/params turned out wrong (see inline notes). Anything still
 * marked TODO wasn't directly confirmed; treat it as a plausible guess only.
 */

// ---------------------------------------------------------------------------
// §6.1 /acquisition
// ---------------------------------------------------------------------------

export interface RegisterJobBatchFileParams {
  projectCode: string;
  workflowCode: string;
  firstTaskUid: string;
  fileName: string;
  filePath: string;
  fileUniqueIdentifier: string;
  /**
   * Sent as `file_meta_data` — register_job_batch_file (TaskProcessController.php:1239)
   * is the one endpoint that reads `file_meta_data` rather than `meta_data` (like
   * register-file/update-file-status do). Sending `meta_data` silently drops it.
   */
  metaData?: Record<string, unknown>;
  /**
   * uw-be defaults this to 1 (system) when omitted (TaskProcessController.php:903,
   * `$request->user_id ?? 1`) and that's who ends up "claiming" the file's
   * file_task_users session. If a caller later completes this same file with
   * an explicit different userId (see updateFileStatus's own userId doc
   * comment), the completion UPDATE's `user_id = ?` guard won't match this
   * session at all and uw-be throws the misleading "File is already
   * updated." — confirmed live via bulk-registration.ts. Pass the same
   * userId here that completion will use to keep the whole row's claiming
   * session consistent, rather than leaving this defaulted to system.
   */
  userId?: number;
}

export interface RegisterJobBatchFileResult {
  file_id: number;
  project_id: number;
  job_id: number;
  batch_id: number;
  job_name: string;
  batch_name: string;
  /** Pre-signed S3 PUT target for step 2 of §6.1. */
  file_output_upload_url: string;
  file_output_path: string;
  file_s3_path: string;
}

export function registerJobBatchFile(params: RegisterJobBatchFileParams): Promise<UwbeResult<RegisterJobBatchFileResult>> {
  assertProjectCode(params.projectCode);
  return callUwbe<RegisterJobBatchFileResult>('register-job-batch-file', {
    method: 'POST',
    body: {
      project_code: params.projectCode,
      workflow_code: params.workflowCode,
      first_task_uid: params.firstTaskUid,
      file_name: params.fileName,
      file_path: params.filePath,
      // Confirmed required: without start_task=true, the entire file_output_path/
      // file_s3_path/file_output_upload_url block never runs (TaskProcessController.php:753)
      // — they all come back null even with S3 storage configured correctly.
      start_task: true,
      // Real param is `unique_identifier` — the doc's `file_unique_identifier` doesn't
      // exist on TaskProcessController@register_job_batch_file (uw-be:829-847).
      unique_identifier: params.fileUniqueIdentifier,
      file_meta_data: params.metaData,
      user_id: params.userId,
    },
  });
}

export interface UpdateFileStatusParams {
  projectCode: string;
  // The response to register-job-batch-file/register-file does NOT include a
  // task_uid — the file simply sits at whichever task you passed as
  // first_task_uid. Callers must track/resolve task_uid themselves (e.g. it's
  // the same value you registered with, or resolved via getAllTasks).
  taskUid: string;
  fileId: number;
  previousFileStatus: string;
  /** "C" complete, "O" on-hold (requires onholdReason), etc. */
  fileStatus: string;
  metaData?: Record<string, unknown>;
  onholdReason?: string;
  nextTask?: string;
  /**
   * The task's output file. uw-be refuses to complete a task with
   * `user_should_upload_output = 1` without one ("File data is required to
   * complete this task."), and it is also what the next task finds as its
   * input — uw-be only looks in the immediately previous task's output.
   * Sending it switches the request to multipart.
   */
  fileData?: { bytes: Buffer; fileName: string; contentType?: string };
  /**
   * uw-be defaults this to 1 (system) when omitted — a real gap: the file's
   * open file_task_users session belongs to whoever actually claimed it
   * (uw-fe's real "Assign" action claims as the logged-in user), and the
   * completion UPDATE is guarded on `user_id = ? and file_status_ended is
   * null` matching THAT session. Omitting userId here throws "File is
   * already updated." the moment the claiming user isn't 1 — which every
   * real (non-test-default) uw-fe user is.
   */
  userId?: number;
}

/** Style A (TaskProcessController@update_file_status) — `data` is always null on success. */
export function updateFileStatus(params: UpdateFileStatusParams): Promise<UwbeResult<null>> {
  assertProjectCode(params.projectCode);
  if (params.fileStatus === 'O' && !params.onholdReason) {
    throw new Error('onholdReason is required when fileStatus is "O" (FLUID_APP_DEV_CONTEXT.md §6.1)');
  }
  const fields = {
    project_code: params.projectCode,
    task_uid: params.taskUid,
    file_id: params.fileId,
    previous_file_status: params.previousFileStatus,
    file_status: params.fileStatus,
    meta_data: params.metaData,
    onhold_reason: params.onholdReason,
    next_task: params.nextTask,
    user_id: params.userId,
  };

  if (!params.fileData) {
    return callUwbe<null>('update-file-status', { method: 'POST', body: fields });
  }

  // Multipart can't nest objects, so meta_data goes as a JSON string — which
  // update_file_status json_decodes when it arrives as one.
  const formData = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    formData.append(key, typeof value === 'object' ? JSON.stringify(value) : String(value));
  }
  const { bytes, fileName, contentType } = params.fileData;
  formData.append('file_data', new Blob([bytes], { type: contentType ?? 'application/octet-stream' }), fileName);
  return callUwbe<null>('update-file-status', { method: 'POST', formData });
}

// ---------------------------------------------------------------------------
// §6.2 /qualification
// ---------------------------------------------------------------------------

export interface GetTaskOngoingFileParams {
  projectId: number;
  taskId: number;
  /**
   * Optional — omit to ask "what file does userId currently have active at
   * this task" instead of looking up a known file (fixed uw-be-side to accept
   * this; previously file_id/job_id were required unconditionally, which
   * external-app launch URLs that don't carry a file_id had no way to
   * satisfy). userId is required by uw-be when fileId is omitted.
   */
  fileId?: number;
  jobId?: number;
  userId?: number;
}

export interface TaskOngoingFile {
  file_id: number;
  file_name: string;
  /** Confirmed field (TaskProcessController.php:4099,4220-4223) — NOT `file_download_url`. */
  download_url?: string;
  /** Confirmed — raw storage key, not directly fetchable without signing. */
  s3_file_path?: string;
  /** Confirmed, get-task-ongoing-file only — external-app-integration URL. */
  url_to_open?: string;
  /** Confirmed, get-task-ongoing-file only, present only when return_file_content=1 was passed. */
  file_content?: string;
  /** TODO: not directly confirmed on this row — plausible since file_task links file+task, but verify against a live call. */
  task_uid?: string;
  meta_data?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface GetTaskNextFileWithStartParams {
  projectCode: string;
  taskUid: string;
  fileId: number;
  /**
   * Passed through to uw-be's claim — the claim session (file_task_users) and
   * the later completion (update-file-status, guarded on
   * `user_id = ? and file_status_ended is null`) must belong to the SAME user,
   * otherwise completion fails with "File is already updated."
   * uw-be defaults to user 1 when omitted.
   */
  userId?: number;
}

export interface StartedTaskFile {
  id: number;
  file_name: string;
  job_name: string;
  batch_name: string | null;
  file_task_id: number;
  meta_data: Record<string, unknown> | null;
  job_id: number;
  batch_id: number | null;
  project_id: number;
  task_id: number;
  /** Confirmed field — NOT `download_url` (that's get-task-ongoing-file's naming). Can be null even for a legitimately-uploaded previous-task file — see batch-split.ts notes on input_source_user_task_id. */
  input_download_url?: string | null;
  s3_path?: string | null;
  output_path?: string;
  input_path?: string;
  [key: string]: unknown;
}

/**
 * Style A. `get-task-ongoing-file` only reads an ALREADY-STARTED file_task_users
 * session — it 400s with "Invalid request of file status already completed" if
 * no such session exists yet, which is the normal case the first time a task
 * screen opens for a file that just advanced here via the DAG. This endpoint
 * (TaskProcessController@get_task_next_file_with_start) is what actually
 * creates that session ("claims" the file for a task) and returns its data in
 * the same call — call this when a screen mounts, not get-task-ongoing-file,
 * whose role is closer to "refresh an already-in-progress session."
 */
export async function getTaskNextFileWithStart(params: GetTaskNextFileWithStartParams): Promise<UwbeResult<StartedTaskFile>> {
  assertProjectCode(params.projectCode);
  const result = await callUwbe<{ file: StartedTaskFile }>('get-task-next-file-with-start', {
    method: 'POST',
    body: {
      project_code: params.projectCode,
      task_uid: params.taskUid,
      file_id: params.fileId,
      user_id: params.userId,
    },
  });
  if (!result.ok || !result.data) return { ...result, data: null };
  const file = result.data.file;
  return { ...result, data: { ...file, input_download_url: absoluteOrionUrl(file.input_download_url) } };
}

/** Style A. Real response is `data: { file: {...} }` — unwrapped here so callers get the file row directly. */
export async function getTaskOngoingFile(params: GetTaskOngoingFileParams): Promise<UwbeResult<TaskOngoingFile>> {
  const result = await callUwbe<{ file: TaskOngoingFile }>('get-task-ongoing-file', {
    method: 'GET',
    query: {
      project_id: params.projectId,
      task_id: params.taskId,
      file_id: params.fileId,
      job_id: params.jobId,
      user_id: params.userId,
    },
  });
  if (!result.ok || !result.data) return { ...result, data: null };
  const file = result.data.file;
  return { ...result, data: { ...file, download_url: absoluteOrionUrl(file.download_url as string | undefined) } };
}

export interface GetFileTaskStatusParams {
  projectId: number;
  taskId: number;
  fileId: number;
}

export interface FileTaskStatus {
  /** Orion's id of the operator who has the file at the task. Stays set after a hold or a completion. */
  handled_by?: number | null;
  /** The file's status at the task (`I`, `P`, `O`, `C`, ...). NOT `file_status`, which this row does not carry. */
  file_task_status?: string;
  [key: string]: unknown;
}

/**
 * Style A (TaskProcessController@get_file_task_status). Where a file stands
 * at a task right now: `data: { file: {...} }`, unwrapped here. Confirmed
 * against a live call (2026-10-13) for a Web App task: `handled_by` and
 * `file_task_status` both reach the answer. It answers 404 ("File task not
 * found.") when the file is not active at the task, and 400 ("Invalid
 * file.") for a file the project does not have.
 */
export async function getFileTaskStatus(params: GetFileTaskStatusParams): Promise<UwbeResult<FileTaskStatus>> {
  const result = await callUwbe<{ file: FileTaskStatus }>('get-file-task-status', {
    method: 'GET',
    query: {
      project_id: params.projectId,
      task_id: params.taskId,
      file_id: params.fileId,
    },
  });
  if (!result.ok || !result.data) return { ...result, data: null };
  return { ...result, data: result.data.file };
}

export interface ResolveActiveFileParams {
  projectId: number;
  projectCode: string;
  taskId: number;
  taskUid: string;
  fileId: number;
  jobId?: number;
  /**
   * Must match the user that later completes the file — the claim session
   * created by get-task-next-file-with-start (below) and the completion's
   * guarded UPDATE (update-file-status, matched on user_id) would otherwise
   * diverge, and completion fails with "File is already updated."
   */
  userId?: number;
  /**
   * Orion's contract for this request names an open file (namesOpenFile in
   * middleware/auth.ts): Orion started it as the operator before this app
   * heard of it, from File In Process or from the External page's Process.
   * It is only looked up. If Orion no longer lists it as open, the answer is
   * that refusal, never a fresh start: starting it again would start it
   * twice, or take back a file someone else released.
   */
  alreadyOpen?: boolean;
}

export interface ActiveFileContext {
  meta_data?: Record<string, unknown> | null;
  input_download_url?: string | null;
  s3_path?: string | null;
  taskUid: string;
  [key: string]: unknown;
}

/**
 * Resolves the file for a task screen regardless of whether it's already
 * claimed or not — a real gap this exposed: get-task-next-file-with-start
 * (the original choice, see its own doc comment) only finds YetToStart files,
 * which is correct the first time a file advances here via the DAG with no
 * session yet, but wrong once uw-fe's own "Assign" action has already claimed
 * it (InProgress) before redirecting to this app's external-app launch URL —
 * the real-world case for any task reached that way. Tries
 * get-task-ongoing-file (handles "already claimed") first, falls back to
 * get-task-next-file-with-start (handles "fresh from the DAG, never
 * claimed") — and normalizes the two endpoints' differently-named download
 * URL fields (download_url/s3_file_path vs input_download_url/s3_path) into
 * one shape so callers don't need to care which path resolved it.
 */
export async function resolveActiveFile(params: ResolveActiveFileParams): Promise<UwbeResult<ActiveFileContext>> {
  const ongoing = await getTaskOngoingFile({
    projectId: params.projectId,
    taskId: params.taskId,
    fileId: params.fileId,
    jobId: params.jobId,
    userId: params.userId,
  });
  if (ongoing.ok && ongoing.data) {
    return {
      ok: true,
      error: null,
      httpStatus: ongoing.httpStatus,
      data: {
        ...ongoing.data,
        input_download_url: ongoing.data.download_url as string | null | undefined,
        s3_path: ongoing.data.s3_file_path as string | null | undefined,
        taskUid: params.taskUid,
      },
    };
  }

  if (params.alreadyOpen) {
    return {
      ok: false,
      data: null,
      error: ongoing.error ?? 'Orion no longer lists this file as open for you at this task.',
      httpStatus: ongoing.httpStatus,
    };
  }

  const started = await getTaskNextFileWithStart({
    projectCode: params.projectCode,
    taskUid: params.taskUid,
    fileId: params.fileId,
    userId: params.userId,
  });
  if (!started.ok || !started.data) {
    return {
      ok: false,
      data: null,
      error: started.error ?? ongoing.error ?? 'could not resolve an active file',
      httpStatus: started.httpStatus,
    };
  }
  return {
    ok: true,
    error: null,
    httpStatus: started.httpStatus,
    data: { ...started.data, taskUid: params.taskUid },
  };
}

export interface UpdateFileMetaDataParams {
  projectCode: string;
  taskUid: string;
  fileId: number;
  jobId: number;
  metaData: Record<string, unknown>;
}

/** Style A (TaskProcessController@update_file_meta_data) — `data` is always null on success. Non-audited — use for incidental telemetry like pages_viewed (§6.2 step 2). */
export function updateFileMetaData(params: UpdateFileMetaDataParams): Promise<UwbeResult<null>> {
  assertProjectCode(params.projectCode);
  return callUwbe<null>('update-file-meta-data', {
    method: 'POST',
    body: {
      project_code: params.projectCode,
      task_uid: params.taskUid,
      file_id: params.fileId,
      job_id: params.jobId,
      meta_data: params.metaData,
    },
  });
}

/**
 * One earlier task the file may be sent back to, from `flow_back_targets` in
 * Orion's contract answer (Web Apps 50). `file_task_id` is the file's
 * completed entry there: what flow-back-file-task takes as its target.
 */
export interface FlowBackTarget {
  task_id: number;
  task_name: string;
  file_task_id: number;
}

/** Max length Orion's validator allows for `flowback_reason`. */
export const FLOWBACK_REASON_MAX = 255;

/**
 * Every id comes from Orion's contract answer, never from the browser
 * (Orion backend `docs/api/webapp-contract.md`, "Sending a file back").
 */
export interface FlowBackFileTaskParams {
  projectCode: string;
  jobId: number;
  /** Left out when the file has no batch. */
  batchId?: number;
  fileId: number;
  /** The file's entry at the current task: the contract's `subject.id`. Or give flowBackFromTaskId instead. */
  flowBackFromFileTaskId?: number;
  /** `file_task_id` of the chosen FlowBackTarget. Or give flowBackToTaskId instead. */
  flowBackToFileTaskId?: number;
  /** The task ids, when the file_task ids are not known; Orion resolves the file's rows at them. */
  flowBackFromTaskId?: number;
  flowBackToTaskId?: number;
  flowbackReason: string;
  /** Same user_id-defaults-to-1 gap as updateFileStatus — see its param doc. */
  userId?: number;
  /** Completes an in-progress source row before flowing back. */
  complete?: boolean;
}

/**
 * The one genuinely Style B endpoint (FileController@flow_back_file_task) — and
 * its real shape is narrower than Style B elsewhere in this doc's design: it is
 * ALWAYS exactly `{status: boolean, error: string}`, no other payload, ever.
 * A refusal is HTTP 200 with `status: false`. It refuses a file that is In
 * Progress or Pending, so the file is put on hold first.
 */
export function flowBackFileTask(params: FlowBackFileTaskParams): Promise<UwbeResult<Record<string, unknown>>> {
  assertProjectCode(params.projectCode);
  return callUwbe('flow-back-file-task', {
    method: 'POST',
    body: {
      project_code: params.projectCode,
      job_id: params.jobId,
      batch_id: params.batchId,
      file_id: params.fileId,
      flow_back_from_file_task_id: params.flowBackFromFileTaskId,
      flow_back_to_file_task_id: params.flowBackToFileTaskId,
      flow_back_from_task_id: params.flowBackFromTaskId,
      flow_back_to_task_id: params.flowBackToTaskId,
      flowback_reason: params.flowbackReason,
      user_id: params.userId,
      complete: params.complete,
    },
  });
}

// ---------------------------------------------------------------------------
// §6.3 /batch
// ---------------------------------------------------------------------------

export interface RegisterFileParams {
  projectCode: string;
  jobId: number;
  batchId: number;
  firstTaskUid: string;
  fileName: string;
  /** Defaults to fileName — same pattern as registerJobBatchFile's filePath. */
  filePath?: string;
  metaData?: Record<string, unknown>;
  /** Who register-file's start_task claims the file as — uw-be defaults to user 1 when omitted. */
  userId?: number;
}

export interface RegisterFileResult {
  file_id: number;
  project_id: number;
  job_id: number;
  batch_id: number;
  file_output_path: string;
  file_s3_path: string;
  /** Pre-signed S3 PUT target — caller must PUT the chunk's bytes here (see putRawBytes in http.ts). */
  file_output_upload_url: string;
}

/**
 * Does NOT send bytes in this call. `file_data` (bytes embedded directly in the
 * request) is real, but capped by server-side validation at "may not be greater
 * than 500000 characters" (~375KB raw) and must be a genuine multipart file field,
 * not base64 JSON — confirmed by hitting the real endpoint directly. Too small
 * for realistic split chunks, so this always uses the same register-then-PUT
 * pattern as acquisition (registerJobBatchFile + putRawBytes).
 *
 * file_path and file_status are both `required` server-side (the latter must
 * be exactly 'Y') — never previously exercised far enough to hit this: every
 * earlier real-uw-be test was blocked upstream by the input_download_url gap
 * before reaching this call at all, so the missing fields went unnoticed
 * until that gap was actually fixed.
 */
export function registerFile(params: RegisterFileParams): Promise<UwbeResult<RegisterFileResult>> {
  assertProjectCode(params.projectCode);
  return callUwbe<RegisterFileResult>('register-file', {
    method: 'POST',
    body: {
      project_code: params.projectCode,
      job_id: params.jobId,
      batch_id: params.batchId,
      first_task_uid: params.firstTaskUid,
      file_name: params.fileName,
      file_path: params.filePath ?? params.fileName,
      file_status: 'Y',
      // Confirmed required: without start_task=true, file_output_upload_url etc.
      // never populate at all, even with S3 storage configured correctly
      // (TaskProcessController.php:1300 gates the whole block on it).
      start_task: true,
      meta_data: params.metaData,
      user_id: params.userId,
    },
  });
}

export interface TaskGraphNode {
  /** Internal numeric id — matches TaskContext.taskId. */
  id: number;
  task_uid: string;
  /** Confirmed DB column is `code`, not `task_code` (projects_table migration:51) — `task_code` is only a SQL alias uw-be uses internally on two other endpoints' joined queries. */
  code: string;
  task_order: number;
  [key: string]: unknown;
}

export interface GetAllTasksParams {
  projectCode: string;
  workflowCode: string;
}

/** Style A — `data` is a bare array of raw Task rows (not `{tasks: [...]}`). No DAG edges included. */
export function getAllTasks(params: GetAllTasksParams): Promise<UwbeResult<TaskGraphNode[]>> {
  assertProjectCode(params.projectCode);
  return callUwbe<TaskGraphNode[]>('get-all-tasks', {
    method: 'GET',
    query: {
      project_code: params.projectCode,
      workflow_code: params.workflowCode,
    },
  });
}

export interface NextTaskEdge {
  id: number;
  task_uid: string;
  code: string;
  task_order: number;
  /** task_next_tasks pivot columns (Task.php:39-43) — the actual DAG edge data get-all-tasks doesn't carry. */
  pivot?: {
    input_source?: string;
    input_source_task_id?: number;
    meta_data_expression?: string | null;
    qa_result?: string | null;
    remarks?: string | null;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface TaskDetail extends TaskGraphNode {
  next_tasks: NextTaskEdge[];
}

/**
 * GET tasks/{uid} (TaskController@show, routes/api.php:42) — loads the task
 * with its nextTasks relation via getTaskWithNextByUid (Helper_functions.php:553).
 * Unlike get-all-tasks's flat, edge-less list, this scopes "what can come
 * next" to actual task_next_tasks rows for this task_uid, pivot data included.
 * Style A confirmed live (2026-09-24) — registered as 'tasks/{uid}' in
 * ENDPOINT_STYLES since the real URL path can't be a stable map key.
 */
export function getTaskWithNextTasks(taskUid: string): Promise<UwbeResult<TaskDetail>> {
  return callUwbe<TaskDetail>(`tasks/${taskUid}`, { method: 'GET', styleKey: 'tasks/{uid}' });
}

// ---------------------------------------------------------------------------
// §6.4 /download
// ---------------------------------------------------------------------------

export interface GetFileTaskOutputParams {
  projectCode: string;
  /** Confirmed required (TaskProcessController.php:4511-4521) — the task the file currently sits at. */
  taskUid: string;
  fileId: number;
  /** Both nullable server-side (get_file_task_output's own validator) — CHAPTERFLOW's files have no batch at all. */
  jobName?: string;
  batchName?: string;
}

export interface FileTaskOutput {
  file_id: number;
  file_name: string;
  /** Confirmed field (TaskProcessController.php:4630,4660-4663). */
  download_url: string;
  s3_file_path?: string;
  /** TODO: plausible column name (matches update-file-status's file_status enum O/P/C/I/Y/BQ) but not directly confirmed on this row. */
  file_status?: string;
}

/** Style A. Real response is `data: { file: {...} }` — unwrapped here so callers get the file row directly. */
export async function getFileTaskOutput(params: GetFileTaskOutputParams): Promise<UwbeResult<FileTaskOutput>> {
  assertProjectCode(params.projectCode);
  const result = await callUwbe<{ file: FileTaskOutput }>('get-file-task-output', {
    method: 'GET',
    query: {
      project_code: params.projectCode,
      task_uid: params.taskUid,
      file_id: params.fileId,
      job_name: params.jobName || undefined,
      batch_name: params.batchName || undefined,
    },
  });
  if (!result.ok || !result.data) return { ...result, data: null };
  const file = result.data.file;
  return { ...result, data: { ...file, download_url: absoluteOrionUrl(file.download_url) } };
}
