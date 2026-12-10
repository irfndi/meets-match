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
- **No orphaned pending row:** a persisted notification always has a
  queue copy driving delivery or a sweeper that re-drives it.

Harm if broken: silently lost likes/match notifications (user never
knows someone liked them), stuck `processing` rows accumulating, or
duplicate Telegram messages.

## Run the check

Tool: **everystate** (Rust TLA+ checker, `everystate` devDependency —
no Java/TLC involved).

```bash
pnpm verify:notifications
# = everystate formal/notifications/NotificationQueueFixed.tla
# Expected: "Model checking completed. No error has been found."
# (45 distinct states at time of writing)
```

The spec of the **current** code lives in
`formal/notifications/NotificationQueue.tla`. It is **expected to fail**
with two known findings (see below); run it deliberately when you want
the counterexamples:

```bash
node_modules/.bin/everystate formal/notifications/NotificationQueue.tla
# Exit 12 (safety). First violation reported: NoOrphanPending.
# Run with /tmp/lost.cfg (only INVARIANT NoLostClaimed) for the other.
```

## Coverage record

- Verified code: `services/cf-worker/src/notifications/queue.ts`
  (`persistAndEnqueue`, `NotificationQueueConsumer.processOne`,
  `deliverOrMarkFailed`), `services/cf-api/src/http/router.ts`
  (notification enqueue handler), `services/cf-bot/src/index.ts`
  (`/send-notification` rendering).
- Model sync commit: `9226219c2eec8d221cf2ead4dd016f2e4af6575f`
  (main at formalization time). If any covered file changed after this
  commit, re-read the spec against the code before trusting a pass;
  move this commit forward only after re-running and confirming the
  model still describes the code.

## Known findings in current code (do not weaken invariants to hide them)

1. **Lost claimed notification** (`NoLostClaimed`):
   `Persist → Enqueue → Claim(c1) → CrashAfterClaim → SkipAck`.
   The consumer dies holding the atomic claim (`queue.ts:244`, status
   `processing`); the queue redelivers; the claim-update matches 0 rows
   and the consumer **acks** the copy (`queue.ts:248-255`), leaving the
   row stuck in `processing` forever — user never notified. Same shape
   for crash-after-send (user got it, row never terminal).
2. **Orphaned pending row** (`NoOrphanPending`):
   `Persist → ProducerCrash`. Crash between the INSERT and
   `queue.send` in `persistAndEnqueue` leaves a `pending` row with no
   queue copy and no sweeper.

The fixed variant (`NotificationQueueFixed.tla`, passes) maps to the
intended code fixes, in order: (a) ack-skip only terminal states —
claim-zero on `processing` must **retry**, not ack; (b) lease reclaim —
claim also accepts stale `processing` rows (bounded by `updated_at`);
(c) bot dedupes by notification id so reclaim-after-send cannot
double-deliver; (d) a periodic sweeper re-enqueues orphaned `pending`
rows. Implementing these in `queue.ts` is tracked separately; this
skill/PR change no product code.

## Reading a counterexample

Everystate prints the shortest path as named actions (`Persist`,
`Enqueue`, `Claim(c1)`, `CrashAfterClaim`, `SkipAck`, …). Map each to
the code step in the file comments inside the spec. If a path uses a
step the code cannot actually take (e.g. two steps the code performs
atomically in one SQL statement), the model is wrong — fix the model,
not the invariant. Replay real-code bugs as unit tests (see
`queue-idempotency.test.ts`) before fixing.

## Lean follow-up proposal (not yet executed)

Target: `computeAgeFromBirthDate` (`packages/cf-shared/src/preferences.ts`)
with `today` made explicit. Theorem sketch: age is monotone in today,
increments exactly on the birthday, and is defined iff 12 ≤ age ≤ 80.
Honest scope: proves a Lean port (calendar validity as an explicit
predicate; regexes abstracted away), not the TS. Toolchain: pstack
`/statechart` Lean mode pins Lean **v4.34.1** exactly (local elan has
4.34.0; installing 4.34.1 timed out when attempted). Revisit after a
successful 4.34.1 install; haversine/media-key targets were rejected
(floats without verified trig; nondeterministic keys) — see the
formalization PR description for the full reasoning.

## Maintenance

After any intended change to the covered code: update the spec's
actions/invariants to match, re-run both specs (original must fail
only on the known findings above, fixed must pass), run
`pnpm verify:notifications`, then update the sync commit above.
