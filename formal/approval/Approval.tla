------------------------------ MODULE Approval ------------------------------
(***************************************************************************)
(* Approval and commit consistency for one pull request.                   *)
(* Requirements: AUTHZ-001, AUTHZ-002, AUTHZ-003, AUTHZ-004, AUTHZ-007,    *)
(* AUTHZ-009.                                                               *)
(* Bug = TRUE disables approval invalidation on push and the pre-execution *)
(* re-check; MC_bug.cfg must produce a counterexample.                     *)
(* PolicyBug = TRUE lets the trust policy approve a head from a fork;      *)
(* MC_bug_policy_fork.cfg must produce a counterexample.                   *)
(* PolicyPusherBug = TRUE lets the trust policy ignore who pushed the head;*)
(* MC_bug_policy_pusher.cfg must produce a counterexample.                 *)
(*                                                                          *)
(* AUTHZ-009: with AutoApprove, the delivery that brings a head (the PR is *)
(* opened, or a push) carries whether the head is from a fork, the         *)
(* author's permission and the sender's (the pusher's) permission, each    *)
(* read live for it ("ok", "low" or "unreadable"). A same-repository head  *)
(* with both "ok" is approved by policy in the same atomic step, bound to  *)
(* that SHA; the approver is the model value PolicyApprover. Anyone with   *)
(* write access may push to the author's branch, so the author's           *)
(* permission alone says nothing about who wrote the new head.             *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS MaxSha,       \* head SHAs are 1..MaxSha, each push moves to the next
          Users,        \* everyone who can attempt an approval
          Maintainers,  \* users whose live permission meets the minimum
          Author,       \* the PR author
          SelfApprove,  \* policy: may the author approve their own PR
          AutoApprove,  \* policy: trust.autoApproveAuthors is set (AUTHZ-009)
          PolicyApprover, \* model value: the approver of an approval by policy
          Bug,
          PolicyBug,
          PolicyPusherBug

ASSUME /\ Maintainers \subseteq Users
       /\ Author \in Users
       /\ PolicyApprover \notin Users
       /\ MaxSha \in Nat \ {0}

VARIABLES head,       \* current head SHA of the PR
          state,      \* state of the review for the current head
          approvals,  \* set of <<sha, approver>>
          executed,   \* SHAs for which protected execution started
          everOk,     \* history: SHAs validly approved while they were head
          forkShas,   \* history: SHAs whose head branch was in a fork
          trustedShas, \* history: SHAs whose author permission, read live for them, met the setting
          pusherShas  \* history: SHAs whose sender (pusher) permission, read live for them, met the setting

vars == <<head, state, approvals, executed, everOk, forkShas, trustedShas, pusherShas>>

Shas == 1..MaxSha
Perms == {"ok", "low", "unreadable"}

\* AUTHZ-009: whether the delivery of head s (fork or not, author's and pusher's permissions read) is approved by policy.
ByPolicy(fork, perm, pperm) == /\ AutoApprove
                               /\ perm = "ok"
                               /\ (pperm = "ok" \/ PolicyPusherBug)
                               /\ (~fork \/ PolicyBug)

\* The effect of a new head s on approvals and state, given its delivery.
NewHead(s, fork, perm, pperm) ==
    /\ head' = s
    /\ forkShas' = IF fork THEN forkShas \cup {s} ELSE forkShas
    /\ trustedShas' = IF perm = "ok" THEN trustedShas \cup {s} ELSE trustedShas
    /\ pusherShas' = IF pperm = "ok" THEN pusherShas \cup {s} ELSE pusherShas
    /\ IF ByPolicy(fork, perm, pperm)
       THEN /\ state' = "queued"
            /\ approvals' = (IF Bug THEN approvals ELSE {}) \cup {<<s, PolicyApprover>>}
            /\ everOk' = everOk \cup {s}
       ELSE /\ state' = "pending_approval"
            /\ approvals' = IF Bug THEN approvals ELSE {}
            /\ everOk' = everOk

CanApprove(u) == /\ u \in Maintainers
                 /\ (u # Author \/ SelfApprove)

\* The pull request is opened with head 1 (possibly approved by policy at once).
Init == \E fork \in BOOLEAN, perm \in Perms, pperm \in Perms :
        /\ head = 1
        /\ executed = {}
        /\ forkShas = IF fork THEN {1} ELSE {}
        /\ trustedShas = IF perm = "ok" THEN {1} ELSE {}
        /\ pusherShas = IF pperm = "ok" THEN {1} ELSE {}
        /\ IF ByPolicy(fork, perm, pperm)
           THEN /\ state = "queued" /\ approvals = {<<1, PolicyApprover>>} /\ everOk = {1}
           ELSE /\ state = "pending_approval" /\ approvals = {} /\ everOk = {}

\* A new commit: new review, all earlier approvals invalid (AUTHZ-003); the
\* author's and the pusher's permissions are read for the new head (AUTHZ-009).
Push == \E fork \in BOOLEAN, perm \in Perms, pperm \in Perms :
        /\ head < MaxSha
        /\ NewHead(head + 1, fork, perm, pperm)
        /\ UNCHANGED executed

\* An approval names a SHA; only the current head is accepted (AUTHZ-002/004).
Approve(u, s) == /\ state = "pending_approval"
                 /\ CanApprove(u)
                 /\ s = head
                 /\ approvals' = approvals \cup {<<s, u>>}
                 /\ everOk' = everOk \cup {s}
                 /\ state' = "queued"
                 /\ UNCHANGED <<head, executed, forkShas, trustedShas, pusherShas>>

Revoke == /\ state = "queued"
          /\ approvals' = {}
          /\ state' = "pending_approval"
          /\ UNCHANGED <<head, executed, everOk, forkShas, trustedShas, pusherShas>>

\* Authorization is re-validated immediately before execution (AUTHZ-007).
Start == /\ \/ state = "queued"
            \/ (Bug /\ state = "pending_approval" /\ approvals # {})
         /\ (Bug \/ \E a \in approvals : a[1] = head)
         /\ state' = "running"
         /\ executed' = executed \cup {head}
         /\ UNCHANGED <<head, approvals, everOk, forkShas, trustedShas, pusherShas>>

Finish == /\ state = "running"
          /\ state' = "done"
          /\ UNCHANGED <<head, approvals, executed, everOk, forkShas, trustedShas, pusherShas>>

Next == \/ Push
        \/ \E u \in Users, s \in Shas : Approve(u, s)
        \/ Revoke
        \/ Start
        \/ Finish

Spec == Init /\ [][Next]_vars /\ WF_vars(Start)

-----------------------------------------------------------------------------
TypeOK == /\ head \in Shas
          /\ state \in {"pending_approval", "queued", "running", "done"}
          /\ approvals \subseteq (Shas \X (Users \cup {PolicyApprover}))
          /\ executed \subseteq Shas
          /\ everOk \subseteq Shas
          /\ forkShas \subseteq Shas
          /\ trustedShas \subseteq Shas
          /\ pusherShas \subseteq Shas

\* AUTHZ-001/002: execution only ever starts on a SHA that was approved.
ExecImpliesApprovedSha == executed \subseteq everOk

\* AUTHZ-003: no approval for a SHA other than the current head survives.
ApprovalsOnlyForHead == \A a \in approvals : a[1] = head

\* AUTHZ-004: every live approval comes from a permitted approver, or from
\* the trust policy (AUTHZ-009).
ApproverHadPermission == \A a \in approvals : CanApprove(a[2]) \/ (a[2] = PolicyApprover /\ AutoApprove)

\* AUTHZ-009: an approval by policy is only ever for a same-repository head
\* whose author's live permission, read for that head, met the setting.
PolicyApprovalOnlyTrustedSameRepo ==
    \A a \in approvals : a[2] = PolicyApprover =>
        /\ AutoApprove
        /\ a[1] \notin forkShas
        /\ a[1] \in trustedShas

\* AUTHZ-009: an approval by policy implies that both the author and the
\* person who pushed that head (the delivery's sender) met the setting, each
\* read live for that head.
PolicyApprovalAuthorAndPusherTrusted ==
    \A a \in approvals : a[2] = PolicyApprover => a[1] \in trustedShas /\ a[1] \in pusherShas

\* AUTHZ-009/001: no fork head ever executes without a maintainer's approval.
NoForkExecWithoutMaintainer ==
    (state = "running" /\ head \in forkShas) => \E a \in approvals : a[1] = head /\ a[2] \in Users

\* AUTHZ-007: while running, a valid approval for the head exists.
NoExecOnStaleApproval ==
    state = "running" => \E a \in approvals : a[1] = head

\* Liveness: an approved review starts, or is sent back by a push or revoke.
ApprovedEventuallyStarts ==
    (state = "queued") ~> (state \in {"running", "pending_approval"})
=============================================================================
