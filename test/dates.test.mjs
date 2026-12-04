import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseCSV, analyze, escalationMessage } from '../js/rules.js';
import { checkDraft, checkEscalation } from '../js/checks.js';

const base = parseCSV(readFileSync(new URL('../tickets.csv', import.meta.url), 'utf8'));
const r = analyze(base, {}, '2026-10-05');
const item = id => r.items.find(i => i.t.ticket_id === id);
const draft = o => ({ action: '', escalate_to: 'none', customer_reply: '', internal_message: '', carrier_claim: '', ...o });
const blocks = c => c.filter(x => x.level === 'block');

// Verbatim from the live site, Oct 5 run (Haiku 5.5).
const tomReply = "We're sorry it took us so long to get back to you after your message of September 24. That delay was on our side, and we apologise. We're filing a damage claim with the carrier today so the transit damage is documented.";
const tomCarrier = 'Ticket T-104, customer Tom Lindqvist (US), LILA firmware 2.3.0. Box arrived crushed and lid cracked; customer photos attached to the ticket. Delivered 2026-09-24 (13 days ago). Carrier claim NOT yet filed; deadline is Tue Oct 6 2026, so it must be filed today.';

test('real AI miss: "Delivered 2026-09-24" for Tom (delivered Sep 22) is blocked', () => {
  const c = checkDraft(draft({ action: 'File the carrier claim today.', customer_reply: tomReply, carrier_claim: tomCarrier }), item('T-104'));
  assert.ok(blocks(c).some(x => /Delivered 2026-09-24/.test(x.text) && /Tue Sep 22/.test(x.text)), JSON.stringify(c));
});

test('real AI miss: internal details in a carrier claim are blocked', () => {
  const c = checkDraft(draft({ action: 'File the carrier claim.', carrier_claim: tomCarrier.replace('2026-09-24', '2026-09-22') }), item('T-104'));
  assert.ok(blocks(c).some(x => /internal detail/.test(x.text)));
});

test('correct dates pass: "message of September 24", "delivered Sep 22", "deadline Oct 6"', () => {
  const c = checkDraft(draft({ action: 'File the carrier claim before the deadline on Oct 6.', customer_reply: tomReply,
    carrier_claim: 'Tom Lindqvist. Delivered September 22, 2026. Box crushed, lid cracked. Photos available.' }), item('T-104'));
  assert.deepEqual(blocks(c), []);
});

test('a date that is on no ticket is blocked', () => {
  const c = checkDraft(draft({ escalate_to: 'engineering', customer_reply: 'We will call you on Oct 19.' }), item('T-101'));
  assert.ok(blocks(c).some(x => /Oct 19/.test(x.text)));
});

test('the Wei template passes its own checks and asks the right question', () => {
  const p = r.patterns.find(p => p.level === 'escalate');
  const m = escalationMessage(p, r.items, r.patterns);
  assert.deepEqual(blocks(checkEscalation(m, p, r.items)), []);
  assert.match(m, /will your current release fix it/);
  assert.doesNotMatch(m, /hold (the |this )?release|be held|cleared for the release/);
  assert.ok(m.split(/\s+/).length <= 120, `${m.split(/\s+/).length} words`);
});

test('real AI output: carrier claim without the delivery date gets a warning', () => {
  const live = 'Customer: Tom Lindqvist (US). Shipment arrived damaged: the box was crushed and the lid of the unit is cracked. Photos of the damage are available.';
  const c = checkDraft(draft({ action: 'File the carrier claim.', carrier_claim: live }), item('T-104'));
  assert.ok(c.some(x => x.level === 'warn' && /delivery date/.test(x.text)));
  const ok = checkDraft(draft({ action: 'File the carrier claim.', carrier_claim: live + ' Delivered Sep 22, 2026.' }), item('T-104'));
  assert.ok(!ok.some(x => /delivery date/.test(x.text)));
});
