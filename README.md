# LILA support queue · Monday triage

A small tool a support person opens on Monday morning to run the queue: it loads
the 12 sample tickets, ranks them by the house rules with the reason for each,
and lets you change status and add notes. Changes are saved in your browser, so
they survive a refresh.

Adapted from a deadline tracker I built for my own coursework (same idea: dated
items ranked by what runs out first). The ranking logic here is new.

## Run it (under 5 minutes)

**Live:** https://support-queue-nine.vercel.app

**Locally (Node 20+):**

```bash
git clone https://github.com/coolncrazee/support-queue && cd support-queue
npm install
npm start          # http://localhost:3000
```

Everything except AI suggestions works with no key, and even without
`npm install`. To turn on AI, create `.env.local` (git-ignored) containing
`ANTHROPIC_API_KEY=...` and restart. The local server (`server.mjs`) serves only
the page's own files, so `.env.local` can never be fetched.

**Tests:** `npm test` (15 tests: the reply clock, refund and claim windows,
ranking order, the firmware pattern, and the AI-draft rule checks).

## What it does

| | |
|---|---|
| **Load** | Parses `tickets.csv` in the browser. |
| **Rank + reason** | `js/rules.js` turns each house rule into points. Every ticket shows the reasons it scored, tagged with the rule number. Plain code, no AI. |
| **Edit + persist** | Status, notes, and one-click actions ("carrier claim filed", "warehouse confirmed", "I replied today") are stored in `localStorage` and re-rank the queue instantly. Resolving requires a resolution note. "Reset demo data" clears it. |
| **Patterns** | Spots the same symptom on the same firmware from 3+ customers (the 2.4.1 mid-cycle stop: T-101, T-102, T-103, T-109) and writes the message to engineering. |
| **AI suggestion** (extra) | Per ticket: next action, customer reply, escalation message. See below. |

### House rules (from the brief)

1. Every customer gets a reply within 1 business day.
2. Refunds are available for 30 days after delivery. After that, the warranty covers repair or replacement, not a refund.
3. A carrier damage claim must be filed within 14 days of delivery.
4. A refund is paid only after the warehouse confirms the returned unit has arrived.

You cannot change these rules or make an exception on your own. Your manager can.

How the tool reads them: the reply clock starts at the customer's last message
and skips weekends, and refund eligibility is judged on the date the customer
asked.

Also scored: missed promises, repeat contacts, firmware patterns. The scenario
date is fixed at **Mon Oct 5, 2026** (`?today=YYYY-MM-DD` overrides it).

### AI suggestion: how it is kept safe

- **The key never reaches the browser.** `api/insight.js` is a Vercel function
  that reads `ANTHROPIC_API_KEY` from the environment.
- **Code decides, the AI only writes.** The function recomputes the rule facts
  (e.g. `refund_eligible: false`) from the CSV itself and passes them to the model
  as final.
- **Output is checked in code.** `js/checks.js` blocks a draft that offers a refund
  outside the window, or says a refund was issued before the warehouse confirmed.
  It also blocks a draft that promises an exception, since only the manager can grant one. A blocked draft can't be copied. It also warns on restart advice for the
  firmware pattern and on promised dates.
- **Spend is capped.** Haiku 5.5, generate on click (never on page load), cached
  per ticket in the browser, a daily call cap (`AI_DAILY_CAP`, default 150) and a
  per-IP hourly cap (`AI_IP_HOURLY_CAP`, default 15). Caps are shared across
  instances when Upstash Redis env vars are set, and per instance otherwise. Set a
  spend limit in the Anthropic Console as the final backstop. Each draft shows its
  tokens and cost.
- **Fails soft.** No key, cap reached, or API down: the panel says so and the
  rest of the tool works.
- Only known ticket IDs are accepted, and edits sent from the page are
  whitelisted and length-limited before they reach the prompt.

## Files

```
index.html        page + styles
js/app.js         UI, localStorage, AI panel
js/rules.js       house rules, ranking, patterns (shared with the API)
js/checks.js      checks AI drafts against the rules
api/insight.js    Vercel function: key, caps, Claude call
server.mjs        local server on :3000 (same API route)
tickets.csv       the 12 sample tickets
test/             node --test
```
