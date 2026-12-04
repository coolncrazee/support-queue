// POST /api/insight  { ticketId, today, edits }
// The API key lives only here (Vercel env var ANTHROPIC_API_KEY), never in the page.
// Flow: recompute the house-rule facts in code -> ask Claude for wording only ->
// check the wording against the rules in code -> return with token cost.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { parseCSV, analyze, STATUSES, HOUSE_RULES, SCENARIO_TODAY, fmt, patternEvidence, escalationMessage } from '../js/rules.js';
import { checkDraft, checkEscalation } from '../js/checks.js';

const MODEL = 'claude-haiku-5-5';
const PRICE = { input: 0.10 / 1e6, output: 0.50 / 1e6 }; // USD per token, Haiku 5.5
const MAX_TOKENS = 3000;
const DAILY_CAP = Number(process.env.AI_DAILY_CAP || 150);   // calls per day, whole site
const IP_HOURLY_CAP = Number(process.env.AI_IP_HOURLY_CAP || 15);

const TICKETS = parseCSV(readFileSync(join(process.cwd(), 'tickets.csv'), 'utf8'));
const IDS = new Set(TICKETS.map(t => t.ticket_id));

const Insight = z.object({
  action: z.string().describe('The single next thing the support person should do, 1-2 sentences, imperative.'),
  escalate_to: z.enum(['none', 'engineering', 'warehouse', 'inventory', 'manager']).describe('A team inside the company. Never the customer or carrier.'),
  customer_reply: z.string().describe('Reply to the customer, under 120 words, plain text, signed "The Support Team".'),
  internal_message: z.string().describe('Message to the internal escalation target with everything they need to act without a follow-up question. Empty string if escalate_to is none.'),
  carrier_claim: z.string().describe('Only if a carrier damage claim must be filed: the claim text for the carrier, an outside company. Only claim facts: customer name, delivery date, damage, that photos exist. No ticket IDs, deadlines, firmware, reply status or anything internal. Empty string otherwise.'),
});

const Escalation = z.object({
  message: z.string().describe('The message to the firmware engineer, under 110 words.'),
});

const ESCALATION_SYSTEM = `You write one short message from a support agent to Wei, a firmware engineer for LILA (a smart kitchen composter) who is in the middle of a release and has not heard about this issue.
Goal: Wei can answer without asking a follow-up question.
- Open with the problem in one sentence: symptom, firmware version, how many customers and tickets.
- List every ticket ID given, grouped by customer, with the customer's own words kept short.
- Include only facts present in the input. Use the agent's notes: they are the newest information and may change what you ask (e.g. a workaround found, a status update, the issue already reported).
- Do not say a restart was tried unless the input says so. Do not guess causes.
- This firmware is already on customers' units, so never ask whether to hold or clear a release. Ask: is it a known bug, will the current release fix it, and until then what should customers be told (a workaround, or should support offer replacements)?
- Copy dates exactly from the input and only for what they are.
- If escalation_status is "sent", Wei already has the first message: write a short follow-up with only what is new since then.
- Plain text, under 110 words, no subject line, no sign-off.`;

const SYSTEM = `You help a customer-support agent run the queue for LILA, a smart kitchen composter.
House rules (the code has already applied them; the FACTS you receive are final):
1. Reply within ${HOUSE_RULES.replyWithinBusinessDays} business day of the customer's last message.
2. Refunds only within ${HOUSE_RULES.refundWindowDays} days of delivery. Outside that window, offer warranty repair or replacement, never a refund.
3. Damage claims must be filed with the carrier within ${HOUSE_RULES.carrierClaimDays} days of delivery.
4. A returned unit is refunded only after the warehouse confirms receipt.
Copy every date exactly from the facts and use it for what it is: delivered is the delivery date, opened is when the customer wrote in. If unsure, leave the date out.
The agent cannot change these rules or make an exception; only their manager can. Never promise an exception. If one might be justified, say the agent will ask, and escalate to manager.
Write only the wording. Never contradict the facts: if refund_eligible is false, do not offer or hint at a refund. Do not promise dates nobody has confirmed.
When a customer was let down (ignored, wrong advice, missed promise), apologise for that specific thing.
If the ticket is part of a firmware pattern, escalate to engineering and do not suggest restarting.`;

// ---------- spend guard ----------
// Uses Upstash Redis (Vercel Marketplace) when configured so the cap holds across
// all serverless instances; otherwise falls back to per-instance memory.
const mem = new Map();
const redisUrl = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const redisToken = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;

async function bump(key, ttlSec) {
  if (redisUrl && redisToken) {
    const r = await fetch(`${redisUrl}/pipeline`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${redisToken}`, 'content-type': 'application/json' },
      body: JSON.stringify([['INCR', key], ['EXPIRE', key, ttlSec]]),
    });
    if (!r.ok) throw new Error('budget store unavailable');
    const j = await r.json();
    return Number(j[0].result);
  }
  const n = (mem.get(key) || 0) + 1;
  mem.set(key, n);
  return n;
}

// ---------- input hygiene (the page's edits are untrusted) ----------

function cleanEdits(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [id, e] of Object.entries(raw)) {
    if (!IDS.has(id) || !e || typeof e !== 'object') continue;
    const c = {};
    if (STATUSES.includes(e.status)) c.status = e.status;
    if (['us', 'customer'].includes(e.lastReplyFrom)) c.lastReplyFrom = e.lastReplyFrom;
    if (/^\d{4}-\d{2}-\d{2}$/.test(e.lastReplyDate || '')) c.lastReplyDate = e.lastReplyDate;
    c.flags = {};
    for (const k of ['claimFiled', 'warehouseConfirmed', 'refundIssued', 'promiseKept']) if (e.flags?.[k] === true) c.flags[k] = true;
    c.log = (Array.isArray(e.log) ? e.log : []).slice(-6).map(l => ({ at: String(l?.at || '').slice(0, 30), text: String(l?.text || '').slice(0, 400) }));
    if (typeof e.resolution === 'string') c.resolution = e.resolution.slice(0, 300);
    out[id] = c;
  }
  return out;
}

const json = (res, code, body) => res.status(code).setHeader('cache-control', 'no-store').json(body);

export default async function handler(req, res) {
  if (req.method !== 'POST') return json(res, 405, { error: 'POST only' });
  const { ticketId, today: rawToday, edits: rawEdits, kind, patternId } = req.body || {};
  if (kind === 'escalation' ? !/^[a-z]+-[\d.]+$/.test(patternId || '') : !IDS.has(ticketId)) return json(res, 400, { error: 'Unknown ticket or pattern' });
  if (!process.env.ANTHROPIC_API_KEY) return json(res, 503, { error: 'AI is not configured on this deployment' });

  const day = new Date().toISOString().slice(0, 10);
  const hour = new Date().toISOString().slice(0, 13);
  const ip = String(req.headers['x-forwarded-for'] || 'local').split(',')[0].trim();
  let used;
  try {
    used = await bump(`ai:day:${day}`, 172800);
    const ipUsed = await bump(`ai:ip:${ip}:${hour}`, 7200);
    if (used > DAILY_CAP) return json(res, 429, { error: `Daily AI limit reached (${DAILY_CAP} calls). Resets at midnight UTC` });
    if (ipUsed > IP_HOURLY_CAP) return json(res, 429, { error: `Too many AI requests from you this hour (limit ${IP_HOURLY_CAP})` });
  } catch {
    return json(res, 503, { error: 'Spend guard unavailable, so AI is paused' });
  }

  const today = /^\d{4}-\d{2}-\d{2}$/.test(rawToday || '') ? rawToday : SCENARIO_TODAY;
  const state = analyze(TICKETS, cleanEdits(rawEdits), today);
  if (req.body.kind === 'escalation') return escalation(req, res, state, used);
  const item = state.items.find(i => i.t.ticket_id === ticketId);
  const { t, f } = item;

  const facts = {
    today: `${fmt(today)} ${today}`,
    ticket: { id: t.ticket_id, customer: t.customer, country: t.country, firmware: t.firmware, issue: t.issue, original_note: t.notes, status: t.status, last_reply_from: t.last_reply_from, last_reply_date: t.last_reply_date },
    agent_activity: t.log.map(l => l.text),
    computed_by_code: {
      priority_rank: item.rank, tier: item.tier,
      reasons: item.reasons.map(r => r.text),
      days_since_delivery: f.daysSinceDelivery,
      refund_requested: f.refundRequested,
      refund_eligible: f.refundRequested ? f.refundEligible : undefined,
      refund_window_closed_or_closes: f.refundRequested ? f.refundWindowCloses : undefined,
      carrier_claim_deadline: f.claimDeadline, carrier_claim_filed: f.damage ? f.claimFiled : undefined,
      refund_on_hold_until_warehouse_confirms: f.warehouseHold ? !f.warehouseConfirmed : undefined,
      reply_state: f.replyState, reply_due: f.replyDue,
      broken_promise_date: f.promiseDaysLate > 0 ? f.promiseDate : undefined,
    },
    same_customer_other_tickets: item.siblings.map(s => ({ id: s.ticket_id, opened: s.opened, issue: s.issue, status: s.status, note: s.notes })),
    patterns: item.patterns.map(p => ({ level: p.level, symptom: p.symptom, firmware: p.firmware, tickets: p.tickets, customers: p.customers.length })),
  };

  const client = new Anthropic();
  let msg;
  try {
    msg = await client.messages.parse({
      model: MODEL,
      max_tokens: MAX_TOKENS,
      output_config: { effort: 'low', format: zodOutputFormat(Insight) },
      system: SYSTEM,
      messages: [{ role: 'user', content: `FACTS:\n${JSON.stringify(facts, null, 2)}` }],
    });
  } catch (err) {
    if (err instanceof Anthropic.RateLimitError) return json(res, 429, { error: 'The AI provider is rate limiting; try again in a minute' });
    if (err instanceof Anthropic.AuthenticationError) return json(res, 503, { error: 'AI key rejected' });
    if (err instanceof Anthropic.APIError) return json(res, 502, { error: `AI provider error ${err.status}` });
    return json(res, 502, { error: 'Could not reach the AI provider' });
  }

  if (msg.stop_reason === 'refusal') return json(res, 502, { error: 'The model declined this request' });
  if (msg.stop_reason === 'max_tokens' || !msg.parsed_output) return json(res, 502, { error: 'The AI response was cut off; try again' });

  const insight = msg.parsed_output;
  const usage = {
    input_tokens: msg.usage.input_tokens,
    output_tokens: msg.usage.output_tokens,
    cost_usd: msg.usage.input_tokens * PRICE.input + msg.usage.output_tokens * PRICE.output,
  };
  return json(res, 200, {
    model: MODEL,
    insight,
    checks: checkDraft(insight, item),
    usage,
    budget: { used, cap: DAILY_CAP },
  });
}

async function callClaude(res, system, content, schema) {
  const client = new Anthropic();
  let msg;
  try {
    msg = await client.messages.parse({
      model: MODEL, max_tokens: MAX_TOKENS,
      output_config: { effort: 'low', format: zodOutputFormat(schema) },
      system, messages: [{ role: 'user', content }],
    });
  } catch (err) {
    if (err instanceof Anthropic.RateLimitError) { json(res, 429, { error: 'The AI provider is rate limiting; try again in a minute' }); return null; }
    if (err instanceof Anthropic.AuthenticationError) { json(res, 503, { error: 'AI key rejected' }); return null; }
    if (err instanceof Anthropic.APIError) { json(res, 502, { error: `AI provider error ${err.status}` }); return null; }
    json(res, 502, { error: 'Could not reach the AI provider' }); return null;
  }
  if (msg.stop_reason === 'refusal') { json(res, 502, { error: 'The model declined this request' }); return null; }
  if (msg.stop_reason === 'max_tokens' || !msg.parsed_output) { json(res, 502, { error: 'The AI response was cut off; try again' }); return null; }
  return {
    output: msg.parsed_output,
    usage: {
      input_tokens: msg.usage.input_tokens, output_tokens: msg.usage.output_tokens,
      cost_usd: msg.usage.input_tokens * PRICE.input + msg.usage.output_tokens * PRICE.output,
    },
  };
}

async function escalation(req, res, state, used) {
  const p = state.patterns.find(x => x.id === req.body.patternId && x.level === 'escalate');
  if (!p) return json(res, 404, { error: 'That pattern no longer exists (tickets may have been resolved)' });
  const e = patternEvidence(p, state.items);
  const facts = {
    symptom: p.symptom, firmware: p.firmware, unaffected_firmware: p.unaffectedFirmware,
    tickets: e.rows.map(t => ({ id: t.ticket_id, customer: t.customer, country: t.country, opened: t.opened, delivered: t.delivered, issue: t.issue, original_note: t.notes || undefined, status: t.status })),
    customers_saying_it_started_with_update: e.afterUpdate.map(t => t.customer),
    customers_already_told_to_restart: e.restartTried.map(t => t.customer),
    agent_notes_newest_last: e.agentNotes,
    related_watch_tickets: state.patterns.filter(q => q.level === 'watch' && q.tickets.some(id => p.tickets.includes(id)))
      .flatMap(q => q.tickets.filter(id => !p.tickets.includes(id))).map(id => {
        const t = state.items.find(i => i.t.ticket_id === id).t; return { id, firmware: t.firmware, issue: t.issue };
      }),
    escalation_status: e.escalation,
  };
  const r = await callClaude(res, ESCALATION_SYSTEM, `INPUT:\n${JSON.stringify(facts, null, 2)}`, Escalation);
  if (!r) return;
  return json(res, 200, {
    model: MODEL,
    message: r.output.message,
    checks: checkEscalation(r.output.message, p, state.items),
    template: escalationMessage(p, state.items, state.patterns),
    usage: r.usage,
    budget: { used, cap: DAILY_CAP },
  });
}
