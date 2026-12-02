---------------------------- MODULE Cache ----------------------------
(***************************************************************************)
(* Production-baseline cache validity (STORE-006, design D8).              *)
(*                                                                         *)
(* Production is deployed from commit to commit. A capture of production   *)
(* stores an entry naming the commit production reported when it was       *)
(* captured; a capture may be partial. A later review may reuse an entry   *)
(* only after re-reading the commit production reports now, and only if    *)
(* the entry is complete, unexpired, verified and of the same key.         *)
(*                                                                         *)
(* Safety: no reused production execution was captured at a commit other   *)
(* than the one production reports at the moment of reuse, and no partial, *)
(* expired, tampered or other-key entry is ever reused.                    *)
(*                                                                         *)
(* Bug = TRUE removes the re-read of production's commit before reuse.     *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS Commits, Keys, MaxEntries, TTL, Bug

VARIABLES
  prod,      \* commit production currently reports
  entries,   \* set of cache entries
  reused,    \* log of reuses: [entry, prodAtReuse, key]
  now,       \* abstract time
  captures   \* captures so far; bounded so that pruning does not make the state space unbounded in practice

vars == <<prod, entries, reused, now, captures>>

Entry == [commit: Commits, key: Keys, complete: BOOLEAN, created: 0..TTL+2, tampered: BOOLEAN, valid: BOOLEAN]

TypeOK ==
  /\ prod \in Commits
  /\ entries \subseteq Entry
  /\ now \in 0..TTL+2
  /\ captures \in 0..MaxEntries+1

Init ==
  /\ prod \in Commits
  /\ entries = {}
  /\ reused = {}
  /\ now = 0
  /\ captures = 0

(* Production is deployed at another commit. Nothing about the cache changes: validity is checked at reuse. *)
Deploy == \E c \in Commits \ {prod}: prod' = c /\ UNCHANGED <<entries, reused, now, captures>>

(* A review captures production at the commit it reports now; the capture may be partial. *)
(* One capture more than the cache holds, so that a capture after a prune is explored. *)
Capture ==
  /\ Cardinality(entries) < MaxEntries
  /\ captures < MaxEntries + 1
  /\ captures' = captures + 1
  /\ \E k \in Keys, complete \in BOOLEAN:
       entries' = entries \cup {[commit |-> prod, key |-> k, complete |-> complete, created |-> now, tampered |-> FALSE, valid |-> complete]}
  /\ UNCHANGED <<prod, reused, now>>

(* Stored evidence is altered or lost behind the cache's back. *)
Tamper == \E e \in entries: ~e.tampered /\ entries' = (entries \ {e}) \cup {[e EXCEPT !.tampered = TRUE]} /\ UNCHANGED <<prod, reused, now, captures>>

Tick == now < TTL + 2 /\ now' = now + 1 /\ UNCHANGED <<prod, entries, reused, captures>>

Fresh(e) == now - e.created < TTL

(* The checks made before reuse. *)
Usable(e, k) ==
  /\ e.valid
  /\ e.complete
  /\ e.key = k
  /\ Fresh(e)
  /\ ~e.tampered          \* evidence hashes verified
  /\ (Bug \/ e.commit = prod)  \* production's commit re-read now

Reuse ==
  \E e \in entries, k \in Keys:
    /\ Usable(e, k)
    /\ reused' = reused \cup {[entry |-> e, prodAtReuse |-> prod, key |-> k, at |-> now]}
    /\ UNCHANGED <<prod, entries, now, captures>>

(* A failed check invalidates the entry. *)
Invalidate ==
  \E e \in entries:
    /\ e.valid
    /\ (e.tampered \/ ~Fresh(e) \/ e.commit /= prod)
    /\ entries' = (entries \ {e}) \cup {[e EXCEPT !.valid = FALSE]}
    /\ UNCHANGED <<prod, reused, now, captures>>

(* The retention run removes entries that can never be reused again: invalidated or past their time to live. *)
Prune ==
  \E e \in entries:
    /\ (~e.valid \/ ~Fresh(e))
    /\ entries' = entries \ {e}
    /\ UNCHANGED <<prod, reused, now, captures>>

Next == Deploy \/ Capture \/ Tamper \/ Tick \/ Reuse \/ Invalidate \/ Prune

Spec == Init /\ [][Next]_vars

(* No reused execution was captured at a commit other than the one production reports at reuse time. *)
NoStaleReuse == \A r \in reused: r.entry.commit = r.prodAtReuse

(* Only complete, verified, unexpired entries of the same key are reused. *)
OnlyCompleteVerifiedReuse == \A r \in reused: r.entry.complete /\ ~r.entry.tampered /\ r.entry.key = r.key /\ r.at - r.entry.created < TTL
=============================================================================
