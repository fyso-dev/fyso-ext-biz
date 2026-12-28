import { useEffect, useRef } from '@fyso/panel';
import type { Read } from './api';
import type { Thread } from './model';

const LOOK = 1000, RETRY = 5000;

/** The person is looking: this document shows, and the window that holds it has the focus, in this page or around it. */
function looking() {
  if (document.visibilityState !== 'visible') return false;
  try { return (window.top ?? window).document.hasFocus(); } catch { return document.hasFocus(); }
}

/**
 * Marks as read the thread on screen while the person looks at it. The focus may come back to the panel, to this page or to
 * the conversation beside it, and no one event tells them all: while something is unread, look again. Each last message is
 * written once: again only when it failed for a moment, never after a refusal (a project in read-only).
 */
export function useRead(thread:Thread, read:Read) {
  const written = useRef(0), last = thread.eventos.at(-1)?.seq ?? 0, unread = thread.nuevos > 0;
  useEffect(() => {
    if (!unread || last <= written.current) return;
    let timer:ReturnType<typeof setInterval>|undefined, over = false;
    const look = () => {
      if (!looking()) return false;
      clearInterval(timer);
      written.current = last;
      void read(thread.id, last).then(done => {
        if (done) return;
        written.current = 0;
        if (!over) timer = setInterval(look, RETRY);
      });
      return true;
    };
    if (!look()) timer = setInterval(look, LOOK);
    return () => { over = true; clearInterval(timer); };
  }, [last, unread]);
}
