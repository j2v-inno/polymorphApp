import { useEffect, useRef, useState } from 'react';
import { AppShell } from '../components/AppShell';
import { ORION_ENTRY_URL } from '../config';
import type { OrionEntry, OrionExternalPage, OrionOperatorChanged, OrionTheme } from './orion-external-page';
import { useQueueWork } from './useQueueWork';
import { WorkScreen } from './WorkScreen';

// This app's code on Orion's Web Apps screen. Process is live only on tasks
// whose Web App has it.
const WEB_APP_CODE = 'transapp';

// Until Orion's first `operator-changed`, transapp is still asking.
type Operator = { status: 'checking' } | OrionOperatorChanged;

function initialTheme(): OrionTheme {
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

/**
 * The operator's queue: Orion's External page, drawn by Orion into a box in
 * this app's own tab. Orion recognises her by her own Orion sign-in in this
 * browser; nothing about her is passed in.
 *
 * Pressing Process starts the file in Orion, and Orion says `file-started`.
 * Transapp then opens the task's own screen for it, in place of the queue
 * (useQueueWork, WorkScreen).
 */
export function QueueScreen() {
  const box = useRef<HTMLDivElement>(null);
  const page = useRef<OrionExternalPage | null>(null);
  const [theme, setTheme] = useState<OrionTheme>(initialTheme);
  // The theme as of now, for the mount: Orion's script can arrive after the
  // operator has already pressed Dark or Light, and update() before the mount
  // reaches no one.
  const themeNow = useRef(theme);
  themeNow.current = theme;
  const [operator, setOperator] = useState<Operator>({ status: 'checking' });
  const [loadError, setLoadError] = useState<string | null>(null);
  const queueWork = useQueueWork();
  const { work } = queueWork;

  // This app's own dark is `dark` on <html> (styles.css). In its own tab the
  // queue sets it; Orion is told separately, through `theme`.
  useEffect(() => {
    const root = document.documentElement;
    const had = root.classList.contains('dark');
    root.classList.toggle('dark', theme === 'dark');
    return () => {
      root.classList.toggle('dark', had);
    };
  }, [theme]);

  useEffect(() => {
    let cancelled = false;
    let stopListening: Array<() => void> = [];

    import(/* webpackIgnore: true */ ORION_ENTRY_URL)
      .then((orion: OrionEntry) => {
        if (cancelled || !box.current) return;
        // Listen first: Orion says who is signed in once it has asked, and
        // announces her open file as it loads; an event said before anyone
        // listens is lost.
        queueWork.bus.current = orion.bus;
        stopListening = [
          orion.bus.on('operator-changed', (said) => {
            if (cancelled) return;
            setOperator(said);
            queueWork.operatorChanged(said);
          }),
          orion.bus.on('file-started', (said) => {
            if (!cancelled) void queueWork.fileStarted(said);
          }),
          orion.bus.on('file-closed', (said) => {
            if (!cancelled) queueWork.fileClosed(said);
          }),
        ];
        page.current = orion.mountOrion(box.current, { theme: themeNow.current, webApp: WEB_APP_CODE });
      })
      .catch((err: unknown) => {
        console.error('[transapp] could not load Orion:', err);
        if (!cancelled) setLoadError(`Orion's queue could not be loaded from ${ORION_ENTRY_URL}.`);
      });

    // Leaving the queue takes Orion's page with it. Orion's unmount removes its
    // own listeners only, so this one is removed here.
    return () => {
      cancelled = true;
      stopListening.forEach((stop) => stop());
      queueWork.bus.current = null;
      page.current?.unmount();
      page.current = null;
    };
    // Mounted once; a theme change after the mount goes through update() below.
  }, []);

  useEffect(() => {
    page.current?.update({ theme });
  }, [theme]);

  const signedInLine = loadError
    ? undefined
    : operator.status === 'signed-in'
      ? `Signed in to Orion as ${operator.name}`
      : operator.status === 'signed-out'
        ? 'Not signed in to Orion'
        : operator.status === 'unreachable'
          ? 'Orion could not be reached'
          : 'Checking your Orion sign-in…';

  return (
    <AppShell
      fill
      aside={
        <div className="fluid-queue__aside">
          {signedInLine && (
            <span className="fluid-queue__operator" title={operator.status === 'signed-in' ? operator.email : undefined}>
              {signedInLine}
            </span>
          )}
          <button
            type="button"
            className="fluid-queue__theme"
            aria-pressed={theme === 'dark'}
            onClick={() => setTheme((current) => (current === 'dark' ? 'light' : 'dark'))}
          >
            {theme === 'dark' ? 'Light' : 'Dark'}
          </button>
        </div>
      }
    >
      {loadError ? (
        <div className="fluid-alert fluid-alert--error">{loadError}</div>
      ) : (
        <>
          {/* Where the work screen goes (the user, 2026-11-23, "for now"): in
              place of the queue, on the same page. Orion's page stays mounted
              but hidden behind it, because it is what notices a hold made
              elsewhere and says `file-closed`. A different layout (side by
              side, a tab of its own) changes only these lines. */}
          <div ref={box} className={`fluid-queue__box${work ? ' fluid-queue__box--hidden' : ''}`} />
          {work && <WorkScreen key={work.opened} work={work} onBack={queueWork.leave} onHeld={queueWork.held} />}
        </>
      )}
    </AppShell>
  );
}
