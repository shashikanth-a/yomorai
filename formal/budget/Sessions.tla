------------------------------- MODULE Sessions -------------------------------
(***************************************************************************)
(* Browser Run sessions of a repository's reviews, from the reservation    *)
(* made before a session is acquired to its metering when it is closed.    *)
(* Requirements: BROWSER-018, BROWSER-019, BUDGET-011, BUDGET-012.          *)
(*                                                                         *)
(* A session is reserved (a ticket kept by the repository's agent), then   *)
(* acquired and registered under its ticket; it is held, given back, taken *)
(* again by its own review only, or dropped (it failed or disconnected:    *)
(* never offered again, but possibly still open). Its review ends any way  *)
(* (finished, failed, cancelled, superseded, or its Workflow terminated);  *)
(* a review that ends outside its Workflow is drained by the agent, and a  *)
(* record no closer came back for is drained by the sweep. Closers (the   *)
(* release and finish steps, the error and cancel paths, the sweep) run   *)
(* concurrently and may crash and be retried at any point: each closes,    *)
(* appends the session's ledger entry and settles its reservation as       *)
(* separate steps, and the records are forgotten only after that.          *)
(* The release step runs while its review is still running (beside the    *)
(* comparison, classification and publication, which need no browser):    *)
(* it drains the sessions acquired so far; a session acquired after it     *)
(* (test candidates' self-checks) is drained when the review ends.         *)
(* Readers of the review's spend (the report's spend view) only read the   *)
(* ledger entries appended so far: they take no part in the protocol, and *)
(* what they see is a prefix of the entries NoDoubleMetering bounds.       *)
(*                                                                         *)
(* Bug flags, each removing one safeguard:                                 *)
(*   BugAppend  the entry is appended after a separate check (list, then   *)
(*              append) instead of once per operation in one transaction. *)
(*   BugOffer   a free session is offered even after it was drained.       *)
(*   BugPrune   the sweep deletes stale records instead of draining them.  *)
(*   BugTicket  the ticket lives in the reserving isolate's memory, lost   *)
(*              when that isolate is evicted before the session registers. *)
(*   BugDrop    a dropped session is taken as ended and never closed.      *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS Reviews, Sessions, Closers, MaxCrash,
          BugAppend, BugOffer, BugPrune, BugTicket, BugDrop

None == "none"

VARIABLES owner,    \* session -> review it was reserved for (None: not used yet)
          st,       \* session -> "unused" | "reserved" | "held" | "free" | "dropped" | "forgotten"
          alive,    \* session -> the Browser Run session is open (billed)
          draining, \* session -> handed out to be closed; never offered again
          closed,   \* session -> a closer attempted to close it (a no-op if it was gone)
          ticket,   \* session -> "none" | "kept" (durable, in the agent) | "mem" (isolate memory) | "lost"
          metered,  \* session -> registered with its reservation's meter
          res,      \* session -> reservation: "none" | "open" | "settled"
          entries,  \* session -> ledger entries appended for its operation
          saw,      \* closer -> sessions it found without an entry (BugAppend's separate check)
          review,   \* review -> "running" | "ended" | "terminated" (ended, with no closing step of its own)
          takenDrained, \* history: a drained session was taken again
          crossTaken, \* history: a session was taken by a review other than its owner
          crashes,
          acq       \* history: session -> it was acquired

vars == <<owner, st, alive, draining, closed, ticket, metered, res, entries, saw, review, takenDrained, crossTaken, crashes, acq>>

Init == /\ owner = [s \in Sessions |-> None]
        /\ st = [s \in Sessions |-> "unused"]
        /\ alive = [s \in Sessions |-> FALSE]
        /\ draining = [s \in Sessions |-> FALSE]
        /\ closed = [s \in Sessions |-> FALSE]
        /\ ticket = [s \in Sessions |-> "none"]
        /\ metered = [s \in Sessions |-> FALSE]
        /\ res = [s \in Sessions |-> "none"]
        /\ entries = [s \in Sessions |-> 0]
        /\ saw = [c \in Closers |-> {}]
        /\ review = [r \in Reviews |-> "running"]
        /\ takenDrained = FALSE
        /\ crossTaken = FALSE
        /\ crashes = 0
        /\ acq = [s \in Sessions |-> FALSE]

Acquired(s) == acq[s]

\* BUDGET-012: the reservation is made before the session is acquired; its ticket is kept by the agent.
Reserve(r, s) == /\ review[r] = "running"
                 /\ st[s] = "unused"
                 /\ owner' = [owner EXCEPT ![s] = r]
                 /\ st' = [st EXCEPT ![s] = "reserved"]
                 /\ res' = [res EXCEPT ![s] = "open"]
                 /\ ticket' = [ticket EXCEPT ![s] = IF BugTicket THEN "mem" ELSE "kept"]
                 /\ UNCHANGED <<alive, draining, closed, metered, entries, saw, review, takenDrained, crossTaken, crashes, acq>>

\* Acquired and registered under its ticket (a step may still be running after its review ended: the
\* agent then drains the session as it registers). Acquisition and registration are one step here.
Acquire(s) == /\ st[s] = "reserved"
              /\ st' = [st EXCEPT ![s] = "held"]
              /\ alive' = [alive EXCEPT ![s] = TRUE]
              /\ acq' = [acq EXCEPT ![s] = TRUE]
              /\ metered' = [metered EXCEPT ![s] = ticket[s] \in {"kept", "mem"}]
              /\ ticket' = [ticket EXCEPT ![s] = "none"]
              /\ draining' = [draining EXCEPT ![s] = review[owner[s]] # "running"]
              /\ UNCHANGED <<owner, closed, res, entries, saw, review, takenDrained, crossTaken, crashes>>

Give(s) == /\ st[s] = "held"
           /\ st' = [st EXCEPT ![s] = "free"]
           /\ UNCHANGED <<owner, alive, draining, closed, ticket, metered, res, entries, saw, review, takenDrained, crossTaken, crashes, acq>>

\* BROWSER-018: only the owning review takes a free session, and never one handed out to be closed.
Take(r, s) == /\ st[s] = "free"
              /\ owner[s] = r
              /\ alive[s]
              /\ (BugOffer \/ ~draining[s])
              /\ st' = [st EXCEPT ![s] = "held"]
              /\ takenDrained' = (takenDrained \/ draining[s])
              /\ crossTaken' = (crossTaken \/ r # owner[s])
              /\ UNCHANGED <<owner, alive, draining, closed, ticket, metered, res, entries, saw, review, crashes, acq>>

\* It failed to connect or disconnected: never offered again, possibly still open.
Drop(s) == /\ st[s] = "held"
           /\ st' = [st EXCEPT ![s] = "dropped"]
           /\ UNCHANGED <<owner, alive, draining, closed, ticket, metered, res, entries, saw, review, takenDrained, crossTaken, crashes, acq>>

\* BROWSER-019: a session nobody holds closes by itself after its keep-alive.
Expire(s) == /\ alive[s]
             /\ st[s] \in {"free", "dropped"}
             /\ alive' = [alive EXCEPT ![s] = FALSE]
             /\ UNCHANGED <<owner, st, draining, closed, ticket, metered, res, entries, saw, review, takenDrained, crossTaken, crashes, acq>>

\* The review ends: through its Workflow's closing steps or the agent ("ended"), or with no step of its own left
\* ("terminated": only the sweep comes back for its sessions).
End(r) == /\ review[r] = "running"
          /\ \E how \in {"ended", "terminated"} : review' = [review EXCEPT ![r] = how]
          /\ UNCHANGED <<owner, st, alive, draining, closed, ticket, metered, res, entries, saw, takenDrained, crossTaken, crashes, acq>>

\* The release or finish step, the error path or the cancel path: every session of the review is drained.
Drain(r) == /\ review[r] = "ended"
            /\ \E s \in Sessions : owner[s] = r /\ Acquired(s) /\ st[s] # "forgotten" /\ ~draining[s]
            /\ draining' = [s \in Sessions |-> draining[s] \/ (owner[s] = r /\ Acquired(s) /\ st[s] # "forgotten")]
            /\ UNCHANGED <<owner, st, alive, closed, ticket, metered, res, entries, saw, review, takenDrained, crossTaken, crashes, acq>>

\* The release step, once the review's batches have run: every session acquired so far is drained while the review
\* still runs. Sessions acquired after it are drained when the review ends.
Release(r) == /\ review[r] = "running"
              /\ \E s \in Sessions : owner[s] = r /\ Acquired(s) /\ st[s] # "forgotten" /\ ~draining[s]
              /\ draining' = [s \in Sessions |-> draining[s] \/ (owner[s] = r /\ Acquired(s) /\ st[s] # "forgotten")]
              /\ UNCHANGED <<owner, st, alive, closed, ticket, metered, res, entries, saw, review, takenDrained, crossTaken, crashes, acq>>

\* A record of an ended review with no closer: drained (BugPrune: deleted with nothing closed or metered).
Sweep(s) == /\ owner[s] # None
            /\ review[owner[s]] # "running"
            /\ Acquired(s)
            /\ st[s] # "forgotten"
            /\ ~draining[s]
            /\ IF BugPrune
                 THEN /\ st' = [st EXCEPT ![s] = "forgotten"]
                      /\ UNCHANGED draining
                 ELSE /\ draining' = [draining EXCEPT ![s] = TRUE]
                      /\ UNCHANGED st
            /\ UNCHANGED <<owner, alive, closed, ticket, metered, res, entries, saw, review, takenDrained, crossTaken, crashes, acq>>

\* A reservation whose session was never acquired is settled at nothing once its review has ended.
SweepTicket(s) == /\ st[s] = "reserved"
                  /\ review[owner[s]] # "running"
                  /\ st' = [st EXCEPT ![s] = "forgotten"]
                  /\ res' = [res EXCEPT ![s] = "settled"]
                  /\ ticket' = [ticket EXCEPT ![s] = "none"]
                  /\ UNCHANGED <<owner, alive, draining, closed, metered, entries, saw, review, takenDrained, crossTaken, crashes, acq>>

\* Close a drained session; closing one that is gone is a no-op. BugDrop: a dropped one is taken as ended.
Close(s) == /\ draining[s]
            /\ st[s] # "forgotten"
            /\ ~closed[s]
            /\ closed' = [closed EXCEPT ![s] = TRUE]
            /\ alive' = [alive EXCEPT ![s] = IF BugDrop /\ st[s] = "dropped" THEN alive[s] ELSE FALSE]
            /\ UNCHANGED <<owner, st, draining, ticket, metered, res, entries, saw, review, takenDrained, crossTaken, crashes, acq>>

\* BugAppend only: a closer lists the operation's entries and finds none.
Check(c, s) == /\ BugAppend
               /\ draining[s] /\ closed[s] /\ metered[s] /\ st[s] # "forgotten"
               /\ entries[s] = 0
               /\ saw' = [saw EXCEPT ![c] = @ \cup {s}]
               /\ UNCHANGED <<owner, st, alive, draining, closed, ticket, metered, res, entries, review, takenDrained, crossTaken, crashes, acq>>

\* BUDGET-011, BUDGET-012: the session's entry, appended once per operation in one transaction.
Append(c, s) == /\ draining[s] /\ closed[s] /\ metered[s] /\ st[s] # "forgotten"
                /\ IF BugAppend THEN s \in saw[c] ELSE entries[s] = 0
                /\ entries' = [entries EXCEPT ![s] = IF @ < 2 THEN @ + 1 ELSE @]
                /\ saw' = [saw EXCEPT ![c] = @ \ {s}]
                /\ UNCHANGED <<owner, st, alive, draining, closed, ticket, metered, res, review, takenDrained, crossTaken, crashes, acq>>

\* Settled with the recorded entry; settling again is a no-op.
Settle(s) == /\ draining[s] /\ metered[s] /\ st[s] # "forgotten"
             /\ entries[s] > 0
             /\ res[s] = "open"
             /\ res' = [res EXCEPT ![s] = "settled"]
             /\ UNCHANGED <<owner, st, alive, draining, closed, ticket, metered, entries, saw, review, takenDrained, crossTaken, crashes, acq>>

\* Closed and metered (or not metered: no reservation reached it): the record is no longer needed.
Forget(s) == /\ draining[s] /\ closed[s] /\ st[s] # "forgotten"
             /\ (metered[s] => res[s] = "settled")
             /\ st' = [st EXCEPT ![s] = "forgotten"]
             /\ UNCHANGED <<owner, alive, draining, closed, ticket, metered, res, entries, saw, review, takenDrained, crossTaken, crashes, acq>>

\* An isolate is evicted, or a closer crashes: what lived in memory is gone; the agent's storage is not.
Crash == /\ crashes < MaxCrash
         /\ crashes' = crashes + 1
         /\ ticket' = [s \in Sessions |-> IF ticket[s] = "mem" THEN "lost" ELSE ticket[s]]
         /\ saw' = [c \in Closers |-> {}]
         /\ UNCHANGED <<owner, st, alive, draining, closed, metered, res, entries, review, takenDrained, crossTaken, acq>>

Next == \/ \E r \in Reviews, s \in Sessions : Reserve(r, s) \/ Take(r, s)
        \/ \E r \in Reviews : End(r) \/ Drain(r) \/ Release(r)
        \/ \E s \in Sessions : Acquire(s) \/ Give(s) \/ Drop(s) \/ Expire(s) \/ Sweep(s) \/ SweepTicket(s)
                               \/ Close(s) \/ Settle(s) \/ Forget(s)
        \/ \E c \in Closers, s \in Sessions : Check(c, s) \/ Append(c, s)
        \/ Crash

Fairness == /\ \A r \in Reviews : WF_vars(End(r)) /\ WF_vars(Drain(r))
            /\ \A s \in Sessions : /\ WF_vars(Acquire(s)) /\ WF_vars(Sweep(s)) /\ WF_vars(SweepTicket(s))
                                   /\ WF_vars(Close(s)) /\ WF_vars(Settle(s)) /\ WF_vars(Forget(s)) /\ WF_vars(Expire(s))
            /\ \A c \in Closers, s \in Sessions : WF_vars(Append(c, s))

Spec == Init /\ [][Next]_vars /\ Fairness

-----------------------------------------------------------------------------
TypeOK == /\ owner \in [Sessions -> Reviews \cup {None}]
          /\ st \in [Sessions -> {"unused", "reserved", "held", "free", "dropped", "forgotten"}]
          /\ ticket \in [Sessions -> {"none", "kept", "mem", "lost"}]
          /\ res \in [Sessions -> {"none", "open", "settled"}]
          /\ entries \in [Sessions -> 0..2]
          /\ review \in [Reviews -> {"running", "ended", "terminated"}]

\* BUDGET-012: a session's time is entered in the ledger at most once, however many closers ran or retried.
NoDoubleMetering == \A s \in Sessions : entries[s] <= 1

\* BUDGET-012: a reservation is settled only with its session's entry, or at nothing when no session was acquired.
SettledWithEntry == \A s \in Sessions : res[s] = "settled" /\ Acquired(s) => entries[s] = 1

\* BUDGET-011, BUDGET-012: once a session's record is gone, its reservation is settled with its one entry.
NoUnsettledAfterClose == \A s \in Sessions :
    st[s] = "forgotten" /\ res[s] # "none" => res[s] = "settled" /\ (metered[s] => entries[s] = 1)

\* An acquired session is metered under the reservation made for it.
MeteredUnderReservation == \A s \in Sessions : Acquired(s) /\ res[s] # "none" => metered[s]

\* BROWSER-018: a drained session is never offered again.
NoOfferAfterDrain == ~takenDrained

\* BROWSER-018: a session is reused only by the review that acquired it.
NoReuseAcrossReviews == ~crossTaken

\* BROWSER-018: a forgotten session was closed (or had closed by itself); nothing open is left unknown.
ForgottenNotOpen == \A s \in Sessions : st[s] = "forgotten" => ~alive[s]

\* Liveness: every acquired session of a review that ended is eventually closed (or expired) and metered, and
\* every reservation settled.
EveryAcquiredClosedAndMetered ==
    \A s \in Sessions : (owner[s] # None /\ review[owner[s]] # "running") ~> (~alive[s] /\ res[s] # "open")
=============================================================================
