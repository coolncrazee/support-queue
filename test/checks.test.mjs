import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseCSV, analyze } from '../js/rules.js';
import { checkDraft } from '../js/checks.js';

const base = parseCSV(readFileSync(new URL('../tickets.csv', import.meta.url), 'utf8'));
const item = id => analyze(base, {}, '2026-10-05').items.find(i => i.t.ticket_id === id);
const draft = (o) => ({ action: '', escalate_to: 'none', customer_reply: '', internal_message: '', ...o });

test('blocks a refund offer outside the 30-day window (Maya)', () => {
  const c = checkDraft(draft({ escalate_to: 'engineering', customer_reply: "I'm sorry. We'll process your full refund today." }), item('T-101'));
  assert.ok(c.some(x => x.level === 'block' && x.rule === 2));
});

test('allows an honest "no refund, warranty repair" reply', () => {
  const c = checkDraft(draft({ escalate_to: 'engineering', customer_reply: "Your unit is outside the 30-day refund window, so we can't offer a refund. We will repair or replace it under warranty." }), item('T-101'));
  assert.ok(!c.some(x => x.level === 'block'));
});

test('blocks refund-issued before warehouse confirms (Grace)', () => {
  const bad = checkDraft(draft({ customer_reply: 'Your refund has been issued today.' }), item('T-105'));
  assert.ok(bad.some(x => x.level === 'block' && x.rule === 4));
  const ok = checkDraft(draft({ customer_reply: "We'll issue your refund as soon as the warehouse confirms receipt." }), item('T-105'));
  assert.ok(!ok.some(x => x.level === 'block'));
});

test('warns when the carrier claim is not in the action (Tom)', () => {
  const c = checkDraft(draft({ action: 'Reply to Tom.' }), item('T-104'));
  assert.ok(c.some(x => x.rule === 3));
});

test('warns on missing engineering escalation and restart advice for the 2.4.1 pattern', () => {
  const c = checkDraft(draft({ customer_reply: 'Please restart the unit.' }), item('T-103'));
  assert.equal(c.filter(x => x.level === 'warn').length, 2);
});

test('warns on unowned date promises', () => {
  const c = checkDraft(draft({ customer_reply: 'Your replacement will ship by Oct 7.' }), item('T-110'));
  assert.ok(c.some(x => /date/.test(x.text)));
});

test('blocks a promised exception, allows "I will ask my manager"', () => {
  const bad = checkDraft(draft({ escalate_to: 'engineering', customer_reply: "We'll make an exception and refund you." }), item('T-101'));
  assert.ok(bad.some(x => x.rule === 'exceptions'));
  const ok = checkDraft(draft({ escalate_to: 'engineering', customer_reply: "I'm asking my manager whether an exception is possible." }), item('T-101'));
  assert.ok(!ok.some(x => x.rule === 'exceptions'));
});
