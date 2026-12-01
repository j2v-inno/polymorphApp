import { Router } from 'express';
import type { OrionContract } from '../middleware/auth.js';
import { getFileTaskStatus, updateFileStatus } from '../uwbe-client/endpoints.js';
import { fileLocks } from '../lib/file-locks.js';
import { splitUnderway } from './batch-split.js';

export const holdRouter = Router();

/** Orion's limit for `onhold_reason` (backend `docs/api/file-status-update.md`). */
export const HOLD_REASON_MAX = 500;

export type Held = { ok: true } | { ok: false; status: number; error: string };

/**
 * Puts the file Orion's answer covers on hold as its operator, with the
 * reason. A hold needs the file In Progress, so a paused one is resumed
 * first: Orion refuses a hold straight from Pending.
 *
 * Every id comes from Orion's answer for this request. Project code and task
 * uid fall back to what the screen sent only when the answer leaves them out.
 * Shared by the work screen's Put on hold and by Qualification's send-back,
 * which holds before it sends the file back.
 */
export async function holdOpenFile(
  contract: OrionContract,
  reason: string,
  sent: { projectCode?: string; taskUid?: string } = {},
): Promise<Held> {
  const { project, task, file } = contract.context;
  if (!file) return { ok: false, status: 400, error: 'There is no file to put on hold.' };

  const projectCode = project.code ?? sent.projectCode;
  const taskUid = task.uid ?? sent.taskUid;
  if (!projectCode || !taskUid) {
    return { ok: false, status: 400, error: 'projectCode and taskUid are required to put the file on hold.' };
  }
  const userId = contract.actor.user_id;

  const standing = await getFileTaskStatus({ projectId: project.id, taskId: task.id, fileId: file.id });
  if (standing.ok && standing.data?.file_task_status === 'P') {
    const resumed = await updateFileStatus({ projectCode, taskUid, fileId: file.id, previousFileStatus: 'P', fileStatus: 'I', userId });
    if (!resumed.ok) return { ok: false, status: 502, error: `Orion did not resume the file: ${resumed.error}` };
  }

  const held = await updateFileStatus({
    projectCode,
    taskUid,
    fileId: file.id,
    previousFileStatus: 'I',
    fileStatus: 'O',
    onholdReason: reason,
    userId,
  });
  if (!held.ok) return { ok: false, status: 502, error: `Orion did not put the file on hold: ${held.error}` };
  return { ok: true };
}

interface HoldBody {
  reason?: string;
  projectCode?: string;
  taskUid?: string;
}

/**
 * The work screen's Put on hold. The screen says `file-finished` (or tells
 * Orion's page it is done) only after this answers ok.
 */
holdRouter.post('/', async (req, res) => {
  const body = (req.body ?? {}) as HoldBody;
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (!reason) {
    res.status(400).json({ ok: false, error: 'A reason is required to put the file on hold.' });
    return;
  }
  if (reason.length > HOLD_REASON_MAX) {
    res.status(400).json({ ok: false, error: `The reason can be at most ${HOLD_REASON_MAX} characters.` });
    return;
  }

  // A split registers the chapters first and completes the parent last; a
  // hold in between leaves the chapters live under a parent on hold.
  const fileId = req.orion?.context.file?.id;
  const split = fileId === undefined ? null : splitUnderway(Number(fileId));
  if (split) {
    res.status(409).json({
      ok: false,
      error:
        split === 'running'
          ? 'The split is still running. Wait for it to finish.'
          : 'This file is part-way through its split. Press Split again to finish it before putting it on hold.',
    });
    return;
  }

  if (fileId !== undefined && fileLocks.holding(Number(fileId))) {
    res.status(409).json({ ok: false, error: 'This file is already being put on hold.' });
    return;
  }

  const done = fileId === undefined ? () => undefined : fileLocks.hold(Number(fileId));
  let held: Held;
  try {
    held = await holdOpenFile(req.orion as OrionContract, reason, body);
  } finally {
    done();
  }
  if (!held.ok) {
    res.status(held.status).json({ ok: false, error: held.error });
    return;
  }
  res.json({ ok: true, data: null });
});
