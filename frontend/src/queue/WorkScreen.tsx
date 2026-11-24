import { useState } from 'react';
import { HOLD_REASON_MAX, holdFile } from '../api-client';
import { modeRegistry } from '../mode-registry';
import type { OrionRemark } from './orion-external-page';
import type { QueueWork } from './useQueueWork';

interface Props {
  work: QueueWork;
  /** Back to queue. The file stays open in Orion unless it has ended. */
  onBack: () => void;
  /** This app's server has put the file on hold. */
  onHeld: (fileId: string) => void;
}

/**
 * The screen for a file Orion's External page started: a bar (Back to queue,
 * the file, Put on hold), the reason box when Put on hold is pressed, the
 * remarks from earlier tasks, then the task's own screen, the same one Orion
 * mounts for the task. Once the screen can do no more for the file it says
 * why, and only Back to queue is left.
 */
export function WorkScreen({ work, onBack, onHeld }: Props) {
  const { started, taskContext, ended } = work;
  const fileName = started.file_name || `File ${started.file_id}`;
  const ModeComponent = taskContext.taskCode ? modeRegistry[taskContext.taskCode]?.component : undefined;
  const [holdOpen, setHoldOpen] = useState(false);
  // While a hold is out, the task's screen below can't be pressed: a Split or
  // a Complete landing beside the hold would leave Orion half done.
  const [holding, setHolding] = useState(false);
  const stopped = ENDED_MESSAGE[ended ?? ''];

  return (
    <div className="fluid-queue__work">
      <div className="fluid-card fluid-card--work">
        <div className="fluid-work-bar">
          <button type="button" className="fluid-btn fluid-btn--secondary" onClick={onBack}>
            ← Back to queue
          </button>
          <span className="fluid-work-bar__file" title={fileName}>
            {fileName}
            {started.task_name ? ` · ${started.task_name}` : ''}
          </span>
          {!ended && !holdOpen && (
            <button
              type="button"
              className="fluid-btn fluid-btn--ghost fluid-work-bar__hold"
              onClick={() => setHoldOpen(true)}
              disabled={work.busy}
              title={work.busy ? 'Wait until the screen has finished.' : undefined}
            >
              Put on hold
            </button>
          )}
        </div>

        {ended === 'held' ? (
          <div className="fluid-done">{fileName} is on hold.</div>
        ) : stopped ? (
          <div className="fluid-alert fluid-alert--info">{stopped(fileName)}</div>
        ) : (
          <>
            {!ended && holdOpen && (
              <HoldBox work={work} onHeld={onHeld} onHolding={setHolding} onCancel={() => setHoldOpen(false)} />
            )}
            <Remarks remarks={started.remarks} />
            <div className={holding ? 'fluid-work-task fluid-work-task--waiting' : 'fluid-work-task'} inert={holding} aria-busy={holding}>
              {ModeComponent && <ModeComponent taskContext={taskContext} />}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

// Why the screen stopped, when the work went elsewhere: shown in place of the work.
const ENDED_MESSAGE: Record<string, (fileName: string) => string> = {
  closed: (fileName) =>
    `${fileName} is no longer open for you in Orion. It was finished, put on hold or taken by someone else.`,
  'signed-out': () => 'You are signed out of Orion. Sign in, then press Continue.',
  'operator-changed': (fileName) =>
    `Someone else is now signed in to Orion. ${fileName} stays open for the person who started it.`,
};

/**
 * Put on hold's reason box, opened from the bar: a reason is required, at
 * most Orion's 500 characters. Cancel closes it and forgets the text. Nothing
 * is said to Orion when the hold fails; the text stays for another try.
 */
function HoldBox({
  work,
  onHeld,
  onHolding,
  onCancel,
}: {
  work: QueueWork;
  onHeld: (fileId: string) => void;
  onHolding: (holding: boolean) => void;
  onCancel: () => void;
}) {
  const [reason, setReason] = useState('');
  const [holding, setHolding] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function hold() {
    const trimmed = reason.trim();
    if (!trimmed || holding) return;
    setHolding(true);
    onHolding(true);
    setError(null);
    const result = await holdFile(work.taskContext, trimmed);
    setHolding(false);
    onHolding(false);
    if (!result.ok) {
      setError(result.error ?? 'Orion did not put the file on hold.');
      return;
    }
    onHeld(work.started.file_id);
  }

  return (
    <div className="fluid-work-hold fluid-work-hold--open">
      <label className="fluid-field">
        Why are you putting this on hold?
        <textarea
          value={reason}
          maxLength={HOLD_REASON_MAX}
          rows={3}
          disabled={holding}
          onChange={(event) => setReason(event.target.value)}
        />
      </label>
      <div className="fluid-work-hold__actions">
        <button
          type="button"
          className="fluid-btn fluid-btn--primary"
          onClick={hold}
          disabled={!reason.trim() || holding || work.busy}
          aria-busy={holding}
        >
          {holding && <span className="fluid-spinner" />}
          {holding ? 'Putting on hold…' : 'Put on hold'}
        </button>
        <button
          type="button"
          className="fluid-btn fluid-btn--ghost"
          onClick={() => {
            setReason('');
            setError(null);
            onCancel();
          }}
          disabled={holding}
        >
          Cancel
        </button>
      </div>
      {error && <p className="fluid-alert fluid-alert--error">{error}</p>}
    </div>
  );
}

/** Remarks left at earlier tasks, as Orion handed them over. Showing them is this app's job; nothing is locked on them. */
function Remarks({ remarks }: { remarks: OrionRemark[] | null }) {
  if (remarks === null) {
    return <p className="fluid-alert fluid-alert--warning">Orion could not load the remarks for this file.</p>;
  }
  if (!remarks.length) return null;

  return (
    <section className="fluid-remarks" aria-label="Remarks from earlier tasks">
      <h2>Remarks from earlier tasks</h2>
      <ul>
        {remarks.map((remark, index) => (
          <li key={index}>
            <div className="fluid-remarks__meta">
              {[remark.task_name, remark.user_name, when(remark.task_updated_at)].filter(Boolean).join(' · ')}
            </div>
            <p>{remark.remarks}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}

function when(value: string): string {
  const time = Date.parse(value);
  return Number.isNaN(time) ? value : new Date(time).toLocaleString();
}
