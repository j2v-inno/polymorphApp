import { Router, type Request, type Response } from 'express';
import { callUwbe } from '../uwbe-client/http.js';
import { getAllTasks, getTaskWithNextTasks } from '../uwbe-client/endpoints.js';
import type { UwbeResult } from '../types.js';

/**
 * iCap integration demo: this page stands in for iCAP, driving a candidate workflow in Orion through Orion's
 * service API only, the way iCAP will. It is not opened from Orion, so there is no app token: the operator is the
 * email the page's demo login sets (x-user-email), and Orion itself checks that user is allocated to the stage.
 *
 * Mounted only with ICAP_DEMO=true (app.ts). It has no guard of its own, so never enable it on a shared deployment.
 */
export const icapRouter = Router();

const PROJECT_CODE = process.env.ICAP_PROJECT_CODE ?? 'DEMO';
const WORKFLOW_CODE = process.env.ICAP_WORKFLOW_CODE ?? 'ICAP_HIRE';
const REGISTRATION_TASK_CODE = process.env.ICAP_REGISTRATION_TASK_CODE ?? 'REGISTRATION';

/** One outgoing edge of a stage: where a candidate goes when every condition matches, or when nothing else does. */
interface Route {
  toCode: string;
  conditions: { field: string; operator: string; value: string }[];
  otherwise: boolean;
  remarks: string | null;
}

interface Stage {
  id: number;
  taskUid: string;
  code: string;
  name: string;
  order: number;
  /** The metadata this stage's operator fills in, from the task's meta_data_to_edit_in_processing_page. */
  fields: { mandatory: string[]; optional: string[] };
  routes: Route[];
}

function parseFields(raw: unknown): Stage['fields'] {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      value = null;
    }
  }
  const record = (value ?? {}) as { mandatory?: unknown; optional?: unknown };
  const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
  return { mandatory: list(record.mandatory), optional: list(record.optional) };
}

function parseRoute(edge: { code: string; pivot?: { meta_data_expression?: string | null; remarks?: string | null } }): Route {
  const raw = edge.pivot?.meta_data_expression ?? null;
  const base = { toCode: edge.code, remarks: edge.pivot?.remarks ?? null };
  if (!raw) return { ...base, conditions: [], otherwise: false };
  if (raw === 'none_of_the_above') return { ...base, conditions: [], otherwise: true };
  try {
    const rules = (JSON.parse(raw) as { rules?: { field?: string; operator?: string; value?: unknown }[] }).rules ?? [];
    return {
      ...base,
      otherwise: false,
      conditions: rules.map((r) => ({ field: String(r.field ?? ''), operator: String(r.operator ?? 'equal'), value: String(r.value ?? '') })),
    };
  } catch {
    return { ...base, conditions: [], otherwise: false };
  }
}

async function loadStages(): Promise<UwbeResult<Stage[]>> {
  const tasks = await getAllTasks({ projectCode: PROJECT_CODE, workflowCode: WORKFLOW_CODE });
  if (!tasks.ok || !tasks.data) return { ...tasks, data: null };
  const stages = await Promise.all(
    tasks.data.map(async (t) => {
      const detail = await getTaskWithNextTasks(t.task_uid);
      return {
        id: t.id,
        taskUid: t.task_uid,
        code: t.code,
        name: String(t.name ?? t.code),
        order: t.task_order,
        fields: parseFields(t.meta_data_to_edit_in_processing_page),
        routes: (detail.data?.next_tasks ?? []).map(parseRoute),
      };
    }),
  );
  return { ...tasks, data: stages.sort((a, b) => a.order - b.order) };
}

/** The demo login's email. Not a credential: Orion decides what this user may do. */
function actingEmail(req: Request, res: Response): string | null {
  const email = String(req.header('x-user-email') ?? '').trim();
  if (!email) {
    res.status(400).json({ ok: false, error: 'Sign in with an email first.' });
    return null;
  }
  return email;
}

function send<T>(res: Response, result: UwbeResult<T>, data?: unknown): void {
  if (!result.ok) {
    res.status(result.httpStatus >= 400 && result.httpStatus < 600 ? result.httpStatus : 502).json({ ok: false, error: result.error });
    return;
  }
  res.json({ ok: true, data: data ?? result.data });
}

icapRouter.get('/setup', async (_req: Request, res: Response) => {
  const stages = await loadStages();
  send(res, stages, stages.ok ? { projectCode: PROJECT_CODE, workflowCode: WORKFLOW_CODE, registrationTaskCode: REGISTRATION_TASK_CODE, stages: stages.data } : undefined);
});

/** Who the demo login's email is in Orion: proves the mapping before any work is claimed. */
icapRouter.get('/whoami', async (req: Request, res: Response) => {
  const email = actingEmail(req, res);
  if (!email) return;
  send(res, await callUwbe('v2/user-details', { method: 'POST', body: { user_email: email } }));
});

/** Per-stage queued/active/completed/failed counts, the same numbers as Orion's own dashboard. */
icapRouter.get('/stats', async (_req: Request, res: Response) => {
  send(res, await callUwbe('v2/obs/task-stats', { method: 'GET', query: { project_code: PROJECT_CODE, workflow_code: WORKFLOW_CODE } }));
});

/** Every candidate and where they are, newest movement first. */
icapRouter.get('/pipeline', async (req: Request, res: Response) => {
  send(
    res,
    await callUwbe('v2/obs/task-status', {
      method: 'GET',
      query: {
        project_code: PROJECT_CODE,
        workflow_code: WORKFLOW_CODE,
        per_page: 100,
        sort_by: 'current_task_updated_at',
        sort_direction: 'desc',
        task: typeof req.query.task === 'string' ? req.query.task : undefined,
      },
    }),
  );
});

interface RegisterBody {
  candidateId?: string;
  candidateName?: string;
  candidateEmail?: string;
  jobCode?: string;
  roleTrack?: string;
  extra?: Record<string, string>;
}

/**
 * What iCAP does when an applicant signs up: register the candidate with their job metadata, then complete the
 * registration stage so Orion routes them on. A candidate is one Orion file, named after the candidate.
 */
icapRouter.post('/candidates', async (req: Request, res: Response) => {
  const email = actingEmail(req, res);
  if (!email) return;
  const body = (req.body ?? {}) as RegisterBody;
  const candidateId = body.candidateId?.trim();
  const candidateName = body.candidateName?.trim();
  if (!candidateId || !candidateName || !body.candidateEmail || !body.jobCode || !body.roleTrack) {
    res.status(422).json({ ok: false, error: 'candidateId, candidateName, candidateEmail, jobCode and roleTrack are required.' });
    return;
  }

  const stages = await loadStages();
  const registration = stages.data?.find((s) => s.code === REGISTRATION_TASK_CODE);
  if (!stages.ok || !registration) {
    res.status(502).json({ ok: false, error: stages.error ?? `${REGISTRATION_TASK_CODE} is not a task of ${WORKFLOW_CODE}` });
    return;
  }

  // register-job-batch-file takes only a numeric user_id, so the email is resolved first; the registering user then
  // holds the registration session that the completion below closes.
  const who = await callUwbe<{ id?: number }>('v2/user-details', { method: 'POST', body: { user_email: email } });
  const userId = Number((who.data as Record<string, unknown> | null)?.id);
  if (!who.ok || !userId) {
    send(res, { ...who, ok: false, error: who.error ?? `No Orion user for ${email}` });
    return;
  }

  const metaData: Record<string, string> = {
    ...(body.extra ?? {}),
    CANDIDATE_ID: candidateId,
    CANDIDATE_NAME: candidateName,
    CANDIDATE_EMAIL: body.candidateEmail.trim(),
    JOB_CODE: body.jobCode.trim(),
    ROLE_TRACK: body.roleTrack.trim().toUpperCase(),
  };
  const fileName = `${candidateId} - ${candidateName}`;

  const reg = await callUwbe<{ file_id: number; job_name: string; batch_name: string }>('register-job-batch-file', {
    method: 'POST',
    body: {
      project_code: PROJECT_CODE,
      workflow_code: WORKFLOW_CODE,
      first_task_uid: registration.taskUid,
      file_name: fileName,
      file_path: fileName,
      start_task: true,
      unique_identifier: candidateId,
      file_meta_data: metaData,
      user_id: userId,
    },
  });
  if (!reg.ok || !reg.data) {
    send(res, reg);
    return;
  }

  const done = await callUwbe('update-file-status', {
    method: 'POST',
    body: {
      project_code: PROJECT_CODE,
      task_uid: registration.taskUid,
      file_id: reg.data.file_id,
      previous_file_status: 'I',
      file_status: 'C',
      meta_data: metaData,
      user_email: email,
    },
  });
  if (!done.ok) {
    send(res, { ...done, error: `Registered as file ${reg.data.file_id}, but completing registration failed: ${done.error}` });
    return;
  }
  res.json({ ok: true, data: { fileId: reg.data.file_id, jobName: reg.data.job_name, metaData } });
});

/** Claim the next candidate waiting at a stage, or resume the one this user already has open. */
icapRouter.post('/next', async (req: Request, res: Response) => {
  const email = actingEmail(req, res);
  if (!email) return;
  const { taskUid } = (req.body ?? {}) as { taskUid?: string };
  if (!taskUid) {
    res.status(422).json({ ok: false, error: 'taskUid is required.' });
    return;
  }
  const result = await callUwbe<{ file: Record<string, unknown> }>('get-task-next-file-with-start', {
    method: 'POST',
    body: { project_code: PROJECT_CODE, task_uid: taskUid, user_email: email },
  });
  // "Nothing waiting" is an ordinary answer for a polling caller, not a failure.
  if (!result.ok && /no (new )?files?|not found|no file/i.test(result.error ?? '')) {
    res.json({ ok: true, data: null, message: result.error });
    return;
  }
  send(res, result, result.data?.file ?? null);
});

/** Record the stage outcome as metadata and complete it: Orion's routing rules pick the next stage from it. */
icapRouter.post('/complete', async (req: Request, res: Response) => {
  const email = actingEmail(req, res);
  if (!email) return;
  const { taskUid, fileId, metaData } = (req.body ?? {}) as { taskUid?: string; fileId?: number; metaData?: Record<string, string> };
  if (!taskUid || !fileId) {
    res.status(422).json({ ok: false, error: 'taskUid and fileId are required.' });
    return;
  }
  send(
    res,
    await callUwbe('update-file-status', {
      method: 'POST',
      body: {
        project_code: PROJECT_CODE,
        task_uid: taskUid,
        file_id: fileId,
        previous_file_status: 'I',
        file_status: 'C',
        meta_data: metaData ?? {},
        user_email: email,
      },
    }),
  );
});

/** Put the open candidate on hold with a reason, e.g. a no-show. */
icapRouter.post('/hold', async (req: Request, res: Response) => {
  const email = actingEmail(req, res);
  if (!email) return;
  const { taskUid, fileId, reason } = (req.body ?? {}) as { taskUid?: string; fileId?: number; reason?: string };
  if (!taskUid || !fileId || !reason?.trim()) {
    res.status(422).json({ ok: false, error: 'taskUid, fileId and reason are required.' });
    return;
  }
  send(
    res,
    await callUwbe('update-file-status', {
      method: 'POST',
      body: {
        project_code: PROJECT_CODE,
        task_uid: taskUid,
        file_id: fileId,
        previous_file_status: 'I',
        file_status: 'O',
        onhold_reason: reason.trim(),
        user_email: email,
      },
    }),
  );
});
