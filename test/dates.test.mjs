// Calendar arithmetic has to come out the same in every timezone.
//
// Each case runs in a child process with TZ pinned, because the bugs this guards
// against only exist away from the machine the code was written on: local noon
// printed with toISOString() is the previous day east of UTC+12, and a UTC
// "today" is tomorrow every evening in the Americas.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const analytics = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server', 'analytics.js');

function inZone(tz, body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-tz-'));
  try {
    const script = `const A = await import(${JSON.stringify(analytics)});\n${body}`;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, TZ: tz, FINSTORE_DB_DIR: dir, FINSTORE_KEYS_FILE: path.join(dir, 'keys.env'), PLAID_CLIENT_ID: '', PLAID_SECRET: '' },
      encoding: 'utf8',
    });
    return JSON.parse(out);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const CASES = `console.log(JSON.stringify({
  back40: A.addDays('2027-03-01', -40),
  forward: A.addDays('2026-01-10', 1),
  overYear: A.addDays('2026-12-31', 1),
  leap: A.addDays('2028-02-28', 1),
  dst: A.daysBetween('2026-03-07', '2026-03-09'),
  span: A.daysBetween('2026-01-20', '2027-03-01'),
  evening: A.localDate(new Date('2026-10-01T02:00:00Z')),
}));`;

const results = new Map();
for (const tz of ['Pacific/Auckland', 'Pacific/Kiritimati', 'America/Los_Angeles', 'UTC']) {
  test(`day arithmetic does not slip a day in ${tz}`, () => {
    const r = inZone(tz, CASES);
    results.set(tz, r);
    assert.equal(r.back40, '2027-01-20', 'forty days before the RRSP deadline is the 20th, everywhere');
    assert.equal(r.forward, '2026-01-11');
    assert.equal(r.overYear, '2027-01-01');
    assert.equal(r.leap, '2028-02-29');
    assert.equal(r.dst, 2, 'a DST weekend is still two days long');
    assert.equal(r.span, 405);
  });
}

test('"today" is the local calendar day, not the UTC one', () => {
  // 7pm on September 30 in California is already October 1 in UTC. A sync, a
  // month boundary or a bill due "today" must land on the 30th.
  const la = results.get('America/Los_Angeles') ?? inZone('America/Los_Angeles', CASES);
  const ak = results.get('Pacific/Auckland') ?? inZone('Pacific/Auckland', CASES);
  assert.equal(la.evening, '2026-09-30');
  assert.equal(ak.evening, '2026-10-01');
});
