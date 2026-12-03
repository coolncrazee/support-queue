# Support queue · Monday triage

A small tool a support person opens on Monday morning to run the queue: it loads
the 12 sample tickets, ranks them by the house rules with the reason for each,
and lets you change status and add notes. Changes are saved in your browser, so
they survive a refresh.

Adapted from a deadline tracker I built for my own coursework (same idea: dated
items ranked by what runs out first). The ranking logic here is new.

## Run it (under 5 minutes)

**Live:** _add Vercel link_

**Locally, core tool only (no install):**

```bash
git clone <repo-url> && cd support-queue
python3 -m http.server 8000      # or: npx serve
# open http://localhost:8000
```

It must be served over http; browsers block `fetch('tickets.csv')` from `file://`.

**Locally, with AI suggestions:**

```bash
npm install
vercel env pull   # or put ANTHROPIC_API_KEY=... in .env.local (git-ignored)
npx vercel dev
```

**Tests:** `npm test` (14 tests: the reply clock, refund and claim windows,
ranking order, the firmware pattern, and the AI-draft rule checks).

## What it does

| | |
|---|---|
| **Load** | Parses `tickets.csv` in the browser. |
| **Rank + reason** | `js/rules.js` turns each house rule into points. Every ticket shows the reasons it scored, tagged with the rule number. Plain code, no AI. |
| **Edit + persist** | Status, notes, and one-click actions ("carrier claim filed", "warehouse confirmed", "I replied today") are stored in `localStorage` and re-rank the queue instantly. Resolving requires a resolution note. "Reset demo data" clears it. |
| **Patterns** | Spots the same symptom on the same firmware from 3+ customers (the 2.4.1 mid-cycle stop: T-101, T-102, T-103, T-109) and writes the message to engineering. |
| **AI suggestion** (extra) | Per ticket: next action, customer reply, escalation message. See below. |

### House rules as implemented

1. Reply within 1 business day of the customer's last message (weekends skipped).
2. Refunds only within 30 days of delivery, judged on the date the customer asked. Outside that, warranty repair/replace.
3. Carrier damage claim within 14 days of delivery.
4. Refund a return only after the warehouse confirms receipt.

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
  A blocked draft can't be copied. It also warns on restart advice for the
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
tickets.csv       the 12 sample tickets
test/             node --test
```
