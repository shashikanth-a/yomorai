------------------------------ MODULE Approval ------------------------------
(***************************************************************************)
(* Approval and commit consistency for one pull request.                   *)
(* Requirements: AUTHZ-001, AUTHZ-002, AUTHZ-003, AUTHZ-004, AUTHZ-007,    *)
(* AUTHZ-009, AUTHZ-010, LIFE-019.                                          *)
(* Bug = TRUE disables approval invalidation on push and the pre-execution *)
(* re-check; MC_bug.cfg must produce a counterexample.                     *)
(* PolicyBug = TRUE lets the trust policy approve a head from a fork;      *)
(* MC_bug_policy_fork.cfg must produce a counterexample.                   *)
(* PolicyPusherBug = TRUE lets the trust policy ignore the sender's        *)
(* permission; MC_bug_policy_pusher.cfg must produce a counterexample.     *)
(* PolicyReadyBug = TRUE lets the trust policy approve on an open, reopen  *)
(* or ready-for-review delivery under a maintain/admin setting;            *)
(* MC_bug_policy_ready.cfg must produce a counterexample.                  *)
(* RequestBug = TRUE lets a person's request for a review approve the head *)
(* without the approver's permission; MC_bug_request.cfg must produce a    *)
(* counterexample.                                                          *)
(*                                                                          *)
(* AUTHZ-010, LIFE-019: a person asks for a review of the current head     *)
(* (the dashboard, `/yomorai review`, a check button, GitHub's Re-run).    *)
(* With no live review (a draft's head, or the head's review finished:     *)
(* state "done" stands for every terminal state) a new review is created;  *)
(* a waiting review is kept. The request is the head's approval when the   *)
(* requester may approve; otherwise the review waits (mayWait: dashboard,  *)
(* API) or nothing happens (from GitHub). A queued or running review is    *)
(* returned unchanged, so Request is not enabled there.                    *)
(*                                                                          *)
(* AUTHZ-009: with AutoApprove, the delivery that brings a review for a    *)
(* head carries its kind, whether the head is from a fork, the author's    *)
(* permission and the sender's permission, each read live for it ("ok",    *)
(* "low" or "unreadable"). Every head also has a writer (who pushed it),   *)
(* whose permission is a fact about the head, not something read.          *)
(*   - kind "push" (synchronize): the sender is the writer, so the sender's *)
(*     read is the writer's permission, or "unreadable".                    *)
(*   - kind "open" (opened, reopened, ready_for_review): the sender is who  *)
(*     opened or flipped the pull request; the head may have been pushed    *)
(*     earlier by someone else, so the writer is independent of the sender. *)
(* Anyone who can push to a same-repository branch holds write, so under   *)
(* WriteSetting (autoApproveAuthors: write) the writer of a same-repository *)
(* head always meets the setting; under maintain or admin it may not, and   *)
(* only a push delivery may then be approved by policy.                     *)
(* A draft head gets no review (state "none") until ReadyForReview.         *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS MaxSha,       \* head SHAs are 1..MaxSha, each push moves to the next
          Users,        \* everyone who can attempt an approval
          Maintainers,  \* users whose live permission meets the minimum
          Author,       \* the PR author
          SelfApprove,  \* policy: may the author approve their own PR
          AutoApprove,  \* policy: trust.autoApproveAuthors is set (AUTHZ-009)
          WriteSetting, \* policy: the setting is write (TRUE), or maintain/admin (FALSE)
          PolicyApprover, \* model value: the approver of an approval by policy
          Bug,
          PolicyBug,
          PolicyPusherBug,
          PolicyReadyBug,
          RequestBug

ASSUME /\ Maintainers \subseteq Users
       /\ Author \in Users
       /\ PolicyApprover \notin Users
       /\ MaxSha \in Nat \ {0}

VARIABLES head,       \* current head SHA of the PR
          state,      \* state of the review for the current head ("none": a draft, no review)
          approvals,  \* set of <<sha, approver>>
          executed,   \* SHAs for which protected execution started
          everOk,     \* history: SHAs validly approved while they were head
          forkShas,   \* history: SHAs whose head branch was in a fork
          trustedShas, \* history: SHAs whose author permission, read live for them, met the setting
          senderShas, \* history: SHAs whose delivery's sender permission, read live for them, met the setting
          writerShas  \* history: SHAs whose writer (who pushed them) met the setting

vars == <<head, state, approvals, executed, everOk, forkShas, trustedShas, senderShas, writerShas>>

Shas == 1..MaxSha
Perms == {"ok", "low", "unreadable"}
Kinds == {"push", "open"}

\* The writer's permission a head may have: a same-repository head is pushed by someone with write.
WriterPerms(fork) == IF WriteSetting /\ ~fork THEN {"ok"} ELSE {"ok", "low"}
\* What reading the sender's permission may return: for a push, the sender is the writer.
SenderReads(kind, wperm) == IF kind = "push" THEN {wperm, "unreadable"} ELSE Perms

\* AUTHZ-009: whether a review created by a delivery of this kind is approved by policy.
ByPolicy(kind, fork, perm, sperm) == /\ AutoApprove
                                     /\ perm = "ok"
                                     /\ (sperm = "ok" \/ PolicyPusherBug)
                                     /\ (~fork \/ PolicyBug)
                                     /\ (kind = "push" \/ WriteSetting \/ PolicyReadyBug)

\* A review is created for head s by a delivery of this kind, and may be approved by policy at once.
CreateReview(s, kind, fork, perm, sperm) ==
    /\ trustedShas' = IF perm = "ok" THEN trustedShas \cup {s} ELSE trustedShas
    /\ senderShas' = IF sperm = "ok" THEN senderShas \cup {s} ELSE senderShas
    /\ IF ByPolicy(kind, fork, perm, sperm)
       THEN /\ state' = "queued"
            /\ approvals' = (IF Bug THEN approvals ELSE {}) \cup {<<s, PolicyApprover>>}
            /\ everOk' = everOk \cup {s}
       ELSE /\ state' = "pending_approval"
            /\ approvals' = IF Bug THEN approvals ELSE {}
            /\ everOk' = everOk

CanApprove(u) == /\ u \in Maintainers
                 /\ (u # Author \/ SelfApprove)

\* The pull request is opened with head 1, written by someone possibly other than who opens it. A draft gets no
\* review; otherwise its review may be approved by policy at once.
Init == \E fork \in BOOLEAN, draft \in BOOLEAN, perm \in Perms, sperm \in Perms :
        \E wperm \in WriterPerms(fork) :
        /\ head = 1
        /\ executed = {}
        /\ forkShas = IF fork THEN {1} ELSE {}
        /\ writerShas = IF wperm = "ok" THEN {1} ELSE {}
        /\ IF draft
           THEN /\ state = "none" /\ approvals = {} /\ everOk = {} /\ trustedShas = {} /\ senderShas = {}
           ELSE /\ trustedShas = IF perm = "ok" THEN {1} ELSE {}
                /\ senderShas = IF sperm = "ok" THEN {1} ELSE {}
                /\ IF ByPolicy("open", fork, perm, sperm)
                   THEN /\ state = "queued" /\ approvals = {<<1, PolicyApprover>>} /\ everOk = {1}
                   ELSE /\ state = "pending_approval" /\ approvals = {} /\ everOk = {}

\* A new commit, pushed by its writer (the sender): all earlier approvals invalid (AUTHZ-003). On a draft no
\* review is created; otherwise the author's and the pusher's permissions are read for the new head (AUTHZ-009).
Push == \E fork \in BOOLEAN, draft \in BOOLEAN, perm \in Perms :
        \E wperm \in WriterPerms(fork) : \E sperm \in SenderReads("push", wperm) :
        /\ head < MaxSha
        /\ head' = head + 1
        /\ forkShas' = IF fork THEN forkShas \cup {head + 1} ELSE forkShas
        /\ writerShas' = IF wperm = "ok" THEN writerShas \cup {head + 1} ELSE writerShas
        /\ IF draft
           THEN /\ state' = "none"
                /\ approvals' = IF Bug THEN approvals ELSE {}
                /\ UNCHANGED <<everOk, trustedShas, senderShas>>
           ELSE CreateReview(head + 1, "push", fork, perm, sperm)
        /\ UNCHANGED executed

\* A draft is marked ready for review (or reopened): its head gets a review, the sender being whoever clicked,
\* not necessarily who pushed the head.
ReadyForReview == \E perm \in Perms, sperm \in Perms :
        /\ state = "none"
        /\ CreateReview(head, "open", head \in forkShas, perm, sperm)
        /\ UNCHANGED <<head, executed, forkShas, writerShas>>

\* An approval names a SHA; only the current head is accepted (AUTHZ-002/004). A maintainer may approve a draft's
\* head too: that creates its review, approved.
Approve(u, s) == /\ state \in {"pending_approval", "none"}
                 /\ CanApprove(u)
                 /\ s = head
                 /\ approvals' = approvals \cup {<<s, u>>}
                 /\ everOk' = everOk \cup {s}
                 /\ state' = "queued"
                 /\ UNCHANGED <<head, executed, forkShas, trustedShas, senderShas, writerShas>>

\* AUTHZ-010, LIFE-019: a request by u for the current head. A finished review ("done") is kept as history: the new
\* review starts without its approval.
Request(u, mayWait) ==
    /\ state \in {"none", "pending_approval", "done"}
    /\ IF CanApprove(u) \/ RequestBug
       THEN /\ approvals' = (IF Bug \/ state # "done" THEN approvals ELSE {}) \cup {<<head, u>>}
            /\ everOk' = everOk \cup {head}
            /\ state' = "queued"
       ELSE /\ mayWait
            /\ approvals' = IF Bug \/ state # "done" THEN approvals ELSE {}
            /\ state' = "pending_approval"
            /\ UNCHANGED everOk
    /\ UNCHANGED <<head, executed, forkShas, trustedShas, senderShas, writerShas>>

Revoke == /\ state = "queued"
          /\ approvals' = {}
          /\ state' = "pending_approval"
          /\ UNCHANGED <<head, executed, everOk, forkShas, trustedShas, senderShas, writerShas>>

\* Authorization is re-validated immediately before execution (AUTHZ-007).
Start == /\ \/ state = "queued"
            \/ (Bug /\ state = "pending_approval" /\ approvals # {})
         /\ (Bug \/ \E a \in approvals : a[1] = head)
         /\ state' = "running"
         /\ executed' = executed \cup {head}
         /\ UNCHANGED <<head, approvals, everOk, forkShas, trustedShas, senderShas, writerShas>>

Finish == /\ state = "running"
          /\ state' = "done"
          /\ UNCHANGED <<head, approvals, executed, everOk, forkShas, trustedShas, senderShas, writerShas>>

Next == \/ Push
        \/ ReadyForReview
        \/ \E u \in Users, s \in Shas : Approve(u, s)
        \/ \E u \in Users, w \in BOOLEAN : Request(u, w)
        \/ Revoke
        \/ Start
        \/ Finish

Spec == Init /\ [][Next]_vars /\ WF_vars(Start)

-----------------------------------------------------------------------------
TypeOK == /\ head \in Shas
          /\ state \in {"none", "pending_approval", "queued", "running", "done"}
          /\ approvals \subseteq (Shas \X (Users \cup {PolicyApprover}))
          /\ executed \subseteq Shas
          /\ everOk \subseteq Shas
          /\ forkShas \subseteq Shas
          /\ trustedShas \subseteq Shas
          /\ senderShas \subseteq Shas
          /\ writerShas \subseteq Shas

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
\* delivery's sender met the setting, each read live for that head.
PolicyApprovalAuthorAndSenderTrusted ==
    \A a \in approvals : a[2] = PolicyApprover => a[1] \in trustedShas /\ a[1] \in senderShas

\* AUTHZ-009: an approval by policy implies that whoever wrote (pushed) that
\* head met the setting, whoever sent the delivery that approved it.
PolicyApprovalWriterTrusted ==
    \A a \in approvals : a[2] = PolicyApprover => a[1] \in writerShas

\* AUTHZ-009/001: no fork head ever executes without a maintainer's approval.
NoForkExecWithoutMaintainer ==
    (state = "running" /\ head \in forkShas) => \E a \in approvals : a[1] = head /\ a[2] \in Users

\* AUTHZ-010, LIFE-019: whatever created the running review (a delivery, an approval, a request or a re-run), it
\* runs on an approval of its head by someone permitted to approve, or by the trust policy.
ExecOnlyByPermittedApproval ==
    state = "running" => \E a \in approvals : a[1] = head /\ (CanApprove(a[2]) \/ (a[2] = PolicyApprover /\ AutoApprove))

\* AUTHZ-007: while running, a valid approval for the head exists.
NoExecOnStaleApproval ==
    state = "running" => \E a \in approvals : a[1] = head

\* Liveness: an approved review starts, or is sent back by a push or revoke.
ApprovedEventuallyStarts ==
    (state = "queued") ~> (state \in {"running", "pending_approval", "none"})
=============================================================================
