import {
  parseCSV, analyze, escalationMessage, patternSummary, fmt, STATUSES, RULE_LABELS, SCENARIO_TODAY,
} from './rules.js';

const EDITS_KEY = 'sq.edits.v1';
const AI_KEY = 'sq.ai.v1';
const $ = sel => document.querySelector(sel);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const save = (k, v) => localStorage.setItem(k, JSON.stringify(v));

const qToday = new URLSearchParams(location.search).get('today');
const TODAY = /^\d{4}-\d{2}-\d{2}$/.test(qToday || '') ? qToday : SCENARIO_TODAY;

let base = [];
let edits = load(EDITS_KEY, {});
let aiCache = load(AI_KEY, {});
let selected = null;
let filter = 'active';
let state = null;

// ---------- data ----------

async function loadTickets() {
  const res = await fetch('tickets.csv', { cache: 'no-store' });
  if (!res.ok) throw new Error(`tickets.csv: HTTP ${res.status}`);
  return parseCSV(await res.text());
}

function edit(id, fn) {
  const e = edits[id] || { log: [] };
  e.log ||= [];
  fn(e);
  edits[id] = e;
  save(EDITS_KEY, edits);
  render();
}

const logEntry = (text, kind = 'note') => ({ at: new Date().toISOString(), text, kind });

// ---------- render ----------

function render() {
  state = analyze(base, edits, TODAY);
  const { items, patterns } = state;
  if (!selected || !items.some(i => i.t.ticket_id === selected)) selected = items[0]?.t.ticket_id;

  const live = items.filter(i => i.score >= 0);
  $('#today').textContent = `${fmt(TODAY)}, ${TODAY.slice(0, 4)}`;
  $('#stats').innerHTML = [
    ['Open', live.length],
    ['Replies overdue', live.filter(i => i.f.replyState === 'overdue').length],
    ['Hard deadline ≤ 5 days', live.filter(i => (i.f.damage && !i.f.claimFiled && i.f.claimDaysLeft <= 5) || (i.f.refundEligible && !i.f.warehouseHold && i.f.refundWindowDaysLeft <= 5)).length],
    ['Blocked on others', live.filter(i => /waiting on (warehouse|engineering)/.test(i.t.status) || i.f.warehouseHold).length],
    ['Resolved', items.length - live.length],
  ].map(([k, v]) => `<div class="stat"><b>${v}</b><span>${k}</span></div>`).join('');

  $('#patterns').innerHTML = patterns.map(p => {
    if (p.level === 'watch') return `
      <div class="pattern watch"><div>
        <strong>Watch:</strong> ${p.tickets.length} tickets from ${p.customers.length} customers report <em>${esc(p.symptom)}</em>
        on firmware ${esc(p.firmware)} (${p.tickets.join(', ')}). Below the escalation threshold (3 customers on one firmware); mention it to engineering.
      </div></div>`;
    const { sentences, evidence } = patternSummary(p, items);
    return `
      <div class="pattern escalate">
        <div class="p-body">
          <div><strong>Pattern:</strong> ${sentences.map(esc).join(' ')}</div>
          <div id="esc-ai-${p.id}">${renderEscAI(p)}</div>
        </div>
        <div class="btns p-btns">
          <button data-copy-esc="${p.id}" title="Plain template built from the tickets. Works without AI.">Copy message to engineering</button>
          <button data-esc-ai="${p.id}" title="Also uses your notes on these tickets">${aiCache['pattern:' + p.id] ? 'Redraft with AI' : 'Draft with AI (uses your notes)'}</button>
          ${evidence.escalation !== 'sent' ? `<button data-esc-sent="${p.id}">✓ Mark sent to engineering</button>` : ''}
        </div>
      </div>`;
  }).join('');

  document.querySelectorAll('.filters button').forEach(b => b.classList.toggle('on', b.dataset.f === filter));
  const shown = items.filter(i => ({
    active: i.score >= 0,
    urgent: i.tier === 'Urgent',
    overdue: i.f.replyState === 'overdue',
    blocked: i.score >= 0 && (/waiting on (warehouse|engineering)/.test(i.t.status) || i.f.warehouseHold),
    resolved: i.score < 0,
    all: true,
  }[filter]));

  $('#queue').innerHTML = shown.length ? shown.map(i => {
    const t = i.t;
    const linked = i.siblings.length ? `<span class="chip link">same customer: ${i.siblings.map(s => s.ticket_id).join(', ')}</span>` : '';
    const rules = [...new Set(i.reasons.filter(r => r.rule && r.points > 0).map(r => r.rule))]
      .map(r => `<span class="chip rule" title="${esc(RULE_LABELS[r])}">Rule ${r}</span>`).join('');
    const ai = aiCache[t.ticket_id] ? '<span class="chip ai">AI draft ready</span>' : '';
    return `
      <li class="row ${t.ticket_id === selected ? 'sel' : ''} tier-${i.tier.replace(' ', '-').toLowerCase()}" data-id="${t.ticket_id}">
        <div class="rank">${i.rank ?? '✓'}</div>
        <div class="main">
          <div class="top">
            <span class="tier">${i.tier}</span>
            <b>${t.ticket_id}</b> · ${esc(t.customer)} <span class="muted">· ${esc(t.status)}</span>
          </div>
          <div class="why">${esc(i.headline)}</div>
          ${i.reasons[1]?.points >= 15 ? `<div class="why2 small muted">Also: ${esc(i.reasons[1].text)}</div>` : ''}
          <div class="chips">${rules}${linked}${ai}${i.reasons.length > 2 ? `<span class="muted small">+${i.reasons.length - 2} more</span>` : ''}</div>
        </div>
      </li>`;
  }).join('') : '<li class="empty">Nothing here.</li>';

  renderDetail();
}

function renderDetail() {
  const i = state.items.find(x => x.t.ticket_id === selected);
  if (!i) { $('#detail').innerHTML = ''; return; }
  const t = i.t, f = i.f, e = edits[t.ticket_id] || {};
  const facts = [
    ['Opened', fmt(t.opened)],
    ['Delivered', `${fmt(t.delivered)} (${f.daysSinceDelivery} days ago)`],
    ['Country', t.country],
    ['Firmware', t.firmware],
    ['Last reply', `${t.last_reply_from === 'us' ? 'Us' : 'Customer'}, ${fmt(t.last_reply_date)}`],
    f.replyDue ? ['Reply due', `${fmt(f.replyDue)} (${f.replyState})`] : null,
    f.refundRequested ? ['Refund window', `${f.refundEligible ? 'Eligible' : 'Not eligible'}: closes ${fmt(f.refundWindowCloses)}`] : null,
    f.damage ? ['Claim deadline', `${fmt(f.claimDeadline)}${f.claimFiled ? ' (filed)' : ''}`] : null,
  ].filter(Boolean);

  const actions = [
    t.last_reply_from === 'customer' && t.status !== 'resolved' ? ['replied', 'I replied to the customer today'] : null,
    f.damage && !f.claimFiled ? ['claim', 'Carrier claim filed'] : null,
    f.warehouseHold && !f.warehouseConfirmed ? ['warehouse', 'Warehouse confirmed receipt'] : null,
    f.warehouseHold && f.warehouseConfirmed ? ['refunded', 'Refund issued'] : null,
    f.promiseDate && f.promiseDaysLate > 0 ? ['promise', 'Replacement shipped (tracking sent)'] : null,
  ].filter(Boolean);

  $('#detail').innerHTML = `
    <div class="d-head">
      <div><span class="tier">${i.tier}</span> <b>${t.ticket_id}</b> · ${esc(t.customer)}</div>
      ${i.siblings.length ? `<div class="small">Linked: ${i.siblings.map(s => `<a href="#" data-go="${s.ticket_id}">${s.ticket_id}</a>`).join(', ')} (same customer)</div>` : ''}
    </div>
    <blockquote>${esc(t.issue)}</blockquote>
    ${t.notes ? `<div class="small muted">Original note: ${esc(t.notes)}</div>` : ''}
    <dl class="facts">${facts.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('')}</dl>

    <h3>Why it's ranked #${i.rank ?? '—'}</h3>
    <ul class="reasons">${i.reasons.map(r => `
      <li><span class="pts">${r.points ? '+' + r.points : '·'}</span>
      <span>${esc(r.text)}${r.rule ? ` <span class="chip rule" title="${esc(RULE_LABELS[r.rule])}">Rule ${r.rule}</span>` : ''}</span></li>`).join('')}
    </ul>

    <h3>Update</h3>
    <div class="form">
      <label>Status
        <select id="status">${STATUSES.map(s => `<option ${s === t.status ? 'selected' : ''}>${s}</option>`).join('')}</select>
      </label>
      <div id="resolution-wrap" class="${t.status === 'resolved' ? '' : 'hidden'}">
        <label>Resolution (required to resolve)
          <input id="resolution" value="${esc(e.resolution || '')}" placeholder="e.g. Sent return label, refund after receipt">
        </label>
      </div>
      <label>Add a note
        <textarea id="note" rows="2" placeholder="What did you do or learn?"></textarea>
      </label>
      <div class="btns">
        <button id="save" class="primary">Save</button>
        ${actions.map(([k, label]) => `<button data-act="${k}">✓ ${label}</button>`).join('')}
      </div>
      <div id="form-msg" class="small"></div>
    </div>

    ${t.log.length ? `<h3>Activity</h3><ul class="log">${[...t.log].reverse().map(l => `
      <li><span class="muted small">${new Date(l.at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</span> ${esc(l.text)}</li>`).join('')}</ul>` : ''}

    <h3>AI suggestion <span class="muted small">(review before sending)</span></h3>
    <div id="ai">${renderAI(t.ticket_id)}</div>
  `;
}

// ---------- AI: engineering escalation ----------

// Changes to any ticket in the pattern make a saved draft stale.
const patternKey = p => JSON.stringify([p.tickets, p.tickets.map(id => edits[id] || null), TODAY]);

function renderEscAI(p, extra = '') {
  const c = aiCache['pattern:' + p.id];
  if (!c) return extra;
  const r = c.result;
  const blocked = r.checks.some(x => x.level === 'block');
  return `
    <div class="esc-ai">
      ${c.key !== patternKey(p) ? '<div class="warn">These tickets changed since this draft was written. Redraft before sending.</div>' : ''}
      ${r.checks.map(x => `<div class="check ${x.level}">${x.level === 'block' ? '✗ Blocked' : '⚠ Check'}: ${esc(x.text)}</div>`).join('')}
      ${r.checks.length === 0 ? '<div class="check ok">✓ Every ticket included, firmware named, claims match the tickets</div>' : ''}
      <div class="draft ${blocked ? 'bad' : ''}">
        <div class="draft-h"><b>AI draft to engineering</b>
          ${blocked ? '<button disabled>Copy blocked</button>' : `<button data-copy-text="${esc(r.message)}">Copy</button>`}</div>
        <pre>${esc(r.message)}</pre>
      </div>
      <div class="small muted">${esc(r.model)} · ${r.usage.input_tokens} in / ${r.usage.output_tokens} out · $${r.usage.cost_usd.toFixed(5)} · today ${r.budget.used}/${r.budget.cap} calls</div>
    </div>${extra}`;
}

async function runEscAI(id) {
  const p = state.patterns.find(x => x.id === id);
  const box = document.getElementById('esc-ai-' + id);
  box.innerHTML = '<div class="muted small">Drafting from the current tickets and your notes…</div>';
  try {
    const res = await fetch('/api/insight', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'escalation', patternId: id, today: TODAY, edits }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
    aiCache['pattern:' + id] = { key: patternKey(p), at: new Date().toISOString(), result: body };
    save(AI_KEY, aiCache);
    render();
  } catch (err) {
    box.innerHTML = renderEscAI(p, `<div class="warn">AI draft unavailable: ${esc(err.message)}. The template message still works.</div>`);
  }
}

// ---------- AI panel ----------

function aiInputKey(id) {
  const e = edits[id] || {};
  return JSON.stringify([e.status, e.flags, e.lastReplyDate, (e.log || []).length, TODAY]);
}

function renderAI(id, extra = '') {
  const c = aiCache[id];
  if (!c) return `<button id="ai-go">Suggest next action + draft replies</button> ${extra}
    <div class="small muted">Rules are applied in code first; the AI only writes the wording, and its draft is checked against the house rules.</div>`;
  const r = c.result;
  const blocks = r.checks.filter(x => x.level === 'block');
  const stale = c.key !== aiInputKey(id);
  const draft = (title, text, kind) => text ? `
    <div class="draft ${blocks.length ? 'bad' : ''}">
      <div class="draft-h"><b>${title}</b>
        ${blocks.length
          ? '<button disabled title="Fix the flagged rule first">Copy blocked</button>'
          : `<button data-copy-text="${esc(text)}">Copy</button>`}
      </div>
      <pre>${esc(text)}</pre>
    </div>` : '';
  return `
    ${stale ? '<div class="warn">The ticket changed since this was generated. Regenerate before using it.</div>' : ''}
    <div class="action"><b>Next action:</b> ${esc(r.insight.action)}
      ${r.insight.escalate_to !== 'none' ? `<span class="chip esc">Escalate: ${esc(r.insight.escalate_to)}</span>` : ''}</div>
    ${r.checks.map(x => `<div class="check ${x.level}">${x.level === 'block' ? (x.rule ? '✗ Broke house rule' : '✗ Blocked') : '⚠ Check'}${x.rule === 'exceptions' ? ' (no exceptions without manager)' : typeof x.rule === 'number' ? ' ' + x.rule : ''}: ${esc(x.text)}</div>`).join('')}
    ${r.checks.length === 0 ? '<div class="check ok">✓ Draft passed the house-rule checks</div>' : ''}
    ${draft('Reply to customer', r.insight.customer_reply, 'customer')}
    ${draft(`Internal: message to ${esc(r.insight.escalate_to === 'none' ? 'team' : r.insight.escalate_to)}`, r.insight.internal_message, 'internal')}
    ${draft('Carrier claim (external: claim facts only)', r.insight.carrier_claim, 'carrier')}
    <div class="small muted">
      ${esc(r.model)} · ${r.usage.input_tokens} in / ${r.usage.output_tokens} out tokens · $${r.usage.cost_usd.toFixed(5)}
      · today ${r.budget.used}/${r.budget.cap} calls · generated ${new Date(c.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}, cached in this browser
      · <a href="#" id="ai-regen">Regenerate</a>
    </div>`;
}

async function runAI(id) {
  const box = $('#ai');
  box.innerHTML = '<div class="muted">Thinking… (rules first, then wording)</div>';
  try {
    const res = await fetch('/api/insight', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticketId: id, today: TODAY, edits }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
    aiCache[id] = { key: aiInputKey(id), at: new Date().toISOString(), result: body };
    save(AI_KEY, aiCache);
    render();
  } catch (err) {
    box.innerHTML = renderAI(id, `<div class="warn">AI suggestions unavailable: ${esc(err.message)}. Everything else still works.</div>`);
  }
}

// ---------- events ----------

document.addEventListener('click', async ev => {
  const el = ev.target.closest('[data-id],[data-go],[data-f],[data-act],[data-copy-esc],[data-esc-ai],[data-esc-sent],[data-copy-text],#save,#ai-go,#ai-regen,#reset');
  if (!el) return;
  if (el.dataset.id) { selected = el.dataset.id; render(); if (innerWidth < 900) $('#detail').scrollIntoView({ behavior: 'smooth' }); return; }
  if (el.dataset.go) { ev.preventDefault(); selected = el.dataset.go; filter = 'all'; render(); return; }
  if (el.dataset.f) { filter = el.dataset.f; render(); return; }
  if (el.dataset.escAi) { runEscAI(el.dataset.escAi); return; }
  if (el.dataset.escSent) {
    const p = state.patterns.find(x => x.id === el.dataset.escSent);
    for (const id of p.tickets) {
      const e = edits[id] || { log: [] };
      e.log ||= [];
      const current = state.items.find(i => i.t.ticket_id === id).t.status;
      if (current !== 'waiting on engineering') { e.status = 'waiting on engineering'; e.log.push(logEntry(`Status: ${current} → waiting on engineering`, 'status')); }
      e.log.push(logEntry(`Escalated to engineering (firmware ${p.firmware}: ${p.symptom})`, 'escalated'));
      edits[id] = e;
    }
    save(EDITS_KEY, edits);
    render();
    return;
  }
  if (el.dataset.copyEsc) {
    const p = state.patterns.find(p => p.id === el.dataset.copyEsc);
    await navigator.clipboard.writeText(escalationMessage(p, state.items, state.patterns));
    el.textContent = 'Copied ✓'; setTimeout(() => (el.textContent = 'Copy message to engineering'), 1500);
    return;
  }
  if (el.dataset.copyText !== undefined) {
    await navigator.clipboard.writeText(el.dataset.copyText);
    el.textContent = 'Copied ✓'; setTimeout(() => (el.textContent = 'Copy'), 1500);
    return;
  }
  if (el.id === 'ai-go' || el.id === 'ai-regen') { ev.preventDefault(); runAI(selected); return; }
  if (el.id === 'reset') {
    if (confirm('Clear all your status changes, notes and AI drafts, and reload the 12 sample tickets?')) {
      edits = {}; aiCache = {}; save(EDITS_KEY, edits); save(AI_KEY, aiCache); render();
    }
    return;
  }
  if (el.dataset.act) {
    const id = selected;
    const act = el.dataset.act;
    edit(id, e => {
      e.flags ||= {};
      if (act === 'replied') { e.lastReplyFrom = 'us'; e.lastReplyDate = TODAY; e.log.push(logEntry('Replied to customer', 'action')); }
      if (act === 'claim') { e.flags.claimFiled = true; e.log.push(logEntry('Carrier damage claim filed', 'action')); }
      if (act === 'warehouse') { e.flags.warehouseConfirmed = true; e.log.push(logEntry('Warehouse confirmed receipt of the return', 'action')); }
      if (act === 'refunded') { e.flags.refundIssued = true; e.log.push(logEntry('Refund issued', 'action')); }
      if (act === 'promise') { e.flags.promiseKept = true; e.log.push(logEntry('Replacement shipped, tracking sent', 'action')); }
    });
    return;
  }
  if (el.id === 'save') {
    const id = selected;
    const status = $('#status').value;
    const note = $('#note').value.trim();
    const resolution = $('#resolution').value.trim();
    const current = state.items.find(i => i.t.ticket_id === id).t;
    if (status === 'resolved' && !resolution) {
      $('#form-msg').innerHTML = '<span class="err">Add a resolution note to resolve this ticket.</span>';
      $('#resolution').focus();
      return;
    }
    if (status === current.status && !note && resolution === (current.resolution || '')) {
      $('#form-msg').textContent = 'Nothing changed.';
      return;
    }
    edit(id, e => {
      if (status !== current.status) { e.status = status; e.log.push(logEntry(`Status: ${current.status} → ${status}`, 'status')); }
      if (status === 'resolved') e.resolution = resolution;
      if (note) e.log.push(logEntry(note));
    });
  }
});

document.addEventListener('change', ev => {
  if (ev.target.id === 'status') $('#resolution-wrap').classList.toggle('hidden', ev.target.value !== 'resolved');
});

// ---------- boot ----------

loadTickets()
  .then(rows => { base = rows; render(); })
  .catch(err => {
    $('#queue').innerHTML = `<li class="empty err">Could not load tickets: ${esc(err.message)}.
      Serve the folder over http (e.g. <code>npx serve</code>); browsers block fetch from file://.</li>`;
  });
