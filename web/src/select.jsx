import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';

// Themed replacement for native <select> — the OS popup can't be styled.
export default function Select({ value, options, onChange, minWidth = 150 }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  const pop = useRef(null);

  useEffect(() => {
    const onDoc = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    const onKey = (e) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, []);

  // The list opens under the button's left edge. On a phone that can run past
  // the screen's right side (a select in the right-hand column with long
  // labels), so slide it back in, and never let it be wider than the screen.
  useLayoutEffect(() => {
    const el = pop.current;
    if (!open || !el) return;
    const gutter = 8;
    const vw = document.documentElement.clientWidth;
    el.style.maxWidth = `${vw - gutter * 2}px`;
    const r = el.getBoundingClientRect();
    const over = r.right - (vw - gutter);
    if (over > 0) el.style.transform = `translateX(${-Math.min(over, r.left - gutter)}px)`;
  }, [open]);

  const current = options.find((o) => o.value === value);
  return (
    <div className={`sel${open ? ' open' : ''}`} ref={ref}>
      <button type="button" className="sel-btn" style={{ minWidth }} onClick={() => setOpen(!open)}>
        <span className="sel-label">{current?.label ?? value}</span>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M6 9l6 6 6-6" /></svg>
      </button>
      {open && (
        <div className="sel-pop" ref={pop}>
          {options.map((o) => (
            <button type="button" key={String(o.value)} className={`sel-opt${o.value === value ? ' active' : ''}`}
              onClick={() => { onChange(o.value); setOpen(false); }}>
              <span className="check">
                {o.value === value && (
                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                    strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path d="M20 6L9 17l-5-5" /></svg>
                )}
              </span>
              {o.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
