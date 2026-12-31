import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { withNewToast, onScreen } from './toastqueue.js';

// Toasts with undo, in place of window.confirm.
//
// A confirm dialog asks "are you sure?" before every delete, which trains people
// to click OK without reading. Doing the thing and offering to take it back for
// a few seconds is both faster and safer: the common case costs nothing, and the
// mistake costs one click.
//
// Two shapes, one look:
//   toast('Goal deleted', { undo })     the action already ran; Undo reverses it.
//                                       If reversing fails, a toast says so.
//   toast('Removing ACME…', { commit }) the action waits for the toast to go:
//                                       Undo means it never runs. For what the
//                                       server can't take back (removing a bank
//                                       and its history, erasing data).
// A pending commit runs when its toast times out or is closed, never because
// newer toasts arrived: at most three toasts show, the ones pushed out to
// make room are plain or undo toasts, never a commit still waiting, and
// anything beyond three waits its turn with its timer not yet started
// (toastqueue.js). An Undo that fails never runs the commit either. Leaving
// the page while one is pending asks first.

const ToastContext = createContext(() => {});

export function useToast() {
  return useContext(ToastContext);
}

export function ToastProvider({ children }) {
  const [toasts, setToasts] = useState([]);
  // The list as last set, so working out the next one happens outside the
  // state updater (which React may run twice) and its side effects run once.
  const shown = useRef([]);
  const seq = useRef(0);
  // id → commit still waiting to run
  const pending = useRef(new Map());

  const show = useCallback((next) => {
    shown.current = next;
    setToasts(next);
  }, []);

  const toast = useCallback((message, { undo, commit, tone, ms } = {}) => {
    const id = ++seq.current;
    if (commit) pending.current.set(id, commit);
    const canUndo = !!(undo || commit);
    // Room for the newest: the oldest plain or undo toasts go. A commit still
    // waiting stays until it times out, is closed or is undone, so a burst of
    // toasts can never run it early; past three, the newest waits its turn
    // (toastqueue.js).
    show(withNewToast(shown.current, { id, message, undo, canUndo, tone, ms: ms ?? (canUndo ? 7000 : 3500) },
      (tid) => pending.current.has(tid)));
    return id;
  }, [show]);

  // A toast leaves: by its timer, its close, or its Undo. A commit still
  // waiting runs unless it was undone; a failing one says so.
  const dismiss = useCallback((id, { undone = false } = {}) => {
    show(shown.current.filter((t) => t.id !== id));
    const commit = pending.current.get(id);
    if (!commit) return;
    pending.current.delete(id);
    if (undone) return;
    Promise.resolve().then(commit).catch((e) => {
      console.error('[FinStore] action failed:', e);
      toast(`That didn't go through: ${e?.message || 'the server refused it'}.`, { tone: 'bad', ms: 7000 });
    });
  }, [show, toast]);

  // An Undo that fails leaves the thing done: say so instead of closing as
  // if it worked.
  const undoFailed = useCallback((e) => {
    toast(`Couldn't undo that${e?.message ? `: ${e.message}` : '.'}`, { tone: 'bad', ms: 7000 });
  }, [toast]);

  useEffect(() => {
    const warn = (e) => {
      if (!pending.current.size) return;
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, []);

  return (
    <ToastContext.Provider value={toast}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {onScreen(toasts).map((t) => <Toast key={t.id} t={t} onClose={(o) => dismiss(t.id, o)} onUndoFailed={undoFailed} />)}
      </div>
    </ToastContext.Provider>
  );
}

function Toast({ t, onClose, onUndoFailed }) {
  const [busy, setBusy] = useState(false);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const timer = setTimeout(() => close.current(), t.ms);
    return () => clearTimeout(timer);
  }, [t.ms]);
  return (
    <div className={`toast${t.tone ? ` tone-${t.tone}` : ''}`}>
      <span>{t.message}</span>
      {t.canUndo && (
        <button className="toast-undo" disabled={busy} onClick={async () => {
          setBusy(true);
          try {
            if (t.undo) await t.undo();
          } catch (e) {
            // Nothing was taken back; this toast goes and a bad one says so.
            // Undo was still asked for, so a commit waiting behind it never
            // runs.
            close.current({ undone: true });
            onUndoFailed(e);
            return;
          }
          close.current({ undone: true });
        }}>Undo</button>
      )}
    </div>
  );
}
