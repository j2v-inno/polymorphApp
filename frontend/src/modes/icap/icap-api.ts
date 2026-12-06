import { BACKEND_URL } from '../../config';

/** Calls this app's iCap demo routes (backend routes/icap.ts) as the email the demo login set. */

export interface Route {
  toCode: string;
  conditions: { field: string; operator: string; value: string }[];
  otherwise: boolean;
  remarks: string | null;
}

export interface Stage {
  id: number;
  taskUid: string;
  code: string;
  name: string;
  order: number;
  fields: { mandatory: string[]; optional: string[] };
  routes: Route[];
}

export interface Setup {
  projectCode: string;
  workflowCode: string;
  registrationTaskCode: string;
  stages: Stage[];
}

export interface StageStats {
  task_id: string;
  task_uid: string;
  task_name: string;
  counts: { queued: number; active: number; completed: number; failed: number; archived: number };
}

export interface PipelineRow {
  id: string;
  file_id: string;
  file_name: string;
  task_id: string;
  task_name: string;
  status_code: string;
  owner_name: string | null;
  current_task_updated_at: string | null;
}

export interface Candidate {
  id: number;
  file_name: string;
  task_id: number;
  job_name: string;
  meta_data: Record<string, string> | null;
}

export interface OrionUser {
  id: number;
  name: string;
  email: string;
  user_id: string;
}

export interface ApiResult<T> {
  ok: boolean;
  data: T | null;
  error?: string;
  message?: string;
}

const SESSION_KEY = 'icap.demo.session';
const RECENT_KEY = 'icap.demo.recent';

export function sessionEmail(): string | null {
  return localStorage.getItem(SESSION_KEY);
}

export function setSessionEmail(email: string | null): void {
  if (!email) {
    localStorage.removeItem(SESSION_KEY);
    return;
  }
  localStorage.setItem(SESSION_KEY, email);
  const recent = [email, ...recentEmails().filter((e) => e !== email)].slice(0, 5);
  localStorage.setItem(RECENT_KEY, JSON.stringify(recent));
}

export function recentEmails(): string[] {
  try {
    const value = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]');
    return Array.isArray(value) ? value.map(String) : [];
  } catch {
    return [];
  }
}

async function call<T>(path: string, init: { method?: 'GET' | 'POST'; body?: unknown; email?: string | null } = {}): Promise<ApiResult<T>> {
  const headers: Record<string, string> = {};
  const email = init.email === undefined ? sessionEmail() : init.email;
  if (email) headers['x-user-email'] = email;
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  try {
    const response = await fetch(`${BACKEND_URL.replace(/\/+$/, '')}/icap-api${path}`, {
      method: init.method ?? 'GET',
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    const json = (await response.json().catch(() => null)) as ApiResult<T> | null;
    return json ?? { ok: false, data: null, error: `HTTP ${response.status}` };
  } catch (err) {
    return { ok: false, data: null, error: err instanceof Error ? err.message : 'network error' };
  }
}

export const icapApi = {
  setup: () => call<Setup>('/setup'),
  whoami: (email: string) => call<OrionUser>('/whoami', { email }),
  stats: () => call<StageStats[]>('/stats'),
  pipeline: () => call<{ data: PipelineRow[] }>('/pipeline'),
  register: (body: Record<string, unknown>) => call<{ fileId: number }>('/candidates', { method: 'POST', body }),
  next: (taskUid: string) => call<Candidate>('/next', { method: 'POST', body: { taskUid } }),
  complete: (taskUid: string, fileId: number, metaData: Record<string, string>) =>
    call<null>('/complete', { method: 'POST', body: { taskUid, fileId, metaData } }),
  hold: (taskUid: string, fileId: number, reason: string) => call<null>('/hold', { method: 'POST', body: { taskUid, fileId, reason } }),
};
