import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseCSV, analyze, addBusinessDays, factsFor, applyEdits } from '../js/rules.js';

const base = parseCSV(readFileSync(new URL('../tickets.csv', import.meta.url), 'utf8'));
const run = (edits = {}) => analyze(base, edits, '2026-10-05');
const byId = (r, id) => r.items.find(i => i.t.ticket_id === id);

test('loads all 12 tickets with every column', () => {
  assert.equal(base.length, 12);
  assert.equal(base[0].notes, "Two earlier tickets were closed with 'restart the unit'.");
  assert.equal(base[1].notes, '');
});

test('business days skip weekends', () => {
  assert.equal(addBusinessDays('2026-10-02', 1), '2026-10-05'); // Fri -> Mon
  assert.equal(addBusinessDays('2026-10-03', 1), '2026-10-05'); // Sat -> Mon
  assert.equal(addBusinessDays('2026-10-01', 1), '2026-10-02'); // Thu -> Fri
});

test('reply clock: Thu-or-earlier is overdue, Fri/weekend is due today', () => {
  const r = run();
  for (const id of ['T-102', 'T-104', 'T-108', 'T-109', 'T-112']) assert.equal(byId(r, id).f.replyState, 'overdue', id);
  for (const id of ['T-101', 'T-103', 'T-106', 'T-107', 'T-111']) assert.equal(byId(r, id).f.replyState, 'due today', id);
  assert.equal(byId(r, 'T-105').f.replyState, undefined); // we wrote last
});

test('house-rule facts', () => {
  const r = run();
  const tom = byId(r, 'T-104').f;
  assert.equal(tom.claimDeadline, '2026-10-06'); assert.equal(tom.claimDaysLeft, 1);
  const maya = byId(r, 'T-101').f;
  assert.equal(maya.refundWindowCloses, '2026-09-24'); assert.equal(maya.refundEligible, false);
  const andre = byId(r, 'T-108').f;
  assert.equal(andre.refundEligible, true); assert.equal(andre.refundWindowDaysLeft, 5);
  const grace = byId(r, 'T-105').f;
  assert.equal(grace.warehouseHold, true); assert.equal(grace.daysSinceArrival, 9);
  assert.equal(byId(r, 'T-110').f.promiseDaysLate, 9);
});

test('ranking follows the house rules', () => {
  const order = run().items.map(i => i.t.ticket_id);
  assert.deepEqual(order.slice(0, 5), ['T-104', 'T-109', 'T-101', 'T-108', 'T-110']);
  assert.equal(order.at(-1), 'T-111');
  // Maya's two tickets sit together
  assert.equal(order.indexOf('T-101') - order.indexOf('T-109'), 1);
});

test('firmware 2.4.1 pattern found; amber flagged as watch', () => {
  const { patterns } = run();
  const p = patterns.find(p => p.level === 'escalate');
  assert.equal(p.firmware, '2.4.1');
  assert.deepEqual([...p.tickets].sort(), ['T-101', 'T-102', 'T-103', 'T-109']);
  assert.ok(!p.tickets.includes('T-106')); // Wi-Fi is a different problem
  assert.ok(!p.tickets.includes('T-112')); // runs normally
  assert.ok(patterns.some(p => p.level === 'watch' && p.tickets.includes('T-112')));
});

test('edits change the ranking: filing the claim drops T-104 from #1', () => {
  const r = run({ 'T-104': { flags: { claimFiled: true }, lastReplyFrom: 'us', lastReplyDate: '2026-10-05' } });
  assert.notEqual(r.items[0].t.ticket_id, 'T-104');
});

test('resolved tickets sink and lose their rank', () => {
  const r = run({ 'T-111': { status: 'resolved', resolution: 'Sent order link' } });
  assert.equal(r.items.at(-1).t.ticket_id, 'T-111');
  assert.equal(r.items.at(-1).rank, null);
});
