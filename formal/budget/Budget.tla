------------------------------- MODULE Budget -------------------------------
(***************************************************************************)
(* Budget reservation and reconciliation for one shared budget scope used  *)
(* by concurrent reviews.                                                  *)
(* Requirements: BUDGET-002, BUDGET-003, BUDGET-005.                       *)
(* Assumption: actual cost never exceeds the reserved estimated maximum.   *)
(* Bug = TRUE skips the reservation check.                                 *)
(* A browser session's reservation (BUDGET-012) is one such operation;     *)
(* its life from reservation to metering is modelled in Sessions.tla.      *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS Limit, Reviews, MaxCost, MaxOps, Bug

VARIABLES committed,  \* spend already reconciled
          reserved,   \* review -> amount currently reserved
          phase,      \* review -> "idle" | "running" | "exhausted"
          ops         \* review -> metered operations finished

vars == <<committed, reserved, phase, ops>>

RECURSIVE Sum(_)
Sum(S) == IF S = {} THEN 0
          ELSE LET r == CHOOSE x \in S : TRUE IN reserved[r] + Sum(S \ {r})

TotalReserved == Sum(Reviews)

Init == /\ committed = 0
        /\ reserved = [r \in Reviews |-> 0]
        /\ phase = [r \in Reviews |-> "idle"]
        /\ ops = [r \in Reviews |-> 0]

Fits(c) == committed + TotalReserved + c <= Limit

\* BUDGET-002: reserve the estimated maximum before the operation starts.
Reserve(r, c) == /\ phase[r] = "idle"
                 /\ ops[r] < MaxOps
                 /\ (Bug \/ Fits(c))
                 /\ reserved' = [reserved EXCEPT ![r] = c]
                 /\ phase' = [phase EXCEPT ![r] = "running"]
                 /\ UNCHANGED <<committed, ops>>

\* The reservation would not fit: the operation does not start.
Deny(r) == /\ phase[r] = "idle"
           /\ ops[r] < MaxOps
           /\ \E c \in 1..MaxCost : ~Fits(c)
           /\ phase' = [phase EXCEPT ![r] = "exhausted"]
           /\ UNCHANGED <<committed, reserved, ops>>

\* BUDGET-003: commit actual usage (0..reserved covers success, failure and
\* cancellation) and release the rest.
Settle(r, a) == /\ phase[r] = "running"
                /\ a <= reserved[r]
                /\ committed' = committed + a
                /\ reserved' = [reserved EXCEPT ![r] = 0]
                /\ phase' = [phase EXCEPT ![r] = "idle"]
                /\ ops' = [ops EXCEPT ![r] = @ + 1]

Next == \E r \in Reviews :
           \/ \E c \in 1..MaxCost : Reserve(r, c)
           \/ Deny(r)
           \/ \E a \in 0..MaxCost : Settle(r, a)

Spec == Init /\ [][Next]_vars
             /\ \A r \in Reviews : WF_vars(\E a \in 0..MaxCost : Settle(r, a))

-----------------------------------------------------------------------------
TypeOK == /\ committed \in Nat
          /\ reserved \in [Reviews -> 0..MaxCost]
          /\ phase \in [Reviews -> {"idle", "running", "exhausted"}]
          /\ ops \in [Reviews -> 0..MaxOps]

\* BUDGET-003/005: committed plus reserved never exceeds the budget.
WithinBudget == committed + TotalReserved <= Limit

\* BUDGET-002: no metered operation runs without a reservation.
NoOpWithoutReservation == \A r \in Reviews : phase[r] = "running" => reserved[r] > 0

\* Nothing stays reserved once an operation has ended.
IdleHoldsNothing == \A r \in Reviews : phase[r] # "running" => reserved[r] = 0

\* Liveness: every reservation is eventually reconciled.
ReservationsEventuallySettle ==
    \A r \in Reviews : (phase[r] = "running") ~> (phase[r] # "running")
=============================================================================
