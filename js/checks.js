// Checks an AI draft against the house rules. The model is told the rules, but
// it is never trusted to follow them: anything that breaks a rule is blocked here.
import { fmt, patternEvidence, factsFor } from './rules.js';

const NEGATION = /\b(not|no|can't|cannot|can not|unable|outside|past|isn't|won't|beyond|expired|closed|instead of|rather than|unfortunately)\b/i;
const CONDITIONAL = /\b(once|after|as soon as|when|until)\b/i;

// ---------- Dates ----------
// A date in a draft must be one of the ticket's real dates, and a labelled date
// ("Delivered Sep 24") must be the right one. Caught in testing: the AI wrote
// Tom's delivery date as Sep 24, the day he wrote in, which is a real ticket
// date in the wrong place.

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MON = '(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\\.?';
const DATE_RES = [
  [new RegExp(`\\b(20\\d\\d)-(\\d\\d)-(\\d\\d)\\b`, 'g'), m => ({ y: m[1], md: `${m[2]}-${m[3]}` })],
  [new RegExp(`\\b${MON}\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(20\\d\\d))?\\b`, 'gi'), m => ({ y: m[3], md: md(m[1], m[2]) })],
  [new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+${MON}(?:,?\\s+(20\\d\\d))?\\b`, 'gi'), m => ({ y: m[3], md: md(m[2], m[1]) })],
];
function md(mon, day) { return `${String(MONTHS.indexOf(mon.slice(0, 3).toLowerCase()) + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`; }

// Label words -> which facts a date after them may be. The nearest label wins.
const LABELS = [
  [/deliver/gi, ['delivered']],
  [/\barriv|reached|warehouse/gi, ['delivered', 'parcelArrived']],
  [/deadline|claim/gi, ['claimDeadline', 'refundWindowCloses']],
  [/window|refund/gi, ['refundWindowCloses', 'opened']],
  [/\bdue\b|overdue/gi, ['replyDue', 'claimDeadline']],
  [/promis/gi, ['promiseDate']],
  [/wrote|message|contact|e-?mail|opened|reached out|reply|heard|since|ticket/gi, ['opened', 'last_reply_date']],
];

function datesIn(text) {
  const out = [];
  for (const [re, parse] of DATE_RES) {
    for (const m of text.matchAll(re)) out.push({ raw: m[0], index: m.index, ...parse(m) });
  }
  // A day-month and month-day pattern can both match "Sep 24 2026"; keep distinct spans.
  return out.filter((d, i) => !out.some((o, j) => j < i && Math.abs(o.index - d.index) < 3));
}

// ctx: { fact name -> [iso dates] } across the tickets the draft talks about.
export function dateContext(rows, item) {
  const ctx = {};
  const put = (k, v) => { if (v) (ctx[k] ||= new Set()).add(v); };
  for (const t of rows) {
    put('opened', t.opened); put('delivered', t.delivered); put('last_reply_date', t.last_reply_date);
    const f = factsFor(t, item?.f?.today || '2026-10-05');
    put('claimDeadline', f.claimDeadline); put('refundWindowCloses', f.refundRequested ? f.refundWindowCloses : null);
    put('replyDue', f.replyDue); put('promiseDate', f.promiseDate); put('parcelArrived', f.parcelArrived);
    put('today', f.today);
  }
  return ctx;
}

export function checkDates(text, ctx, where) {
  const out = [];
  const all = new Set(Object.values(ctx).flatMap(s => [...s]));
  const matches = (d, isoSet) => [...isoSet].some(iso => iso.slice(5) === d.md && (!d.y || iso.startsWith(d.y)));
  for (const d of datesIn(text || '')) {
    const before = text.slice(Math.max(0, text.lastIndexOf('.', d.index - 1) + 1, d.index - 60), d.index);
    let label = null, at = -1;
    for (const [re, facts] of LABELS) for (const m of before.matchAll(re)) if (m.index >= at) { at = m.index; label = { word: m[0], facts }; }
    const allowed = label ? new Set(label.facts.flatMap(k => [...(ctx[k] || [])])) : all;
    if (!matches(d, allowed.size ? allowed : all)) {
      const truth = label ? [...allowed].map(fmt).join(' or ') : null;
      out.push({ level: 'block', rule: null, text: label
        ? `${where} says "${before.trim().split(/\s+/).slice(-3).join(' ')} ${d.raw}", but the ticket says ${truth || 'nothing for that'}.`
        : `${where} mentions ${d.raw}, which isn't a date on this ticket.` });
    }
  }
  return out;
}

const sentences = s => (s || '').split(/(?<=[.!?])\s+|\n+/).filter(Boolean);

export function checkDraft(insight, item) {
  const { f, patterns = [] } = item;
  const reply = insight.customer_reply || '';
  const work = `${insight.action} ${insight.internal_message}`;
  const out = [];
  const block = (rule, text) => out.push({ level: 'block', rule, text });
  const warn = (rule, text) => out.push({ level: 'warn', rule, text });

  if (f.refundRequested && !f.refundEligible) {
    const bad = sentences(reply).find(s => /\brefund/i.test(s) && !NEGATION.test(s));
    if (bad) block(2, `Draft appears to offer a refund ("${bad.trim()}"), but the 30-day window closed ${fmt(f.refundWindowCloses)}.`);
  }

  if (f.warehouseHold && !f.warehouseConfirmed) {
    const bad = sentences(reply).find(s =>
      /\brefund/i.test(s) && /\b(issued|processed|sent|on its way|approved|today|now)\b/i.test(s) &&
      !NEGATION.test(s) && !CONDITIONAL.test(s));
    if (bad) block(4, `Draft says the refund is going out ("${bad.trim()}"), but the warehouse hasn't confirmed receipt.`);
  }

  // "You cannot change these rules or make an exception on your own. Your manager can."
  const exception = sentences(reply).find(s =>
    /\b(exception|make an exception|one-time|goodwill refund)\b/i.test(s) && !/\b(ask|asking|check|checking|manager|request|see if)\b/i.test(s));
  if (exception) block('exceptions', `Draft grants an exception ("${exception.trim()}"). Only your manager can.`);

  if (f.damage && !f.claimFiled && !/claim/i.test(work)) {
    warn(3, `Next action doesn't mention the carrier claim, due ${fmt(f.claimDeadline)}.`);
  }

  const fwPattern = patterns.find(p => p.level === 'escalate');
  if (fwPattern && insight.escalate_to !== 'engineering') {
    warn(null, `This ticket is part of the firmware ${fwPattern.firmware} pattern; expected an engineering escalation.`);
  }
  if (fwPattern && /\brestart/i.test(reply) && !NEGATION.test(sentences(reply).find(s => /\brestart/i.test(s)))) {
    warn(null, 'Draft tells the customer to restart; that already failed for this pattern.');
  }

  const datePromise = reply.match(/\b(by|before|on) (Mon|Tue|Wed|Thu|Fri|Sat|Sun|Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec|tomorrow|end of)\w*\.?( \d{1,2})?/i);
  if (datePromise) warn(null, `Draft commits to a date ("${datePromise[0]}"). Only send it if someone owns that date; a missed promise is how T-110 happened.`);

  const ctx = dateContext([item.t, ...(item.siblings || [])], item);
  out.push(...checkDates(reply, ctx, 'Customer reply'), ...checkDates(insight.internal_message, ctx, 'Internal message'),
    ...checkDates(insight.carrier_claim, ctx, 'Carrier claim'), ...checkDates(insight.action, ctx, 'Next action'));

  if (insight.carrier_claim && f.damage) {
    const hasDelivery =
      datesIn(insight.carrier_claim).some(d => item.t.delivered.slice(5) === d.md);
    if (!hasDelivery) warn(3, `Carrier claim doesn't state the delivery date (${fmt(item.t.delivered)}); the carrier will need it.`);
  }

  // The carrier is an outside company: claim facts only.
  const leak = (insight.carrier_claim || '').match(/overdue|firmware|pattern|priority|refund|house rule|escalat|T-\d{3}|reply (was )?due/i);
  if (leak) block(null, `Carrier claim includes internal detail ("${leak[0]}"). Send the carrier only claim facts: customer, delivery date, damage, photos.`);

  const words = reply.trim().split(/\s+/).filter(Boolean).length;
  if (words > 150) warn(null, `Customer reply is ${words} words; keep it under 150.`);

  return out;
}

// Checks an AI-written engineering escalation against the live tickets.
export function checkEscalation(message, p, items) {
  const e = patternEvidence(p, items);
  const out = [];
  const missing = p.tickets.filter(id => !message.includes(id));
  if (missing.length) out.push({ level: 'block', rule: null, text: `Leaves out ${missing.join(', ')}; the engineer needs every affected ticket.` });
  if (!message.includes(p.firmware)) out.push({ level: 'block', rule: null, text: `Doesn't name firmware ${p.firmware}.` });
  if (!message.includes('?')) out.push({ level: 'warn', rule: null, text: 'No direct question, so the engineer may not know what answer you need.' });
  if (/\brestart/i.test(message) && !e.restartTried.length) out.push({ level: 'block', rule: null, text: 'Mentions restarting, but no ticket or note says a restart was tried.' });
  if (/\bafter the update|since the update|started with the update/i.test(message) && !e.afterUpdate.length) out.push({ level: 'warn', rule: null, text: 'Says it started after the update; no ticket says so.' });
  out.push(...checkDates(message, dateContext(e.rows), 'Message'));
  const words = message.trim().split(/\s+/).length;
  if (words > 120) out.push({ level: 'warn', rule: null, text: `${words} words; keep it under 120 for someone mid-release.` });
  return out;
}
