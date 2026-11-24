import { useCallback, useEffect, useRef, useState } from 'react';
import { NO_ANSWER, revalidateTaskContext } from '../api-client';
import { connectQueueFile, disconnectHost } from '../host';
import { queueAddress, queueFileFromPath } from '../mode-path';
import { fromFileStarted } from '../task-context';
import type { TaskContext } from '../types';
import type { OrionBus, OrionFileClosed, OrionFileStarted, OrionOperatorChanged } from './orion-external-page';
import { failedMessage, workScreenFor } from './work-file';

/**
 * A file the queue has a work screen open for. `ended` is set once the
 * screen can do no more for it: transapp finished (or sent back) it, held it,
 * Orion closed it from elsewhere, she was signed out of Orion, or someone else
 * signed in. The screen then shows why, with Back to queue.
 */
export type WorkEnded = 'finished' | 'held' | 'closed' | 'signed-out' | 'operator-changed';

export interface QueueWork {
  started: OrionFileStarted;
  taskContext: TaskContext;
  ended?: WorkEnded;
  /** One per opening: a screen reopened for the same file starts afresh. */
  opened: number;
  /** The screen is finishing the file (notifyWorking): Put on hold waits. */
  busy?: boolean;
}

// The screen stopped because of who is signed in to Orion, not because of the
// file: Orion's next announcement (she signed in again, or the new operator's
// own open file) replaces it.
const STOPPED_BY_SIGN_IN: Array<WorkEnded | undefined> = ['signed-out', 'operator-changed'];

// Marks a history entry this queue pushed, so Back to queue can step back to
// it rather than add another.
const HISTORY_KEY = 'transappQueueFile';

/**
 * Answers Orion's bus for files the External page started (`file-started`,
 * `file-closed`), and says `file-finished` and `file-failed` back.
 *
 * - The file is already hers when `file-started` arrives. Nothing here starts
 *   it: the screen is opened only after this app's server has found the file
 *   open for her (task-context/resolve, which only looks it up).
 * - A repeat for the file already open changes nothing; so does a file
 *   started while a screen is open, which Orion's lock prevents anyway.
 * - A screen this app has none for, a file the server cannot load, or no app
 *   token: `file-failed` with a short message, and no screen opens.
 * - The work screen has its own address under the queue (`/queue/file/<id>`),
 *   so Back returns to the queue. Leaving keeps the file open in Orion; the
 *   row's Continue (or the next load's announcement) opens it again.
 */
export function useQueueWork() {
  const bus = useRef<OrionBus | null>(null);
  const [work, setWorkState] = useState<QueueWork | null>(null);
  const workRef = useRef<QueueWork | null>(null);
  // The opening under way: its server check is still out. One object per
  // attempt, so a late answer can only clear its own.
  const opening = useRef<{ fileId: string } | null>(null);
  const signedInAs = useRef<string | null>(null);
  const gone = useRef(false);
  const openings = useRef(0);

  const setWork = useCallback((next: QueueWork | null) => {
    workRef.current = next;
    setWorkState(next);
  }, []);

  // The file left her hands through this app: say `file-finished`, after the
  // server's answer, and keep the screen on its result.
  const end = useCallback(
    (fileId: string, ended: 'finished' | 'held') => {
      const current = workRef.current;
      if (!current || current.started.file_id !== fileId || current.ended) return;
      setWork({ ...current, ended });
      bus.current?.emit('file-finished', { file_id: fileId });
    },
    [setWork],
  );

  const working = useCallback(
    (fileId: string, busy: boolean) => {
      const current = workRef.current;
      if (!current || current.started.file_id !== fileId || current.ended || !!current.busy === busy) return;
      setWork({ ...current, busy });
    },
    [setWork],
  );

  const fileStarted = useCallback(
    async (started: OrionFileStarted) => {
      const current = workRef.current;
      if (opening.current || (current && !STOPPED_BY_SIGN_IN.includes(current.ended))) return;

      const screen = workScreenFor(started.app_screen);
      if (!screen.ok) {
        bus.current?.emit('file-failed', { file_id: started.file_id, message: screen.message });
        return;
      }

      const attempt = { fileId: started.file_id };
      opening.current = attempt;
      // Before the first request: api-client gets its app token through the host.
      connectQueueFile({
        getAppToken: started.getAppToken,
        onFinished: () => end(started.file_id, 'finished'),
        onWorking: (busy) => working(started.file_id, busy),
      });

      const pointer = { ...fromFileStarted(started), taskCode: screen.taskCode };
      // Never throws: no answer at all is a failed result (NO_ANSWER), still a
      // failure Orion must hear, and the next file-started is not ignored.
      const result = await revalidateTaskContext(pointer);

      // Orion closed the file, someone else signed in, or the queue went away,
      // while the check was out.
      const stillWanted = opening.current === attempt && !gone.current;
      if (opening.current === attempt) opening.current = null;
      if (!stillWanted) return;

      if (!result.ok || !result.data) {
        disconnectHost();
        bus.current?.emit('file-failed', {
          file_id: started.file_id,
          message: failedMessage(
            'Transapp could not open this file',
            result.error === NO_ANSWER ? 'its server did not answer.' : result.error,
          ),
        });
        return;
      }

      // The server's answer is authoritative; the screen stays the task's choice.
      setWork({ started, taskContext: { ...pointer, ...result.data, taskCode: screen.taskCode }, opened: ++openings.current });
      showFileAddress(started.file_id);
    },
    [end, setWork, working],
  );

  const fileClosed = useCallback(
    (closed: OrionFileClosed) => {
      if (opening.current?.fileId === closed.file_id) {
        opening.current = null;
        disconnectHost();
        return;
      }
      const current = workRef.current;
      if (!current || current.started.file_id !== closed.file_id || current.ended) return;
      disconnectHost();
      setWork({ ...current, ended: 'closed' });
    },
    [setWork],
  );

  // Orion says nothing about the last operator's files when someone else signs
  // in, or when her sign-in ends, and no app token can be had for them: a
  // screen being opened is dropped, and an open one stops, saying why. The
  // file stays open in Orion. `unreachable` changes nothing.
  const operatorChanged = useCallback(
    (said: OrionOperatorChanged) => {
      if (said.status === 'unreachable') return;
      const now = said.status === 'signed-in' ? said.email : null;
      const before = signedInAs.current;
      signedInAs.current = now;
      if (before === null || now === before) return;

      if (opening.current) {
        opening.current = null;
        disconnectHost();
      }
      const current = workRef.current;
      if (current && !current.ended) {
        disconnectHost();
        setWork({ ...current, ended: now === null ? 'signed-out' : 'operator-changed' });
      }
    },
    [setWork],
  );

  /** Back to queue: closes the screen. The file stays open in Orion unless it has ended. */
  const leave = useCallback(() => {
    disconnectHost();
    const current = workRef.current;
    setWork(null);
    const state = window.history.state as Record<string, unknown> | null;
    if (current && state?.[HISTORY_KEY] === current.started.file_id) {
      window.history.back();
    } else {
      window.history.replaceState(null, '', queueAddress());
    }
  }, [setWork]);

  /** Put on hold has been answered ok by this app's server. */
  const held = useCallback((fileId: string) => end(fileId, 'held'), [end]);

  useEffect(() => {
    gone.current = false;
    // A load at a file's address (a reload, a pasted link) starts on the
    // queue: the file comes back only when Orion announces it as open.
    if (queueFileFromPath() !== undefined) window.history.replaceState(null, '', queueAddress());

    const onPop = () => {
      const fileId = queueFileFromPath();
      const current = workRef.current;
      if (fileId === undefined) {
        if (current) {
          disconnectHost();
          setWork(null);
        }
        return;
      }
      // Forward to a screen that has been closed: only Continue reopens it.
      if (!current || current.started.file_id !== fileId) window.history.replaceState(null, '', queueAddress());
    };
    window.addEventListener('popstate', onPop);
    return () => {
      gone.current = true;
      window.removeEventListener('popstate', onPop);
      disconnectHost();
    };
  }, [setWork]);

  return { bus, work, fileStarted, fileClosed, operatorChanged, leave, held };
}

function showFileAddress(fileId: string): void {
  const address = queueAddress(fileId);
  if (window.location.pathname === address) {
    window.history.replaceState({ [HISTORY_KEY]: fileId }, '', address);
  } else {
    window.history.pushState({ [HISTORY_KEY]: fileId }, '', address);
  }
}
