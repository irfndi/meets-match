---
name: verify-notification-queue
description: Use when changing the notification pipeline (cf-worker queue producer/consumer, cf-api notification enqueue, bot /send-notification rendering, notification payload schema) or when investigating lost/duplicate notifications. Runs the TLA+ model of the queue lifecycle with everystate and interprets counterexamples against the real code.
---

# Verify the notification queue lifecycle

## The property, in plain words

- **No double-send:** the user is never sent the same notification twice.
- **No lost claimed notification:** once a consumer claims a notification,
  the last queue copy is never acknowledged away while the row is stuck
  mid-delivery — a claimed notification always reaches delivered/DLQ.
- **No orphaned pending row:** a persisted notification always has a queue
  copy driving delivery or a sweeper that re-drives it.

Harm if broken: silently lost likes/match notifications, stuck
`processing` rows accumulating, or duplicate Telegram messages.

## Run the check

Tool: **everystate** (Rust TLA+ checker, `everystate` devDependency — no
Java/TLC). CI runs this on every push/PR.

```bash
pnpm verify:notifications
# = everystate formal/notifications/NotificationQueueFixed.tla
# Expected: "Model checking completed. No error has been found."
# (131 generated / 45 distinct states at time of writing)
```

The pre-fix model that exposed the original crash-window findings was
removed once the fixes landed (git history); the fixed spec above is the
enforced artifact.

## Coverage record

- Verified code: `services/cf-worker/src/notifications/queue.ts`
  (`persistAndEnqueue`, `sweepPendingNotifications`,
  `NotificationQueueConsumer.processOne`, `deliverOrMarkFailed`),
  cf-api notification enqueue (router), cf-bot `/send-notification`
  (dedupe by notification id).
- Original findings and where the fixes landed: lost-claimed
  (`NoLostClaimed`) → claim-zero retries unless terminal, stale-claim
  reclaim after 2 min (both in `deliverOrMarkFailed`); orphaned pending
  (`NoOrphanPending`) → `sweepPendingNotifications` wired into the DLQ
  health job; crash-after-send duplicate → bot KV dedupe `notif:<id>`.
  Regression tests: `queue-idempotency.test.ts`, `queue.test.ts`.
- If any covered file changed, re-read the spec against the code before
  trusting a pass; the spec's sync note lives in its header comment.

## Reading a counterexample

Everystate prints the shortest path as named actions (`Persist`,
`Enqueue`, `Claim(c1)`, `CrashAfterClaim`, `SkipAck`, …). Map each to the
code step in the file comments inside the spec. If a path uses a step the
code cannot actually take (e.g. two steps the code performs atomically in
one SQL statement), the model is wrong — fix the model, not the
invariant. Replay real-code bugs as unit tests before fixing.

## Lean follow-up (not active)

Target was `computeAgeFromBirthDate` with explicit `today` (monotone,
birthday-exact, defined iff 12 ≤ age ≤ 80). Blocked on the exact Lean
v4.34.1 toolchain the statechart renderer pins; revisit only after a
successful install. Not tracked as work.

## Maintenance

After any intended change to the covered code: update the spec's
actions/invariants to match, re-run `pnpm verify:notifications`, and
update the sync note in the spec header.
