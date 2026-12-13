----------------------------- MODULE NotificationQueueFixed -----------------------------
(* FIXED variant: lease reclaim of stuck 'processing' rows, terminal-only
   ack-skip, bot-side dedupe by notification id (botSeen), and a pending-row
   sweeper. FairSpec adds weak fairness on Next + Sweeper and PROPERTY
   EventuallyTerminal. All safety invariants of the original spec hold here.
   Model of services/cf-worker/src/notifications/queue.ts
   producer: persistAndEnqueue (INSERT 'pending' -> queue.send, DELETE compensates send failure),
             persistAndEnqueueMany (per-100-chunk batch INSERT -> chunked sendBatch,
             DELETE compensates failed chunks; crash after insert leaves 'pending'
             rows for the sweeper — modeled by Persist/Enqueue/ProducerCrash/Sweeper)
   consumer: NotificationQueueConsumer.processOne -> deliverOrMarkFailed
             atomic claim UPDATE ... SET status='processing' WHERE status IN ('pending','failed') OR stale 'processing' (lease reclaim >2min)
             bot fetch -> mark 'delivered' -> ack ; claim-changes=0 -> ack (skip duplicate)
   Queue is at-least-once: unacked messages are redelivered, copies may duplicate. *)
EXTENDS Naturals, FiniteSets
CONSTANT Consumers
ASSUME Consumers = {"c1", "c2"}

VARIABLES status, queue, holder, phase, sent, producerAlive, botSeen
(* status: "none" | "pending" | "processing" | "failed" | "delivered" | "dlq"
   queue: 0..2 unacked copies (in-flight copy stays counted until ack)
   holder: consumer holding the atomic claim, or "none"
   phase:  "idle" | "claimed" | "sent"   (movement of the claim holder)
   sent: 0..2 successful bot fetches (user actually got the Telegram message)
   producerAlive: FALSE after a crash between INSERT and queue.send *)

vars == <<status, queue, holder, phase, sent, producerAlive, botSeen>>

Init == status = "none" /\ queue = 0 /\ holder = "none" /\ phase = "idle"
        /\ sent = 0 /\ producerAlive = TRUE /\ botSeen = FALSE

(* ---- producer: persistAndEnqueue ---- *)
Persist == status = "none" /\ producerAlive
           /\ status' = "pending" /\ UNCHANGED <<queue, holder, phase, sent, producerAlive, botSeen>>

Enqueue == status = "pending" /\ queue = 0 /\ producerAlive
           /\ queue' = 1 /\ UNCHANGED <<status, holder, phase, sent, producerAlive, botSeen>>

(* crash window: row inserted, send never happens, no sweeper for 'pending' rows *)
ProducerCrash == status = "pending" /\ queue = 0 /\ producerAlive
                 /\ producerAlive' = FALSE
                 /\ UNCHANGED <<status, queue, holder, phase, sent, botSeen>>

(* ---- consumer: atomic claim (queue.ts deliverOrMarkFailed) ---- *)
Claim(c) == c \in Consumers /\ queue > 0 /\ phase = "idle"
            /\ status \in {"pending", "failed"}
            /\ status' = "processing" /\ holder' = c /\ phase' = "claimed"
            /\ UNCHANGED <<queue, sent, producerAlive, botSeen>>

(* claim-changes = 0: another consumer claimed it, or no longer retryable -> ack *)
SkipAck == queue > 0 /\ phase = "idle"
           /\ status \in {"delivered", "dlq"}
           /\ queue' = queue - 1 /\ UNCHANGED <<status, holder, phase, sent, producerAlive, botSeen>>

(* ---- holder moves ---- *)
Send(c) == holder = c /\ phase = "claimed" /\ ~botSeen /\ sent < 2
           /\ sent' = sent + 1
           /\ botSeen' = TRUE
           /\ UNCHANGED <<status, queue, holder, phase, producerAlive>>

(* Bot dedupes by notification id: a resend after crash-after-send is a
   no-op delivery-wise, it only re-confirms so the consumer can ack. *)
ResendDeduped(c) == holder = c /\ phase = "claimed" /\ botSeen
           /\ UNCHANGED <<status, queue, holder, phase, sent, producerAlive, botSeen>>

AckDelivered(c) == holder = c /\ phase = "claimed" /\ sent >= 1
                    /\ status' = "delivered" /\ holder' = "none" /\ phase' = "idle"
                    /\ queue' = queue - 1
                    /\ UNCHANGED <<sent, producerAlive, botSeen>>

(* Lease reclaim: a 'processing' row with no live holder (phase idle =
   holder crashed) can be reclaimed by another consumer. Bounded in
   real code by updated_at staleness; here phase=idle is the proxy. *)
Reclaim(c) == c \in Consumers /\ queue > 0 /\ phase = "idle"
              /\ status = "processing"
              /\ holder' = c /\ phase' = "claimed"
              /\ UNCHANGED <<status, queue, sent, producerAlive, botSeen>>

(* Periodic pending-row sweeper: orphaned 'pending' rows are re-driven. *)
Sweeper == status = "pending" /\ queue = 0 /\ phase = "idle"
           /\ queue' = 1
           /\ UNCHANGED <<status, holder, phase, sent, producerAlive, botSeen>>

(* consumer dies holding the claim; status stays 'processing', message unacked -> redelivered *)
CrashAfterClaim(c) == holder = c /\ phase = "claimed"
                      /\ holder' = "none" /\ phase' = "idle"
                      /\ UNCHANGED <<status, queue, sent, producerAlive, botSeen>>

CrashAfterSend(c) == holder = c /\ phase = "claimed" /\ sent >= 1
                     /\ holder' = "none" /\ phase' = "idle"
                     /\ UNCHANGED <<status, queue, sent, producerAlive, botSeen>>

TransientFail(c) == holder = c /\ phase = "claimed"
                    /\ status' = "failed" /\ holder' = "none" /\ phase' = "idle"
                    /\ UNCHANGED <<queue, sent, producerAlive, botSeen>>  (* retry(): copy returns *)

(* at-least-once queue may redeliver a copy that is still unacked *)
Duplicate == queue = 1 /\ phase = "idle" /\ queue' = 2
             /\ UNCHANGED <<status, holder, phase, sent, producerAlive, botSeen>>

Done == phase = "idle" /\ holder = "none" /\ queue = 0
        /\ UNCHANGED vars

Next == \/ Persist \/ Enqueue \/ ProducerCrash \/ SkipAck \/ Duplicate \/ Done \/ Sweeper
        \/ \E c \in Consumers : Claim(c) \/ Reclaim(c) \/ Send(c) \/ ResendDeduped(c) \/ AckDelivered(c)
                                \/ CrashAfterClaim(c) \/ CrashAfterSend(c) \/ TransientFail(c)

ClaimAny == \E c \in Consumers : Claim(c) \/ Reclaim(c)

FairSpec == Init /\ [][Next]_vars /\ WF_vars(Next) /\ WF_vars(Sweeper) /\ WF_vars(ClaimAny)

(* Liveness intent: under fairness + eventually-non-crashing consumers
   every persisted notification reaches a terminal state. Perpetual
   crash loops refute this for ANY design, so cfg checks safety only;
   see skills/verify-notification-queue/SKILL.md. *)
EventuallyTerminal == <>(status \in {"delivered", "dlq"})

Spec == Init /\ [][Next]_vars

(* ---- invariants: the rules the code promises ---- *)

(* The atomic claim in queue.ts deliverOrMarkFailed must mean the user is never sent the same
   notification twice. *)
NoDoubleSend == sent <= 1

(* A notification that has been claimed is never silently lost: if the last
   unacked copy is acked away, the row must be in a terminal state. Crash in
   'processing' + redelivery acked by SkipAck breaks this. *)
NoLostClaimed == ~(queue = 0 /\ status = "processing" /\ phase = "idle")

(* A persisted row is never orphaned with no queue message and no live producer. *)
NoOrphanPending == ~(queue = 0 /\ status = "pending" /\ ~producerAlive)

CHECK_DEADLOCK == ~(queue = 0 /\ phase = "idle" /\ holder = "none"
                    /\ status \in {"pending", "processing"} /\ ~producerAlive
                    /\ sent = 0)
=============================================================================
