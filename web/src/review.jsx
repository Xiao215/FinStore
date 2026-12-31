import React from 'react';
import { fmtMoney, daysInMonth } from './api.js';
import { Stat } from './ui.jsx';

// Periods on the Spending page: how a stretch of days is named, and the three
// figures at the top of it (spent, money in, kept) against the period it is
// compared with. The month-in-review card that lived here told the category
// split a second time; the category table on Spending is the one telling now.

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const parts = (d) => ({ y: Number(d.slice(0, 4)), m: Number(d.slice(5, 7)), day: Number(d.slice(8, 10)) });
const lastDay = (y, m) => daysInMonth(`${y}-${String(m).padStart(2, '0')}`);

/**
 * A range as people say it: "October 2026", "Nov 1–16, 2026",
 * "Jan 1 – Nov 16, 2026", "Dec 1, 2025 – Feb 3, 2026".
 */
export function fmtRange(from, to) {
  if (!from || !to) return '';
  const a = parts(from);
  const b = parts(to);
  const sameMonth = a.y === b.y && a.m === b.m;
  if (sameMonth && a.day === 1 && b.day === lastDay(b.y, b.m)) return `${LONG[a.m - 1]} ${a.y}`;
  if (a.y === b.y && a.m === 1 && a.day === 1 && b.m === 12 && b.day === 31) return String(a.y);
  if (from === to) return `${MONTHS[a.m - 1]} ${a.day}, ${a.y}`;
  if (sameMonth) return `${MONTHS[a.m - 1]} ${a.day}–${b.day}, ${a.y}`;
  if (a.y === b.y) return `${MONTHS[a.m - 1]} ${a.day} – ${MONTHS[b.m - 1]} ${b.day}, ${a.y}`;
  return `${MONTHS[a.m - 1]} ${a.day}, ${a.y} – ${MONTHS[b.m - 1]} ${b.day}, ${b.y}`;
}

// "+$70" / "−$20": a change, signed, in whole units.
export function fmtChange(n, currency) {
  if (n == null || !Number.isFinite(n)) return '—';
  if (Math.round(n) === 0) return fmtMoney(0, currency, 0);
  return `${n > 0 ? '+' : '−'}${fmtMoney(Math.abs(n), currency, 0)}`;
}

// Spending going up is the bad direction; money in and kept going up is good.
const tone = (n, upIsGood) => (Math.round(n || 0) === 0 ? undefined : (n > 0) === upIsGood ? 'up' : 'down');

/** Spent, money in and kept for the period, each against the other period. */
export function PeriodSummary({ data }) {
  const { a, b, currency } = data;
  const vs = fmtRange(b.from, b.to);
  const line = (now, before) => `${fmtChange(now - before, currency)} vs ${vs}`;
  // Whole units, so kept is money in less spent as written, not rounded on
  // its own (which can land a unit away from the two beside it).
  const kept = Math.round(a.income) - Math.round(a.spend);
  return (
    <div className="review-grid spend-summary">
      <Stat label="Spent" value={fmtMoney(a.spend, currency, 0)}
        sub={<span className={`delta-text ${tone(a.spend - b.spend, false) || ''}`}>{line(a.spend, b.spend)}</span>} />
      <Stat label="Money in" value={fmtMoney(a.income, currency, 0)}
        sub={<span className={`delta-text ${tone(a.income - b.income, true) || ''}`}>{line(a.income, b.income)}</span>} />
      {/* The savings rate is the true one (server savingsrate.js): it counts
          payroll, the match and vests as well as what was kept here. */}
      <Stat label="Kept" value={fmtMoney(kept, currency, 0)} tone={a.kept >= 0 ? 'up' : 'down'}
        sub={a.savingsRate?.rate != null
          ? <span title={a.savingsRate.definition}><span className="money">{Math.round(a.savingsRate.rate)}%</span> savings rate{a.savingsRate.estimated ? ' (part estimated)' : ''}</span>
          : ' '} />
      <Stat label="Charges" value={a.count.toLocaleString()}
        sub={`${b.count.toLocaleString()} in ${vs}`} />
    </div>
  );
}
