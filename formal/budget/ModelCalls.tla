------------------------------ MODULE ModelCalls ------------------------------
(***************************************************************************)
(* The classification stage's model calls against one review budget:      *)
(* classification batches, at most Bound in flight, and the optional      *)
(* intent-link calls, one per scenario, each of which may start as soon   *)
(* as a batch has answered (its scenario's classification is in).          *)
(* Requirements: BUDGET-002, BUDGET-003, MODEL-007, CLASS-020.             *)
(*                                                                         *)
(* Every call reserves its estimated maximum before it is made and is not  *)
(* made when the reservation does not fit (Budget.tla); a refused batch    *)
(* leaves its differences unassessed, a refused link is an evidence gap.   *)
(* Classification comes first: a link reserves only once every batch has   *)
(* made its reservation, so no batch is refused because a link holds, or  *)
(* has spent, budget, whichever model answers first.                      *)
(*                                                                         *)
(* Bug = TRUE: a link reserves as soon as its scenario is classified.     *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS Batches, Links, Bound, Limit, Cost, Bug

VARIABLES bst,       \* batch -> "waiting" | "running" | "refused" | "done"
          lst,       \* link  -> "idle" | "ready" | "running" | "refused" | "done"
          held,      \* call -> amount reserved now
          committed, \* spend settled
          linkEver,  \* history: a link has reserved
          late       \* history: a batch reserved, or was refused, after a link had reserved

vars == <<bst, lst, held, committed, linkEver, late>>

Calls == Batches \cup Links

RECURSIVE Sum(_)
Sum(S) == IF S = {} THEN 0 ELSE LET c == CHOOSE x \in S : TRUE IN held[c] + Sum(S \ {c})

Fits == committed + Sum(Calls) + Cost <= Limit

InFlight == Cardinality({b \in Batches : bst[b] = "running"})

\* Every batch has made its reservation (or was refused it): the classification no longer reserves.
BatchesReserved == \A b \in Batches : bst[b] # "waiting"

Init == /\ bst = [b \in Batches |-> "waiting"]
        /\ lst = [l \in Links |-> "idle"]
        /\ held = [c \in Calls |-> 0]
        /\ committed = 0
        /\ linkEver = FALSE
        /\ late = FALSE

\* MODEL-007: a batch starts when a lane is free; BUDGET-002: reserved first, or not made.
StartBatch(b) == /\ bst[b] = "waiting"
                 /\ InFlight < Bound
                 /\ IF Fits
                      THEN /\ bst' = [bst EXCEPT ![b] = "running"]
                           /\ held' = [held EXCEPT ![b] = Cost]
                      ELSE /\ bst' = [bst EXCEPT ![b] = "refused"]
                           /\ UNCHANGED held
                 /\ late' = (late \/ linkEver)
                 /\ UNCHANGED <<lst, committed, linkEver>>

\* BUDGET-003: what it used is committed (0..Cost), the rest released. Its scenarios are classified.
EndBatch(b) == /\ bst[b] = "running"
               /\ \E a \in 0..Cost : committed' = committed + a
               /\ bst' = [bst EXCEPT ![b] = "done"]
               /\ held' = [held EXCEPT ![b] = 0]
               /\ UNCHANGED <<lst, linkEver, late>>

\* A scenario is classified once a batch has answered (abstractly: any batch); its link may start.
Ready(l) == /\ lst[l] = "idle"
            /\ \E b \in Batches : bst[b] \in {"done", "refused"}
            /\ lst' = [lst EXCEPT ![l] = "ready"]
            /\ UNCHANGED <<bst, held, committed, linkEver, late>>

\* CLASS-020, BUDGET-002: a link reserves once every batch has reserved; refused, it is an evidence gap.
StartLink(l) == /\ lst[l] = "ready"
                /\ (Bug \/ BatchesReserved)
                /\ IF Fits
                     THEN /\ lst' = [lst EXCEPT ![l] = "running"]
                          /\ held' = [held EXCEPT ![l] = Cost]
                          /\ linkEver' = TRUE
                     ELSE /\ lst' = [lst EXCEPT ![l] = "refused"]
                          /\ UNCHANGED <<held, linkEver>>
                /\ UNCHANGED <<bst, committed, late>>

EndLink(l) == /\ lst[l] = "running"
              /\ \E a \in 0..Cost : committed' = committed + a
              /\ lst' = [lst EXCEPT ![l] = "done"]
              /\ held' = [held EXCEPT ![l] = 0]
              /\ UNCHANGED <<bst, linkEver, late>>

Next == \/ \E b \in Batches : StartBatch(b) \/ EndBatch(b)
        \/ \E l \in Links : Ready(l) \/ StartLink(l) \/ EndLink(l)

Spec == Init /\ [][Next]_vars
             /\ \A b \in Batches : WF_vars(StartBatch(b)) /\ WF_vars(EndBatch(b))
             /\ \A l \in Links : WF_vars(Ready(l)) /\ WF_vars(StartLink(l)) /\ WF_vars(EndLink(l))

-----------------------------------------------------------------------------
TypeOK == /\ bst \in [Batches -> {"waiting", "running", "refused", "done"}]
          /\ lst \in [Links -> {"idle", "ready", "running", "refused", "done"}]
          /\ held \in [Calls -> 0..Cost]
          /\ committed \in Nat

\* BUDGET-002, BUDGET-003: committed plus reserved never exceeds the budget.
WithinBudget == committed + Sum(Calls) <= Limit

\* MODEL-007: never more batches in flight than the bound.
BoundRespected == InFlight <= Bound

\* BUDGET-002, CLASS-020: no batch reserves (or is refused) after a link has reserved, so no batch is refused
\* because of a link.
ClassifyBeforeLinks == ~late

\* Liveness: every batch and every link that became ready is eventually made or refused.
EveryCallDecided == /\ \A b \in Batches : <>(bst[b] \in {"refused", "done"})
                    /\ \A l \in Links : (lst[l] = "ready") ~> (lst[l] \in {"refused", "done"})
=============================================================================
