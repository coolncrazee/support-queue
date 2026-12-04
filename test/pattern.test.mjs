import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseCSV, analyze, patternSummary, escalationMessage } from '../js/rules.js';
import { checkEscalation } from '../js/checks.js';

const base = parseCSV(readFileSync(new URL('../tickets.csv', import.meta.url), 'utf8'));
const run = (edits = {}) => analyze(base, edits, '2026-10-05');
const fw = r => r.patterns.find(p => p.level === 'escalate');
const log = (text, kind = 'note') => ({ at: '2026-10-05T14:00:00Z', text, kind });

test('restart claim comes only from evidence (Maya\'s note), not a template', () => {
  const r = run();
  const s = patternSummary(fw(r), r.items).sentences.join(' ');
  assert.match(s, /Restart was already given to Maya \(T-101\)/);
  assert.doesNotMatch(s, /Daniel|Priya[^,]*restart/);
  assert.doesNotMatch(escalationMessage(fw(r), r.items, r.patterns), /Restarting hasn't fixed it/);
});

test('a note saying restart was tried is picked up', () => {
  const r = run({ 'T-102': { log: [log('Daniel tried a restart, stopped again an hour later')] } });
  assert.match(patternSummary(fw(r), r.items).sentences.join(' '), /Maya \(T-101\) and Daniel \(T-102\)/);
});

test('escalation state follows the tickets', () => {
  let r = run();
  assert.equal(patternSummary(fw(r), r.items).evidence.escalation, 'not sent');
  const sent = Object.fromEntries(['T-101', 'T-102', 'T-103', 'T-109'].map(id => [id, { status: 'waiting on engineering', log: [log('Escalated', 'escalated')] }]));
  r = run(sent);
  assert.match(patternSummary(fw(r), r.items).sentences.join(' '), /Sent to engineering/);
});

test('resolving Maya\'s tickets drops the pattern below the escalation bar', () => {
  const r = run({ 'T-101': { status: 'resolved', resolution: 'x' }, 'T-109': { status: 'resolved', resolution: 'x' } });
  assert.equal(fw(r), undefined);
  assert.ok(r.patterns.some(p => p.level === 'watch' && p.symptom === 'stops mid-cycle'));
});

test('AI escalation checks: missing ticket and unsupported restart claim are blocked', () => {
  const r = run({ 'T-101': { log: [] } });
  const p = fw(r);
  const good = 'Hi Wei, 3 customers report stops mid-cycle on 2.4.1: T-101, T-109, T-102, T-103. Known bug?';
  assert.deepEqual(checkEscalation(good, p, r.items).filter(x => x.level === 'block'), []);
  assert.ok(checkEscalation('2.4.1 issue on T-101 and T-102. Known?', p, r.items).some(x => /Leaves out/.test(x.text)));
  // Remove the only restart evidence: drop Maya's note by resolving nothing but checking a ticket set without it
  const noMaya = { ...p, tickets: ['T-102', 'T-103'] };
  assert.ok(checkEscalation('T-102 T-103 on 2.4.1, restarting did not help. Fix?', noMaya, r.items).some(x => /restart/.test(x.text)));
});
