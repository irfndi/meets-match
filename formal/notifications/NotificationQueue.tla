----------------------------- MODULE NotificationQueue -----------------------------
(* Model of services/cf-worker/src/notifications/queue.ts
   producer: persistAndEnqueue (INSERT 'pending' -> queue.send, DELETE compensates send failure)
   consumer: NotificationQueueConsumer.processOne -> deliverOrMarkFailed
             atomic claim UPDATE ... SET status='processing' WHERE status IN ('pending','failed')
             bot fetch -> mark 'delivered' -> ack ; claim-changes=0 -> ack (skip duplicate)
   Queue is at-least-once: unacked messages are redelivered, copies may duplicate. *)
EXTENDS Naturals, FiniteSets
CONSTANT Consumers
ASSUME Consumers = {"c1", "c2"}

VARIABLES status, queue, holder, phase, sent, producerAlive
(* status: "none" | "pending" | "processing" | "failed" | "delivered" | "dlq"
   queue: 0..2 unacked copies (in-flight copy stays counted until ack)
   holder: consumer holding the atomic claim, or "none"
   phase:  "idle" | "claimed" | "sent"   (movement of the claim holder)
   sent: 0..2 successful bot fetches (user actually got the Telegram message)
   producerAlive: FALSE after a crash between INSERT and queue.send *)

vars == <<status, queue, holder, phase, sent, producerAlive>>

Init == status = "none" /\ queue = 0 /\ holder = "none" /\ phase = "idle"
        /\ sent = 0 /\ producerAlive = TRUE

(* ---- producer: persistAndEnqueue ---- *)
Persist == status = "none" /\ producerAlive
           /\ status' = "pending" /\ UNCHANGED <<queue, holder, phase, sent, producerAlive>>

Enqueue == status = "pending" /\ queue = 0 /\ producerAlive
           /\ queue' = 1 /\ UNCHANGED <<status, holder, phase, sent, producerAlive>>

(* crash window: row inserted, send never happens, no sweeper for 'pending' rows *)
ProducerCrash == status = "pending" /\ queue = 0 /\ producerAlive
                 /\ producerAlive' = FALSE
                 /\ UNCHANGED <<status, queue, holder, phase, sent>>

(* ---- consumer: atomic claim (queue.ts:242-256) ---- *)
Claim(c) == c \in Consumers /\ queue > 0 /\ phase = "idle"
            /\ status \in {"pending", "failed"}
            /\ status' = "processing" /\ holder' = c /\ phase' = "claimed"
            /\ UNCHANGED <<queue, sent, producerAlive>>

(* claim-changes = 0: another consumer claimed it, or no longer retryable -> ack *)
SkipAck == queue > 0 /\ phase = "idle"
           /\ status \notin {"pending", "failed"}
           /\ queue' = queue - 1 /\ UNCHANGED <<status, holder, phase, sent, producerAlive>>

(* ---- holder moves ---- *)
Send(c) == holder = c /\ phase = "claimed" /\ sent < 2
           /\ sent' = sent + 1 /\ phase' = "sent"
           /\ UNCHANGED <<status, queue, holder, producerAlive>>

MarkDelivered(c) == holder = c /\ phase = "sent"
                    /\ status' = "delivered" /\ holder' = "none" /\ phase' = "idle"
                    /\ queue' = queue - 1
                    /\ UNCHANGED <<sent, producerAlive>>

(* consumer dies holding the claim; status stays 'processing', message unacked -> redelivered *)
CrashAfterClaim(c) == holder = c /\ phase = "claimed"
                      /\ holder' = "none" /\ phase' = "idle"
                      /\ UNCHANGED <<status, queue, sent, producerAlive>>

CrashAfterSend(c) == holder = c /\ phase = "sent"
                     /\ holder' = "none" /\ phase' = "idle"
                     /\ UNCHANGED <<status, queue, sent, producerAlive>>

TransientFail(c) == holder = c /\ phase = "claimed"
                    /\ status' = "failed" /\ holder' = "none" /\ phase' = "idle"
                    /\ UNCHANGED <<queue, sent, producerAlive>>  (* retry(): copy returns *)

(* at-least-once queue may redeliver a copy that is still unacked *)
Duplicate == queue = 1 /\ phase = "idle" /\ queue' = 2
             /\ UNCHANGED <<status, holder, phase, sent, producerAlive>>

Done == phase = "idle" /\ holder = "none" /\ queue = 0
        /\ UNCHANGED vars

Next == \/ Persist \/ Enqueue \/ ProducerCrash \/ SkipAck \/ Duplicate \/ Done
        \/ \E c \in Consumers : Claim(c) \/ Send(c) \/ MarkDelivered(c)
                                \/ CrashAfterClaim(c) \/ CrashAfterSend(c) \/ TransientFail(c)

Spec == Init /\ [][Next]_vars

(* ---- invariants: the rules the code promises ---- *)

(* The atomic claim at queue.ts:244 must mean the user is never sent the same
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
