import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  icapApi,
  recentEmails,
  sessionEmail,
  setSessionEmail,
  type Candidate,
  type OrionUser,
  type PipelineRow,
  type Setup,
  type Stage,
  type StageStats,
} from './icap-api';
import './icap.css';

/**
 * Stands in for iCAP: candidates are registered, claimed and moved through Orion's ICAP_HIRE workflow using only
 * Orion's service API. Orion never shows; the role buttons play the people iCAP would have at each stage.
 */

const REFRESH_MS = 5000;
const DASHBOARD_ROLE = '__DASHBOARD__';

const ROLE_LABELS: Record<string, string> = {
  REGISTRATION: 'Recruiter',
  ICAP_ASSESSMENT: 'iCAP Assessor',
  DART_ASSESSMENT: 'DART Assessor',
  TECH_ASSESSMENT: 'Tech Panel',
  HR_INTRO: 'HR',
  INTERVIEW: 'Interviewer',
  SELECTED: 'Onboarding',
  REJECTED: 'Talent Pool',
};

const STATUS_LABELS: Record<string, string> = {
  Y: 'Waiting',
  I: 'In progress',
  C: 'Completed',
  O: 'On hold',
  P: 'Pending',
};

const SAMPLE_PEOPLE = [
  ['Maria Santos', 'ENGINEER'],
  ['Juan Dela Cruz', 'ANNOTATOR'],
  ['Aisha Khan', 'ENGINEER'],
  ['Kenji Tanaka', 'ANNOTATOR'],
  ['Elena Petrova', 'ENGINEER'],
  ['Ravi Sharma', 'ANNOTATOR'],
] as const;

const JOB_BY_TRACK: Record<string, string> = { ENGINEER: 'JD-ENG-01', ANNOTATOR: 'JD-ANN-02' };

function roleLabel(stage: Stage): string {
  return ROLE_LABELS[stage.code] ?? stage.name;
}

function newCandidateId(): string {
  return `C-${String(Date.now()).slice(-6)}`;
}

function humanize(field: string): string {
  return field
    .toLowerCase()
    .split('_')
    .map((w) => (w === 'icap' ? 'iCAP' : w === 'dart' ? 'DART' : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(' ');
}

/** The values a stage's routing rules test a field against, plus the "anything else" outcome. */
function optionsFor(stage: Stage, field: string): string[] | null {
  const values = new Set<string>();
  for (const route of stage.routes) {
    for (const c of route.conditions) if (c.field === field) values.add(c.value);
  }
  if (values.size === 0) return null;
  const negative = values.has('HIRE') ? 'NO_HIRE' : 'FAIL';
  return [...values, negative];
}

/** Which stage Orion will send the candidate to, by the same first-match-else-otherwise rule. */
function predictNext(stage: Stage, meta: Record<string, string>): { code: string; remarks: string | null } | null {
  const matches = (value: string | undefined, expected: string) => (value ?? '').toUpperCase() === expected.toUpperCase();
  const hit = stage.routes.find((r) => !r.otherwise && r.conditions.every((c) => matches(meta[c.field], c.value)));
  const route = hit ?? stage.routes.find((r) => r.otherwise);
  return route ? { code: route.toCode, remarks: route.remarks } : null;
}

export function IcapScreen() {
  const [email, setEmail] = useState<string | null>(sessionEmail());
  const [user, setUser] = useState<OrionUser | null>(null);
  const [userError, setUserError] = useState<string | null>(null);
  const [loginOpen, setLoginOpen] = useState(!sessionEmail());

  const [setup, setSetup] = useState<Setup | null>(null);
  const [setupError, setSetupError] = useState<string | null>(null);
  const [stats, setStats] = useState<StageStats[]>([]);
  const [pipeline, setPipeline] = useState<PipelineRow[]>([]);
  const [role, setRole] = useState<string>(DASHBOARD_ROLE);

  useEffect(() => {
    icapApi.setup().then((r) => (r.ok && r.data ? setSetup(r.data) : setSetupError(r.error ?? 'Could not load the workflow.')));
  }, []);

  useEffect(() => {
    if (!email) {
      setUser(null);
      return;
    }
    setUserError(null);
    icapApi.whoami(email).then((r) => {
      if (r.ok && r.data) setUser(r.data);
      else {
        setUser(null);
        setUserError(r.error ?? 'Not an Orion user.');
      }
    });
  }, [email]);

  const refresh = useCallback(async () => {
    const [s, p] = await Promise.all([icapApi.stats(), icapApi.pipeline()]);
    if (s.ok && s.data) setStats(s.data);
    if (p.ok && p.data) setPipeline(p.data.data ?? []);
  }, []);

  useEffect(() => {
    refresh();
    const timer = window.setInterval(refresh, REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const signIn = (value: string) => {
    setSessionEmail(value);
    setEmail(value);
    setLoginOpen(false);
  };

  const signOut = () => {
    setSessionEmail(null);
    setEmail(null);
    setLoginOpen(true);
  };

  const activeStage = setup?.stages.find((s) => s.code === role) ?? null;

  return (
    <div className="fluid-app icap">
      <header className="fluid-topbar">
        <div className="fluid-brand">
          <span className="fluid-brand__mark icap__mark">i</span>
          <div>
            <div className="fluid-brand__name">iCAP Hiring</div>
            <div className="fluid-brand__tag">Candidate workflow, orchestrated by Orion</div>
          </div>
        </div>
        <div className="icap__session">
          {email ? (
            <>
              <div className="icap__who">
                <strong>{user?.name ?? email}</strong>
                <span>{user ? `${email} · Orion user ${user.user_id}` : userError ? `${email} · ${userError}` : email}</span>
              </div>
              <button type="button" className="fluid-btn fluid-btn--ghost" onClick={() => setLoginOpen(true)}>
                Switch user
              </button>
              <button type="button" className="fluid-btn fluid-btn--ghost" onClick={signOut}>
                Sign out
              </button>
            </>
          ) : (
            <button type="button" className="fluid-btn fluid-btn--primary" onClick={() => setLoginOpen(true)}>
              Sign in
            </button>
          )}
        </div>
      </header>

      {setup && (
        <nav className="icap__roles" aria-label="Act as">
          <span className="icap__roles-label">Act as</span>
          <button type="button" className={`icap__role${role === DASHBOARD_ROLE ? ' icap__role--active' : ''}`} onClick={() => setRole(DASHBOARD_ROLE)}>
            Hiring Manager
          </button>
          {setup.stages.map((stage) => (
            <button
              type="button"
              key={stage.code}
              className={`icap__role${role === stage.code ? ' icap__role--active' : ''}`}
              onClick={() => setRole(stage.code)}
              title={`Works the ${stage.name} stage`}
            >
              {roleLabel(stage)}
            </button>
          ))}
        </nav>
      )}

      <main className="fluid-main icap__main">
        {setupError && <div className="fluid-alert fluid-alert--error">Error: {setupError}</div>}
        {!setup && !setupError && (
          <div className="fluid-loading">
            <span className="fluid-spinner" />
            Loading workflow…
          </div>
        )}

        {setup && (
          <>
            <StageBoard setup={setup} stats={stats} activeCode={role} onPick={setRole} />

            {activeStage && (
              <div className="fluid-card icap__panel">
                {!email ? (
                  <div className="fluid-alert fluid-alert--info">Sign in to work as {roleLabel(activeStage)}.</div>
                ) : activeStage.code === setup.registrationTaskCode ? (
                  <RegisterPanel stage={activeStage} setup={setup} onDone={refresh} />
                ) : (
                  <WorkPanel key={`${activeStage.code}:${email}`} stage={activeStage} setup={setup} onChanged={refresh} onSwitchRole={setRole} />
                )}
              </div>
            )}

            <div className="fluid-card icap__panel">
              <PipelineTable rows={pipeline} />
            </div>
          </>
        )}
      </main>

      {loginOpen && <LoginDialog current={email} onSignIn={signIn} onCancel={email ? () => setLoginOpen(false) : undefined} />}
    </div>
  );
}

function LoginDialog({ current, onSignIn, onCancel }: { current: string | null; onSignIn: (email: string) => void; onCancel?: () => void }) {
  const [value, setValue] = useState(current ?? '');
  const recent = recentEmails();
  const valid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());

  return (
    <div className="icap__overlay" role="dialog" aria-modal="true" aria-labelledby="icap-login-title">
      <form
        className="icap__dialog"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) onSignIn(value.trim());
        }}
      >
        <h2 id="icap-login-title">Sign in to iCAP</h2>
        <p className="icap__hint">Demo sign-in: no password. Your email is how Orion knows who is working, and Orion checks which stages you are allocated to.</p>
        <label className="fluid-field">
          Work email
          <input type="text" autoFocus value={value} onChange={(e) => setValue(e.target.value)} placeholder="name@company.com" />
        </label>
        {recent.length > 0 && (
          <div className="icap__recent">
            {recent.map((r) => (
              <button type="button" key={r} className="icap__chip" onClick={() => onSignIn(r)}>
                {r}
              </button>
            ))}
          </div>
        )}
        <div className="fluid-actions">
          {onCancel && (
            <button type="button" className="fluid-btn fluid-btn--ghost" onClick={onCancel}>
              Cancel
            </button>
          )}
          <button type="submit" className="fluid-btn fluid-btn--primary" disabled={!valid}>
            Sign in
          </button>
        </div>
      </form>
    </div>
  );
}

function StageBoard({ setup, stats, activeCode, onPick }: { setup: Setup; stats: StageStats[]; activeCode: string; onPick: (code: string) => void }) {
  const byUid = new Map(stats.map((s) => [s.task_uid, s.counts]));
  return (
    <section className="icap__board" aria-label="Candidates per stage">
      {setup.stages.map((stage) => {
        const c = byUid.get(stage.taskUid);
        return (
          <button
            type="button"
            key={stage.code}
            className={`icap__stage${activeCode === stage.code ? ' icap__stage--active' : ''}`}
            onClick={() => onPick(stage.code)}
          >
            <span className="icap__stage-name">{stage.name}</span>
            <span className="icap__stage-big">{c?.queued ?? 0}</span>
            <span className="icap__stage-sub">waiting</span>
            <span className="icap__stage-meta">
              {c?.active ?? 0} in progress · {c?.completed ?? 0} done
            </span>
          </button>
        );
      })}
    </section>
  );
}

function RegisterPanel({ stage, setup, onDone }: { stage: Stage; setup: Setup; onDone: () => void }) {
  const tracks = useMemo(() => {
    const values = new Set<string>();
    setup.stages.forEach((s) => s.routes.forEach((r) => r.conditions.forEach((c) => c.field === 'ROLE_TRACK' && values.add(c.value))));
    return values.size ? [...values] : ['ENGINEER', 'ANNOTATOR'];
  }, [setup]);

  const blank = () => ({
    candidateId: newCandidateId(),
    candidateName: '',
    candidateEmail: '',
    roleTrack: tracks[0],
    jobCode: JOB_BY_TRACK[tracks[0]] ?? '',
    LOCATION: 'Manila',
    EXPERIENCE_YEARS: '3',
    SOURCE: 'XConnect',
  });
  const [form, setForm] = useState(blank);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  const set = (key: keyof ReturnType<typeof blank>, value: string) =>
    setForm((f) => ({ ...f, [key]: value, ...(key === 'roleTrack' && JOB_BY_TRACK[value] ? { jobCode: JOB_BY_TRACK[value] } : {}) }));

  const register = async (values: ReturnType<typeof blank>) =>
    icapApi.register({
      candidateId: values.candidateId,
      candidateName: values.candidateName,
      candidateEmail: values.candidateEmail,
      jobCode: values.jobCode,
      roleTrack: values.roleTrack,
      extra: { LOCATION: values.LOCATION, EXPERIENCE_YEARS: values.EXPERIENCE_YEARS, SOURCE: values.SOURCE },
    });

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setNotice(null);
    const r = await register(form);
    setBusy(false);
    if (r.ok && r.data) {
      setNotice({ kind: 'success', text: `${form.candidateName} registered in Orion (file ${r.data.fileId}) and queued for the next stage.` });
      setForm(blank());
      onDone();
    } else setNotice({ kind: 'error', text: r.error ?? 'Registration failed.' });
  };

  const bulk = async () => {
    setBusy(true);
    setNotice(null);
    let ok = 0;
    let lastError = '';
    for (const [i, [name, track]] of SAMPLE_PEOPLE.entries()) {
      const id = `${newCandidateId()}${i}`;
      const r = await register({
        ...blank(),
        candidateId: id,
        candidateName: name,
        candidateEmail: `${name.split(' ')[0].toLowerCase()}.${id.toLowerCase()}@example.com`,
        roleTrack: track,
        jobCode: JOB_BY_TRACK[track] ?? '',
      });
      if (r.ok) ok++;
      else lastError = r.error ?? 'failed';
    }
    setBusy(false);
    setNotice(ok === SAMPLE_PEOPLE.length ? { kind: 'success', text: `${ok} applicants registered.` } : { kind: 'error', text: `${ok} of ${SAMPLE_PEOPLE.length} registered. ${lastError}` });
    onDone();
  };

  return (
    <form onSubmit={submit}>
      <div className="icap__panel-head">
        <div>
          <h2>Register an applicant</h2>
          <p className="icap__hint">
            What XConnect or iCAP sends when someone applies. Orion stores the candidate with their job metadata and completes {stage.name}, so routing starts.
          </p>
        </div>
        <button type="button" className="fluid-btn fluid-btn--secondary" onClick={bulk} disabled={busy}>
          Bulk: {SAMPLE_PEOPLE.length} applicants
        </button>
      </div>

      <div className="icap__grid">
        <label className="fluid-field">
          Candidate ID
          <input type="text" value={form.candidateId} onChange={(e) => set('candidateId', e.target.value)} required />
        </label>
        <label className="fluid-field">
          Name
          <input type="text" value={form.candidateName} onChange={(e) => set('candidateName', e.target.value)} required />
        </label>
        <label className="fluid-field">
          Email
          <input type="text" value={form.candidateEmail} onChange={(e) => set('candidateEmail', e.target.value)} required />
        </label>
        <label className="fluid-field">
          Role track
          <select value={form.roleTrack} onChange={(e) => set('roleTrack', e.target.value)}>
            {tracks.map((t) => (
              <option key={t}>{t}</option>
            ))}
          </select>
        </label>
        <label className="fluid-field">
          Job description code
          <input type="text" value={form.jobCode} onChange={(e) => set('jobCode', e.target.value)} required />
        </label>
        <label className="fluid-field">
          Location
          <input type="text" value={form.LOCATION} onChange={(e) => set('LOCATION', e.target.value)} />
        </label>
        <label className="fluid-field">
          Years of experience
          <input type="number" min={0} value={form.EXPERIENCE_YEARS} onChange={(e) => set('EXPERIENCE_YEARS', e.target.value)} />
        </label>
        <label className="fluid-field">
          Source
          <input type="text" value={form.SOURCE} onChange={(e) => set('SOURCE', e.target.value)} />
        </label>
      </div>

      {notice && <div className={`fluid-alert fluid-alert--${notice.kind}`}>{notice.text}</div>}
      <div className="fluid-actions">
        <button type="submit" className="fluid-btn fluid-btn--primary" disabled={busy}>
          {busy ? 'Registering…' : 'Register applicant'}
        </button>
      </div>
    </form>
  );
}

function WorkPanel({ stage, setup, onChanged, onSwitchRole }: { stage: Stage; setup: Setup; onChanged: () => void; onSwitchRole: (code: string) => void }) {
  const [candidate, setCandidate] = useState<Candidate | null>(null);
  const [elsewhere, setElsewhere] = useState<{ candidate: Candidate; stage: Stage | undefined } | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'success' | 'error' | 'info'; text: string } | null>(null);
  const [autoPull, setAutoPull] = useState(false);
  const [holdReason, setHoldReason] = useState('');

  const stageName = (code: string) => setup.stages.find((s) => s.code === code)?.name ?? code;
  const fields = [...stage.fields.mandatory, ...stage.fields.optional];

  const pull = useCallback(
    async (quiet = false) => {
      setBusy(true);
      if (!quiet) setNotice(null);
      const r = await icapApi.next(stage.taskUid);
      setBusy(false);
      if (!r.ok) {
        setNotice({ kind: 'error', text: r.error ?? 'Could not claim a candidate.' });
        setAutoPull(false);
        return;
      }
      if (!r.data) {
        if (!quiet) setNotice({ kind: 'info', text: r.message ?? 'Nobody is waiting at this stage.' });
        return;
      }
      // Orion hands back a candidate this user already has open anywhere in the project before a new one.
      if (Number(r.data.task_id) !== stage.id) {
        setElsewhere({ candidate: r.data, stage: setup.stages.find((s) => s.id === Number(r.data!.task_id)) });
        setAutoPull(false);
        return;
      }
      setElsewhere(null);
      setCandidate(r.data);
      setValues({});
      setNotice(null);
      onChanged();
    },
    [stage, setup, onChanged],
  );

  useEffect(() => {
    if (!autoPull || candidate) return;
    pull(true);
    const timer = window.setInterval(() => pull(true), REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [autoPull, candidate, pull]);

  const meta = { ...(candidate?.meta_data ?? {}), ...values };
  const next = candidate ? predictNext(stage, meta) : null;
  const missing = stage.fields.mandatory.filter((f) => !values[f]?.trim());

  const complete = async () => {
    if (!candidate) return;
    setBusy(true);
    const r = await icapApi.complete(stage.taskUid, candidate.id, values);
    setBusy(false);
    if (!r.ok) {
      setNotice({ kind: 'error', text: r.error ?? 'Could not complete.' });
      return;
    }
    setNotice({ kind: 'success', text: `${candidateName(candidate)} done${next ? `: Orion moved them to ${stageName(next.code)}` : ''}.` });
    setCandidate(null);
    onChanged();
  };

  const hold = async () => {
    if (!candidate || !holdReason.trim()) return;
    setBusy(true);
    const r = await icapApi.hold(stage.taskUid, candidate.id, holdReason);
    setBusy(false);
    if (!r.ok) {
      setNotice({ kind: 'error', text: r.error ?? 'Could not put on hold.' });
      return;
    }
    setNotice({ kind: 'info', text: `${candidateName(candidate)} is on hold: ${holdReason}.` });
    setCandidate(null);
    setHoldReason('');
    setAutoPull(false);
    onChanged();
  };

  return (
    <div>
      <div className="icap__panel-head">
        <div>
          <h2>
            {roleLabel(stage)} · {stage.name}
          </h2>
          <p className="icap__hint">Orion picks who you get next and decides where they go after you record the outcome.</p>
        </div>
        {!candidate && (
          <div className="icap__pull">
            <label className="icap__toggle">
              <input type="checkbox" checked={autoPull} onChange={(e) => setAutoPull(e.target.checked)} />
              Auto-pull every {REFRESH_MS / 1000}s
            </label>
            <button type="button" className="fluid-btn fluid-btn--primary" onClick={() => pull()} disabled={busy}>
              {busy ? 'Asking Orion…' : 'Next candidate'}
            </button>
          </div>
        )}
      </div>

      {elsewhere && (
        <div className="fluid-alert fluid-alert--warning">
          You still have {candidateName(elsewhere.candidate)} open at {elsewhere.stage?.name ?? 'another stage'}. Orion gives one candidate at a time.{' '}
          {elsewhere.stage && (
            <button type="button" className="fluid-btn fluid-btn--secondary" onClick={() => onSwitchRole(elsewhere.stage!.code)}>
              Go to {roleLabel(elsewhere.stage)}
            </button>
          )}
        </div>
      )}

      {notice && <div className={`fluid-alert fluid-alert--${notice.kind}`}>{notice.text}</div>}
      {autoPull && !candidate && <div className="icap__waiting">Waiting for a candidate…</div>}

      {candidate && (
        <div className="icap__candidate">
          <div className="icap__profile">
            <div className="icap__avatar">{candidateName(candidate).charAt(0)}</div>
            <div>
              <div className="icap__name">{candidateName(candidate)}</div>
              <div className="icap__hint">
                {candidate.meta_data?.CANDIDATE_ID ?? candidate.file_name} · {candidate.meta_data?.JOB_CODE} · Orion file {candidate.id}
              </div>
            </div>
          </div>

          <dl className="icap__meta">
            {Object.entries(candidate.meta_data ?? {}).map(([k, v]) => (
              <div key={k}>
                <dt>{humanize(k)}</dt>
                <dd>{String(v)}</dd>
              </div>
            ))}
          </dl>

          {fields.length > 0 && (
            <div className="icap__grid">
              {fields.map((field) => {
                const options = optionsFor(stage, field);
                const required = stage.fields.mandatory.includes(field);
                return (
                  <label className="fluid-field" key={field}>
                    {humanize(field)}
                    {required ? ' *' : ''}
                    {options ? (
                      <select value={values[field] ?? ''} onChange={(e) => setValues((v) => ({ ...v, [field]: e.target.value }))}>
                        <option value="">Choose…</option>
                        {options.map((o) => (
                          <option key={o}>{o}</option>
                        ))}
                      </select>
                    ) : (
                      <input type="text" value={values[field] ?? ''} onChange={(e) => setValues((v) => ({ ...v, [field]: e.target.value }))} />
                    )}
                  </label>
                );
              })}
            </div>
          )}

          {next && missing.length === 0 && (
            <div className="icap__route">
              Orion will route to <strong>{stageName(next.code)}</strong>
              {next.remarks ? ` (${next.remarks})` : ''}
            </div>
          )}

          <div className="fluid-actions icap__actions">
            <input className="icap__hold-input" type="text" placeholder="Hold reason, e.g. no-show" value={holdReason} onChange={(e) => setHoldReason(e.target.value)} />
            <button type="button" className="fluid-btn fluid-btn--ghost" onClick={hold} disabled={busy || !holdReason.trim()}>
              Put on hold
            </button>
            <button type="button" className="fluid-btn fluid-btn--primary" onClick={complete} disabled={busy || missing.length > 0}>
              {stage.routes.length === 0 ? 'Close candidate' : 'Submit outcome'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function candidateName(c: Candidate): string {
  return c.meta_data?.CANDIDATE_NAME ?? c.file_name;
}

/** One row per candidate: their most recent stage. */
function PipelineTable({ rows }: { rows: PipelineRow[] }) {
  const latest = useMemo(() => {
    const byFile = new Map<string, PipelineRow>();
    for (const row of rows) {
      const seen = byFile.get(row.file_id);
      if (!seen || Number(row.id) > Number(seen.id)) byFile.set(row.file_id, row);
    }
    return [...byFile.values()].sort((a, b) => String(b.current_task_updated_at).localeCompare(String(a.current_task_updated_at)));
  }, [rows]);

  return (
    <div>
      <div className="icap__panel-head">
        <h2>Candidates</h2>
        <span className="icap__hint">Live from Orion, every {REFRESH_MS / 1000}s</span>
      </div>
      {latest.length === 0 ? (
        <div className="fluid-alert fluid-alert--info">No candidates yet. Act as Recruiter to register some.</div>
      ) : (
        <table className="fluid-table">
          <thead>
            <tr>
              <th>Candidate</th>
              <th>Stage</th>
              <th>Status</th>
              <th>With</th>
              <th>Updated</th>
            </tr>
          </thead>
          <tbody>
            {latest.map((row) => (
              <tr key={row.file_id}>
                <td>{row.file_name}</td>
                <td>{row.task_name}</td>
                <td>
                  <span className={`fluid-badge icap__status icap__status--${row.status_code}`}>{STATUS_LABELS[row.status_code] ?? row.status_code}</span>
                </td>
                <td>{row.owner_name ?? '—'}</td>
                <td>{row.current_task_updated_at ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
