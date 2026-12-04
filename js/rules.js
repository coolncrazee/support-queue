// Priority engine. Plain code, no AI: every ranking decision and every reason
// shown in the queue comes from this file. Used by the page (js/app.js) and by
// the AI function (api/insight.js), so both see the same facts.

// The scenario is "Monday morning", Oct 5 2026. Using the real clock would make
// every ticket look months overdue. Override with ?today=YYYY-MM-DD.
export const SCENARIO_TODAY = '2026-10-05';

// House rules, as numbers. Change them here and the whole queue re-ranks.
export const HOUSE_RULES = {
  replyWithinBusinessDays: 1, // Rule 1: reply within 1 business day of the customer's last message
  refundWindowDays: 30,       // Rule 2: refunds only within 30 days of delivery
  carrierClaimDays: 14,       // Rule 3: damage claims must be filed with the carrier within 14 days of delivery
  refundNeedsWarehouse: true, // Rule 4: refund a return only after the warehouse confirms receipt
};

// Verbatim from the brief. "You cannot change these rules or make an exception
// on your own. Your manager can."
export const RULE_LABELS = {
  1: 'Every customer gets a reply within 1 business day.',
  2: 'Refunds are available for 30 days after delivery. After that, the warranty covers repair or replacement, not a refund.',
  3: 'A carrier damage claim must be filed within 14 days of delivery.',
  4: 'A refund is paid only after the warehouse confirms the returned unit has arrived.',
};

export const STATUSES = [
  'open',
  'waiting on us',
  'waiting on customer',
  'waiting on warehouse',
  'waiting on engineering',
  'resolved',
];

// ---------- CSV ----------

export function parseCSV(text) {
  const rows = [];
  let row = [], field = '', inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') inQuotes = false;
      else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some(f => f !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some(f => f !== '')) rows.push(row);
  const [header, ...body] = rows;
  return body.map(r => Object.fromEntries(header.map((h, i) => [h.trim(), (r[i] ?? '').trim()])));
}

// ---------- Dates (UTC, day precision, so time zones can't shift a day) ----------

const DAY = 86400000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export const toDate = s => { const [y, m, d] = s.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); };
export const iso = d => d.toISOString().slice(0, 10);
export const addDays = (s, n) => iso(new Date(toDate(s).getTime() + n * DAY));
export const daysBetween = (a, b) => Math.round((toDate(b) - toDate(a)) / DAY); // b - a
export const isWeekend = s => [0, 6].includes(toDate(s).getUTCDay());
export const fmt = s => { const d = toDate(s); return `${WEEKDAYS[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`; };

export function addBusinessDays(s, n) {
  let d = s;
  while (n > 0) { d = addDays(d, 1); if (!isWeekend(d)) n--; }
  return d;
}

// Weekdays strictly after a, up to and including b.
export function businessDaysAfter(a, b) {
  let n = 0;
  for (let d = addDays(a, 1); d <= b; d = addDays(d, 1)) if (!isWeekend(d)) n++;
  return n;
}

// "Sep 26" -> "2026-09-26", using the ticket's year.
function monthDay(text, year) {
  const m = text.match(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.? (\d{1,2})\b/i);
  if (!m) return null;
  const mi = MONTHS.findIndex(x => x.toLowerCase() === m[1].slice(0, 3).toLowerCase());
  return `${year}-${String(mi + 1).padStart(2, '0')}-${String(m[2]).padStart(2, '0')}`;
}

// ---------- Reading the tickets ----------

const SYMPTOMS = {
  stop: { label: 'stops mid-cycle', re: /\b(stops?|pauses?|halfway|mid-cycle)\b/i, not: /runs? normally/i },
  amber: { label: 'blinking amber light', re: /amber/i },
  wifi: { label: 'Wi-Fi setup failure', re: /wi-?fi/i },
};

export function symptomsOf(t) {
  return Object.entries(SYMPTOMS)
    .filter(([, s]) => s.re.test(t.issue) && !(s.not && s.not.test(t.issue)))
    .map(([k]) => k);
}

// Merge the saved edits (status, notes, flags, logged replies) over the CSV row.
export function applyEdits(base, edits = {}) {
  return base.map(t => {
    const e = edits[t.ticket_id] || {};
    return {
      ...t,
      status: e.status || t.status,
      last_reply_from: e.lastReplyFrom || t.last_reply_from,
      last_reply_date: e.lastReplyDate || t.last_reply_date,
      flags: { ...(e.flags || {}) },
      log: e.log || [],
      resolution: e.resolution || '',
    };
  });
}

// Facts the rules need, computed once per ticket.
export function factsFor(t, today) {
  const year = t.opened.slice(0, 4);
  const text = `${t.issue} ${t.notes}`;
  const f = {
    today,
    daysSinceDelivery: daysBetween(t.delivered, today),
    symptoms: symptomsOf(t),
  };

  // Rule 2: refund window
  f.refundRequested = /refund/i.test(t.issue);
  f.refundWindowCloses = addDays(t.delivered, HOUSE_RULES.refundWindowDays);
  if (f.refundRequested) {
    // Eligibility is judged on the date the customer asked (ticket opened).
    f.refundEligible = t.opened <= f.refundWindowCloses;
    f.refundWindowDaysLeft = daysBetween(today, f.refundWindowCloses);
  }

  // Rule 3: carrier damage claim
  f.damage = /crushed|cracked|damaged|dented|broken on arrival/i.test(t.issue);
  if (f.damage) {
    f.claimDeadline = addDays(t.delivered, HOUSE_RULES.carrierClaimDays);
    f.claimDaysLeft = daysBetween(today, f.claimDeadline);
    f.claimFiled = !!t.flags.claimFiled;
  }

  // Rule 4: refund waiting on the warehouse
  f.warehouseHold = /warehouse/i.test(text) && f.refundRequested && !t.flags.refundIssued;
  if (f.warehouseHold) {
    f.warehouseConfirmed = !!t.flags.warehouseConfirmed;
    const arrived = /reached the warehouse/i.test(t.issue) ? monthDay(t.issue.split(/reached the warehouse/i)[1], year) : null;
    f.parcelArrived = arrived;
    f.daysSinceArrival = arrived ? daysBetween(arrived, today) : null;
  }

  // Promises we made
  const promise = t.issue.match(/promised[^.]*?\bby ([A-Z][a-z]{2,8}\.? \d{1,2})/i);
  if (promise && !t.flags.promiseKept) {
    f.promiseDate = monthDay(promise[1], year);
    f.promiseDaysLate = daysBetween(f.promiseDate, today);
  }

  // Rule 1: reply clock (only runs while the customer is waiting on us)
  if (t.status !== 'resolved' && t.last_reply_from === 'customer') {
    f.replyDue = addBusinessDays(t.last_reply_date, HOUSE_RULES.replyWithinBusinessDays);
    if (today > f.replyDue) {
      f.replyState = 'overdue';
      f.replyBusinessDaysLate = businessDaysAfter(f.replyDue, today);
    } else if (today === f.replyDue) f.replyState = 'due today';
    else f.replyState = 'ok';
  }

  f.repeatContact = /third time|following up|nobody has answered|again/i.test(t.issue);
  f.setupBlocked = /cannot connect|can't connect|during setup/i.test(t.issue);
  f.timeBound = /this week|today|tomorrow/i.test(t.issue);
  f.salesLead = /order a second|second unit|buy another/i.test(t.issue);
  return f;
}

// ---------- Patterns across tickets ----------

// Same symptom on the same firmware from 3+ customers = likely a bug, not user error.
// Same symptom across firmware versions from 2+ customers = worth watching.
export function findPatterns(tickets) {
  const live = tickets.filter(t => t.status !== 'resolved');
  const patterns = [];
  // A follow-up ("Nobody has answered") rarely restates the symptom, so a
  // ticket inherits the symptoms of the same customer's other tickets.
  const bySymptomCustomer = t => live.filter(o => o.customer === t.customer).flatMap(symptomsOf);
  for (const [key, s] of Object.entries(SYMPTOMS)) {
    const hit = live.filter(t => bySymptomCustomer(t).includes(key));
    const byFw = {};
    hit.forEach(t => (byFw[t.firmware] ||= []).push(t));
    let escalated = false;
    for (const [fw, ts] of Object.entries(byFw)) {
      const customers = new Set(ts.map(t => t.customer));
      if (customers.size >= 3) {
        escalated = true;
        patterns.push({
          id: `${key}-${fw}`, level: 'escalate', symptom: s.label, firmware: fw,
          tickets: ts.map(t => t.ticket_id), customers: [...customers],
          firstReport: ts.map(t => t.opened).sort()[0],
          otherFirmware: [...new Set(tickets.filter(t => symptomsOf(t).includes(key) && t.firmware !== fw).map(t => t.firmware))],
          unaffectedFirmware: [...new Set(tickets.map(t => t.firmware))].filter(v => !hit.some(t => t.firmware === v)),
        });
      }
    }
    const customers = new Set(hit.map(t => t.customer));
    if (!escalated && customers.size >= 2) {
      patterns.push({
        id: `${key}-watch`, level: 'watch', symptom: s.label,
        firmware: [...new Set(hit.map(t => t.firmware))].join(', '),
        tickets: hit.map(t => t.ticket_id), customers: [...customers],
      });
    }
  }
  return patterns;
}

// ---------- Ranking ----------

const TIERS = [
  { min: 75, name: 'Urgent' },
  { min: 30, name: 'Today' },
  { min: 0, name: 'Normal' },
];

export function analyze(baseTickets, edits, today = SCENARIO_TODAY) {
  const tickets = applyEdits(baseTickets, edits);
  const patterns = findPatterns(tickets);

  const items = tickets.map(t => {
    const f = factsFor(t, today);
    const reasons = [];
    const add = (points, text, rule) => reasons.push({ points, text, rule });
    const siblings = tickets.filter(o => o.customer === t.customer && o.ticket_id !== t.ticket_id && o.status !== 'resolved');

    if (t.status === 'resolved') {
      return { t, f, score: -1, tier: 'Resolved', reasons: [{ points: 0, text: `Resolved: ${t.resolution || 'no note'}` }], siblings, patterns: [] };
    }

    if (f.damage && !f.claimFiled) {
      if (f.claimDaysLeft < 0) add(120, `Carrier claim deadline passed ${-f.claimDaysLeft}d ago (${fmt(f.claimDeadline)}) and no claim filed`, 3);
      else add(Math.max(50, 110 - 10 * f.claimDaysLeft),
        `Carrier claim deadline ${f.claimDaysLeft === 0 ? 'is TODAY' : f.claimDaysLeft === 1 ? 'is TOMORROW' : `in ${f.claimDaysLeft} days`} (${fmt(f.claimDeadline)}); not filed yet`, 3);
    }

    if (f.promiseDate && f.promiseDaysLate > 0) {
      add(60 + 2 * f.promiseDaysLate, `Broken promise: we committed to ${fmt(f.promiseDate)}, now ${f.promiseDaysLate} days late`);
    }

    if (f.refundRequested && !f.warehouseHold) {
      if (f.refundEligible && f.refundWindowDaysLeft >= 0 && f.refundWindowDaysLeft <= 7) {
        add(75 - 3 * f.refundWindowDaysLeft, `Refund eligible; 30-day window closes ${fmt(f.refundWindowCloses)} (${f.refundWindowDaysLeft} days). Send the return label now`, 2);
      } else if (f.refundEligible) {
        add(20, `Refund eligible (window closes ${fmt(f.refundWindowCloses)})`, 2);
      } else {
        add(15, `Asked for a refund, but the window closed ${fmt(f.refundWindowCloses)} (delivered ${f.daysSinceDelivery} days ago). Offer warranty repair or replacement, not a refund`, 2);
      }
    }

    if (f.warehouseHold) {
      if (f.warehouseConfirmed) add(45, 'Warehouse confirmed receipt: issue the refund now', 4);
      else add(32 + 2 * (f.daysSinceArrival || 0),
        `Refund blocked on warehouse: parcel arrived ${f.parcelArrived ? fmt(f.parcelArrived) : '?'}${f.daysSinceArrival != null ? ` (${f.daysSinceArrival} days ago)` : ''}, receipt not confirmed. Chase the warehouse; don't refund yet`, 4);
    }

    if (f.replyState === 'overdue') {
      add(30 + 3 * f.replyBusinessDaysLate, `Reply overdue by ${f.replyBusinessDaysLate} business day${f.replyBusinessDaysLate > 1 ? 's' : ''} (was due ${fmt(f.replyDue)})`, 1);
    } else if (f.replyState === 'due today') {
      add(12, 'Reply due today', 1);
    }

    if (f.repeatContact || siblings.length) {
      add(35, siblings.length
        ? `Repeat contact: same customer also has ${siblings.map(s => s.ticket_id).join(', ')} open`
        : 'Repeat contact: customer says they have written before');
    }

    const myPatterns = patterns.filter(p => p.tickets.includes(t.ticket_id));
    for (const p of myPatterns) {
      if (p.level === 'escalate') add(15, `Part of a pattern: ${p.tickets.length} tickets from ${p.customers.length} customers on firmware ${p.firmware} report "${p.symptom}". Escalate to engineering`);
      else add(5, `Possibly related: ${p.symptom} also reported on ${p.tickets.filter(x => x !== t.ticket_id).join(', ')}`);
    }

    if (f.setupBlocked) add(8, 'Customer cannot finish setup, so the product is unusable');
    if (f.timeBound) add(5, 'Customer asked for something this week');
    if (f.salesLead) add(0, 'Sales opportunity: wants a second unit');
    if (/closed with/i.test(t.notes)) {
      add(0, `History: ${t.notes} Those closures missed the real problem; apologize for them by name`);
      if (f.refundRequested && !f.refundEligible) add(0, `Check: if either earlier ticket asked for a refund before ${fmt(f.refundWindowCloses)}, the window was met. That is a manager decision, not ours`, 2);
    }

    reasons.sort((a, b) => b.points - a.points);
    const score = reasons.reduce((s, r) => s + r.points, 0);
    return { t, f, score, reasons, siblings, patterns: myPatterns };
  });

  // Keep a customer's tickets together, ranked by their most urgent one.
  const groupScore = {};
  items.forEach(i => { if (i.score >= 0) groupScore[i.t.customer] = Math.max(groupScore[i.t.customer] ?? -1, i.score); });
  items.forEach(i => {
    i.groupScore = i.score < 0 ? -1 : groupScore[i.t.customer];
    if (i.score >= 0) {
      i.tier = TIERS.find(x => i.groupScore >= x.min).name;
      if (i.tier === 'Normal' && i.f.replyState === 'due today') i.tier = 'Due today';
    }
    i.headline = i.reasons[0]?.text || 'No rule triggered';
  });

  items.sort((a, b) =>
    b.groupScore - a.groupScore ||
    a.t.customer.localeCompare(b.t.customer) ||
    b.score - a.score ||
    a.t.last_reply_date.localeCompare(b.t.last_reply_date));
  items.forEach((i, n) => { i.rank = i.score < 0 ? null : n + 1; });

  return { items, patterns, today };
}

// ---------- Pattern evidence ----------
// Every sentence the banner or the engineering message states must come from
// here, i.e. from what the tickets and the agent's notes actually say. No fixed
// opinions: if no ticket mentions a restart, nothing claims restarting failed.

const textOf = t => [t.issue, t.notes, ...(t.log || []).map(l => l.text)].join(' ');
const name = t => t.customer.split(' ')[0];

export function patternEvidence(p, items) {
  const rows = p.tickets.map(id => items.find(i => i.t.ticket_id === id)?.t).filter(Boolean);
  const byCustomer = {};
  rows.forEach(t => (byCustomer[t.customer] ||= []).push(t));
  const customersWhere = re => Object.values(byCustomer).filter(ts => ts.some(t => re.test(textOf(t)))).map(ts => ts[0]);
  const escalatedRows = rows.filter(t => t.status === 'waiting on engineering' || (t.log || []).some(l => l.kind === 'escalated'));
  const escalatedAt = rows.flatMap(t => (t.log || []).filter(l => l.kind === 'escalated').map(l => l.at)).sort()[0] || null;
  return {
    rows, byCustomer,
    afterUpdate: customersWhere(/\b(since|after|before) the (last )?update\b/i),
    restartTried: customersWhere(/\brestart/i),
    // Notes the agent added on these tickets: free text a template can't summarise.
    agentNotes: rows.flatMap(t => (t.log || []).filter(l => l.kind === 'note').map(l => ({ id: t.ticket_id, text: l.text }))),
    escalation: escalatedRows.length === 0 ? 'not sent' : escalatedRows.length === rows.length ? 'sent' : 'partly sent',
    escalatedAt,
  };
}

const list = ts => { const a = ts.map(t => `${name(t)} (${t.ticket_id})`); return a.length > 1 ? `${a.slice(0, -1).join(', ')} and ${a.at(-1)}` : a[0]; };

// Banner sentences for an escalate-level pattern, each tied to evidence.
export function patternSummary(p, items) {
  const e = patternEvidence(p, items);
  const out = [`${p.tickets.length} tickets from ${p.customers.length} customers report the unit ${p.symptom}, all on firmware ${p.firmware} (${p.tickets.join(', ')}).`];
  if (p.unaffectedFirmware?.length) out.push(`No reports on ${p.unaffectedFirmware.join(' or ')}, which points at ${p.firmware} rather than user error.`);
  if (e.afterUpdate.length) out.push(`${list(e.afterUpdate)} say${e.afterUpdate.length === 1 ? 's' : ''} it started with the update.`);
  if (e.restartTried.length) out.push(`Restart was already given to ${list(e.restartTried)} and the problem came back, so don't offer it again for this issue.`);
  out.push(e.escalation === 'not sent' ? 'Not escalated to engineering yet.'
    : e.escalation === 'sent' ? 'Sent to engineering; customers still need replies while you wait.'
    : 'Only some of these tickets are marked as escalated.');
  return { sentences: out, evidence: e };
}

// ---------- Engineering escalation (plain template, no AI) ----------
// Works with no key. The AI version (api/insight.js, kind "escalation") also
// folds in the agent's free-text notes.

export function escalationMessage(p, items, patterns = []) {
  const e = patternEvidence(p, items);
  const lines = Object.entries(e.byCustomer).map(([cust, ts]) => {
    const main = ts.find(t => symptomsOf(t).length) || ts[0];
    const extra = ts.length > 1 ? ` (${ts.length} tickets, repeat contact)` : '';
    return `- ${ts.map(t => t.ticket_id).join('/')} ${cust}: "${main.issue.split('.')[0]}"${extra}`;
  });
  const related = patterns.filter(q => q.level === 'watch' && q.tickets.some(id => p.tickets.includes(id)))
    .flatMap(q => q.tickets.filter(id => !p.tickets.includes(id)).map(id => {
      const t = items.find(i => i.t.ticket_id === id)?.t;
      return t ? `Possibly related: ${t.ticket_id} (${t.firmware}) "${t.issue}"` : '';
    }));
  const context = [
    e.afterUpdate.length ? `${e.afterUpdate.length === Object.keys(e.byCustomer).length ? 'All' : e.afterUpdate.length} say it started with the update.` : '',
    p.unaffectedFirmware?.length ? `Nothing similar on ${p.unaffectedFirmware.join(' or ')}.` : '',
    e.restartTried.length ? `A restart was tried for ${e.restartTried.map(t => t.ticket_id).join(', ')} and didn't hold.` : '',
  ].filter(Boolean).join(' ');
  return [
    `Hi Wei, ${Object.keys(e.byCustomer).length} customers (${e.rows.length} tickets) report the unit ${p.symptom}, all on firmware ${p.firmware}. ${context}`.trim(),
    ...lines,
    ...related,
    `Is this a known ${p.firmware} bug, and will your current release fix it? Until then, is there anything customers can do, or should we offer replacements? I'm replying to them today.`,
  ].filter(Boolean).join('\n');
}
