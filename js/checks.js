// Checks an AI draft against the house rules. The model is told the rules, but
// it is never trusted to follow them: anything that breaks a rule is blocked here.
import { fmt, patternEvidence } from './rules.js';

const NEGATION = /\b(not|no|can't|cannot|can not|unable|outside|past|isn't|won't|beyond|expired|closed|instead of|rather than|unfortunately)\b/i;
const CONDITIONAL = /\b(once|after|as soon as|when|until)\b/i;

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
  const words = message.trim().split(/\s+/).length;
  if (words > 120) out.push({ level: 'warn', rule: null, text: `${words} words; keep it under 120 for someone mid-release.` });
  return out;
}
