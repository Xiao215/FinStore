import db from './db.js';
import {
  SPEND_FILTER, INCOME_FILTER, round2, today, addDays, monthOf, shiftMonth, daysInMonth,
  monthStart, monthEnd, incomeKind, INCOME_LABELS, spendFilter, categoryLabel,
} from './analytics.js';
import { valueSeries } from './series.js';
import { detectStreams, merchantKey } from './recurring.js';
import { comparableRange } from './compare.js';
import { savingsRate } from './savingsrate.js';

// The month in review: the retrospective half of the Insights page, one month
// told properly — what came in and from where, what went out and on what, and
// what net worth did across it. Its savings rate is the true one
// (savingsrate.js), not income less spending over income.

const catLabel = (c) => categoryLabel(c).toLowerCase();

export function monthReview({ month = monthOf(today()), currency = 'USD', asOf = today() } = {}) {
  const isCurrent = month === monthOf(asOf);
  const prev = shiftMonth(month, -1);
  // A month's own figures are whatever has posted in it. The month before is
  // compared over the same days while this one is in progress — the 1st to the
  // 15th against the 1st to the 15th — never a half month against a whole one
  // (compare.js).
  // Rows dated after asOf (a bank's post-dated charge) haven't happened yet.
  const range = { from: monthStart(month), to: isCurrent && asOf < monthEnd(month) ? asOf : monthEnd(month) };
  const prevRange = isCurrent ? comparableRange(asOf, prev) : { from: monthStart(prev), to: monthEnd(prev) };

  const totals = ({ from, to }) => db.prepare(`
    SELECT
      SUM(CASE WHEN ${SPEND_FILTER} THEN amount ELSE 0 END) AS spend,
      SUM(CASE WHEN ${INCOME_FILTER} THEN -amount ELSE 0 END) AS income
    FROM transactions WHERE currency = ? AND date BETWEEN ? AND ?`).get(currency, from, to);

  const cur = totals(range);
  const before = totals(prevRange);
  const beforeWhole = isCurrent ? totals({ from: monthStart(prev), to: monthEnd(prev) }) : before;
  const spend = round2(cur?.spend || 0);
  const income = round2(cur?.income || 0);

  // Four named categories plus a fold-up bucket: the split bar has five colours
  // to give out (the fifth belongs to "other" by convention), and a legend of
  // nine categories stops being a legend.
  const allCats = db.prepare(`
    SELECT COALESCE(category, 'OTHER') AS category, SUM(amount) AS total, COUNT(*) AS n,
           SUM(CASE WHEN amount < 0 THEN -amount ELSE 0 END) AS refunded
    FROM transactions WHERE currency = ? AND date BETWEEN ? AND ? AND ${SPEND_FILTER}
    GROUP BY 1 ORDER BY total DESC`).all(currency, range.from, range.to);

  // A category can finish the month NEGATIVE — a refund arriving for something
  // bought in an earlier month. It's a real part of the total and must not be
  // folded in with small positive categories, where it would cancel them out and
  // leave the visible bars summing to more than the month did.
  const credited = allCats.filter((c) => c.total < 0);
  const spent = allCats.filter((c) => c.total > 0);
  const cats = spent.slice(0, 4);
  const rest = spent.slice(4);
  if (rest.length) {
    cats.push({
      category: 'OTHER_FOLD',
      total: rest.reduce((s2, r) => s2 + r.total, 0),
      n: rest.reduce((s2, r) => s2 + r.n, 0),
      refunded: rest.reduce((s2, r) => s2 + r.refunded, 0),
      fold: rest.length,
    });
  }

  const biggest = db.prepare(`
    SELECT t.id, t.date, COALESCE(t.display_name, t.merchant, t.name) AS name, COALESCE(t.merchant, t.name) AS bank_name,
           t.amount, t.category, a.name AS account
    FROM transactions t JOIN accounts a ON a.id = t.account_id
    WHERE t.currency = ? AND t.date BETWEEN ? AND ? AND ${spendFilter('t')}
    ORDER BY t.amount DESC LIMIT 5`).all(currency, range.from, range.to);

  // Where the month's money actually came from. A single "income" figure is the
  // most misread number in any finance app: two biweekly paycheques, a tax
  // refund and a one-off contract all land in it, and the total then looks like
  // a salary nobody earns. Plaid's detail code already separates them, and the
  // recurring detector knows which deposits arrive on a schedule.
  const inflows = db.prepare(`
    SELECT date, name, merchant, amount, category_detail
    FROM transactions
    WHERE currency = ? AND date BETWEEN ? AND ? AND ${INCOME_FILTER}`)
    .all(currency, range.from, range.to);
  const paidStreams = new Map(detectStreams({ scope: 'cash', asOf })
    .filter((st) => st.direction === 'in' && st.currency === currency)
    .map((st) => [merchantKey(st.rawMerchant || st.merchant), st]));

  const sources = new Map();
  for (const r of inflows) {
    const key = merchantKey(r.merchant || r.name);
    const kind = incomeKind(r.category_detail);
    const id = `${kind}|${key}`;
    if (!sources.has(id)) {
      const stream = paidStreams.get(key);
      sources.set(id, {
        kind,
        kindLabel: INCOME_LABELS[kind] || 'Other income',
        label: stream?.merchant || r.merchant || r.name,
        total: 0,
        count: 0,
        dates: new Set(),
        recurring: !!stream,
        cadence: stream?.cadenceLabel || null,
        // What one payment is actually worth — the number people think of as
        // "my salary" and which a monthly total never shows.
        perPayment: stream ? stream.amount : null,
      });
    }
    const src = sources.get(id);
    src.total = round2(src.total - r.amount);   // inflows are negative in Plaid's convention
    src.count += 1;
    src.dates.add(r.date);
  }
  const incomeSources = [...sources.values()]
    .map(({ dates, ...rest }) => ({ ...rest, payments: dates.size }))
    .sort((a, b) => b.total - a.total);
  const regularPay = round2(incomeSources.filter((x) => x.recurring).reduce((s2, x) => s2 + x.total, 0));

  // Net worth movement across the month, from the snapshot series. The change
  // is measured on `value - joined` (series.js): an account linked or added
  // during the month brings its balance with it, and that is when counting
  // began, not a gain. `complete: false` keeps the days before such an account
  // appeared, so a month with one in it still has a start. `from` is then the
  // start on today's footing (to − change), and `joined` is what arrived by
  // linking or adding, for anything that wants to say so.
  const series = valueSeries('net_worth', currency, null, { complete: false });
  const start = monthStart(month);
  const end = isCurrent ? asOf : monthEnd(month);
  const at = (d) => {
    let best = null;
    for (const p of series) { if (p.date <= d) best = p; else break; }
    return best;
  };
  const nwStart = at(addDays(start, -1));
  const nwEnd = at(end);
  const level = (p) => p.value - (p.joined ?? 0);
  const nwChange = nwStart && nwEnd ? round2(level(nwEnd) - level(nwStart)) : null;
  const netWorth = nwStart && nwEnd && nwStart.date !== nwEnd.date
    ? {
      from: round2(nwEnd.value - nwChange), to: nwEnd.value, change: nwChange,
      // Net of closings: what accounts added this month brought, less what
      // accounts closed this month took away.
      joined: round2((nwEnd.joined ?? 0) - (nwStart.joined ?? 0)),
      fromDate: nwStart.date, toDate: nwEnd.date,
    }
    : null;

  const savings = savingsRate({ currency, from: range.from, to: range.to, asOf });

  return {
    month, currency, isCurrent,
    spend, income,
    // Income less spending: what the month kept in the accounts the ledger
    // sees. The savings rate also counts payroll, the match and vests.
    saved: round2(income - spend),
    savingsRate: savings.rate,
    savings,
    // `spend` and `income` cover the same days as this month (all of it once the
    // month is over); `through` is the last of those days, and `whole` is the
    // previous month in full, for anything that wants to say "out of".
    prev: {
      month: prev, spend: round2(before?.spend || 0), income: round2(before?.income || 0),
      through: prevRange.to, sameDays: isCurrent,
      whole: { spend: round2(beforeWhole?.spend || 0), income: round2(beforeWhole?.income || 0) },
    },
    incomeSources,
    regularPay,
    otherIncome: round2(income - regularPay),
    // Against a month that came out in credit (refunds over spending) a
    // percentage means nothing: −300% "down" from −$50 to $100.
    spendChange: before?.spend > 0 ? round2(((spend - before.spend) / before.spend) * 100) : null,
    categories: cats.map((c) => ({
      ...c, total: round2(c.total), refunded: round2(c.refunded || 0),
      label: c.fold ? `Other (${c.fold})` : catLabel(c.category),
    })),
    // Categories that ended the month in credit, listed apart so the bars stay
    // honest and the difference between them and the total is explained rather
    // than hidden.
    credited: credited.map((c) => ({
      category: c.category, label: catLabel(c.category),
      total: round2(-c.total), refunded: round2(c.refunded || 0),
    })),
    biggest: biggest.map((b) => ({ ...b, amount: round2(b.amount) })),
    netWorth,
    daysElapsed: isCurrent ? Number(asOf.slice(8, 10)) : daysInMonth(month),
    daysInMonth: daysInMonth(month),
  };
}
