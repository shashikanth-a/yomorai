----------------------------- MODULE Execution ------------------------------
(***************************************************************************)
(* Review execution for one pull request: duplicate and reordered webhook  *)
(* deliveries, supersession, retries, cancellation, restart and            *)
(* publication.                                                            *)
(* Requirements: LIFE-001, LIFE-002, LIFE-004..LIFE-008, LIFE-015,       *)
(* TESTGEN-005.                                                            *)
(* Publication is two-phase (LIFE-015): the verdict is published first,   *)
(* then the comment may be edited once to add visual descriptions, only   *)
(* while the review runs for the newest head, and with the same verdict.  *)
(* Test candidates are generated after the verdict, while the review      *)
(* runs (TESTGEN-005); the review ends once they were, and their outcome  *)
(* (candidates or a recorded failure) neither changes the verdict nor     *)
(* fails the review. NStages counts the stages before publication.        *)
(* Approval is abstracted away (see Approval.tla): a review is queued as   *)
(* soon as its event is accepted.                                          *)
(* Bug = TRUE removes supersession and the publication-time stale check.   *)
(* BugEditStale = TRUE lets the edit skip its own check of the review and  *)
(* head; BugEditVerdict = TRUE lets the edit carry a recomputed verdict.   *)
(* BugTestsFirst = TRUE lets test generation start before the verdict;    *)
(* BugTestsFail = TRUE lets a failed test generation fail the review.     *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS MaxSha,     \* head SHAs are 1..MaxSha
          NStages,    \* durable stages per review
          MaxRetry,   \* transient retries allowed per stage
          Bug,
          BugEditStale,
          BugEditVerdict,
          BugTestsFirst,
          BugTestsFail

VARIABLES head,     \* GitHub's current head SHA
          inbox,    \* deliveries that exist; never consumed, so each can be
                    \* delivered any number of times and in any order
          seen,     \* delivery IDs already processed
          known,    \* newest head SHA the orchestrator has accepted
          review,   \* SHA -> review state
          stage,    \* SHA -> number of completed stages
          attempts, \* SHA -> failed attempts of the current stage
          runs,     \* SHA -> number of executions started
          doneCnt,  \* SHA -> stage -> times that stage completed
          pubLog,   \* history: <<published sha, known at publication>>
          verdict,  \* SHA -> verdict published for it (0 = none yet)
          editLog,  \* history: <<edited sha, known at the edit, verdict the edit carries>>
          tests     \* SHA -> test generation: "pending" or "done" (generated or failed)

vars == <<head, inbox, seen, known, review, stage, attempts, runs, doneCnt, pubLog, verdict, editLog, tests>>
Verdicts == {1, 2}   \* two distinct conclusions

Shas == 1..MaxSha
Stages == 1..NStages
Deliveries == Shas \X {1, 2}   \* two distinct events can name the same SHA
Terminal == {"succeeded", "failed", "cancelled", "superseded"}
States == {"none", "queued", "running"} \cup Terminal

Init == /\ head = 1
        /\ inbox = {<<1, 1>>, <<1, 2>>}
        /\ seen = {}
        /\ known = 0
        /\ review = [s \in Shas |-> "none"]
        /\ stage = [s \in Shas |-> 0]
        /\ attempts = [s \in Shas |-> 0]
        /\ runs = [s \in Shas |-> 0]
        /\ doneCnt = [s \in Shas |-> [k \in Stages |-> 0]]
        /\ pubLog = {}
        /\ verdict = [s \in Shas |-> 0]
        /\ editLog = {}
        /\ tests = [s \in Shas |-> "pending"]

Push == /\ head < MaxSha
        /\ head' = head + 1
        /\ inbox' = inbox \cup {<<head + 1, 1>>, <<head + 1, 2>>}
        /\ UNCHANGED <<seen, known, review, stage, attempts, runs, doneCnt, pubLog, verdict, editLog, tests>>

\* LIFE-004: dedupe by delivery ID and by review target; ignore older SHAs.
Deliver(d) ==
    /\ d \in inbox
    /\ d \notin seen
    /\ seen' = seen \cup {d}
    /\ IF d[1] < known \/ review[d[1]] # "none"
         THEN UNCHANGED <<known, review>>
         ELSE /\ known' = d[1]
              /\ review' = [s \in Shas |->
                    IF s = d[1] THEN "queued"
                    ELSE IF ~Bug /\ s < d[1] /\ review[s] \in {"queued", "running"}
                         THEN "superseded"
                    ELSE review[s]]
    /\ UNCHANGED <<head, inbox, stage, attempts, runs, doneCnt, pubLog, verdict, editLog, tests>>

Start(s) == /\ review[s] = "queued"
            /\ review' = [review EXCEPT ![s] = "running"]
            /\ runs' = [runs EXCEPT ![s] = @ + 1]
            /\ UNCHANGED <<head, inbox, seen, known, stage, attempts, doneCnt, pubLog, verdict, editLog, tests>>

StageOk(s) == /\ review[s] = "running"
              /\ stage[s] < NStages
              /\ stage' = [stage EXCEPT ![s] = @ + 1]
              /\ attempts' = [attempts EXCEPT ![s] = 0]
              /\ doneCnt' = [doneCnt EXCEPT ![s][stage[s] + 1] = @ + 1]
              /\ UNCHANGED <<head, inbox, seen, known, review, runs, pubLog, verdict, editLog, tests>>

\* LIFE-005: bounded retry of transient failures.
StageRetry(s) == /\ review[s] = "running"
                 /\ stage[s] < NStages
                 /\ attempts[s] < MaxRetry
                 /\ attempts' = [attempts EXCEPT ![s] = @ + 1]
                 /\ UNCHANGED <<head, inbox, seen, known, review, stage, runs, doneCnt, pubLog, verdict, editLog, tests>>

StageFail(s) == /\ review[s] = "running"
                /\ stage[s] < NStages
                /\ review' = [review EXCEPT ![s] = "failed"]
                /\ UNCHANGED <<head, inbox, seen, known, stage, attempts, runs, doneCnt, pubLog, verdict, editLog, tests>>

\* LIFE-008: an orchestrator restart loses only in-flight attempt state.
Restart(s) == /\ review[s] = "running"
              /\ attempts[s] > 0
              /\ attempts' = [attempts EXCEPT ![s] = 0]
              /\ UNCHANGED <<head, inbox, seen, known, review, stage, runs, doneCnt, pubLog, verdict, editLog, tests>>

Cancel(s) == /\ review[s] \in {"queued", "running"}
             /\ review' = [review EXCEPT ![s] = "cancelled"]
             /\ UNCHANGED <<head, inbox, seen, known, stage, attempts, runs, doneCnt, pubLog, verdict, editLog, tests>>

\* LIFE-007: publish only for the newest accepted head, atomically.
\* LIFE-015: this is the verdict; it is published once (a repeat carries the
\* same verdict), and the review keeps running until its edit, its test
\* candidates (TESTGEN-005) and its end.
Publish(s) == /\ review[s] = "running"
              /\ stage[s] = NStages
              /\ (Bug \/ s = known)
              /\ \E v \in Verdicts :
                    /\ (verdict[s] = 0 \/ v = verdict[s])
                    /\ verdict' = [verdict EXCEPT ![s] = v]
              /\ pubLog' = pubLog \cup {<<s, known>>}
              /\ UNCHANGED <<head, inbox, seen, known, review, stage, attempts, runs, doneCnt, editLog, tests>>

\* LIFE-015: the one comment edit after the verdict, re-checking that the
\* review still runs for the newest head, and carrying the same verdict.
\* The review ends with Finish, once its test candidates were generated.
Edit(s) == /\ verdict[s] # 0
           /\ (BugEditStale \/ (review[s] = "running" /\ s = known))
           /\ \E w \in Verdicts :
                 /\ (BugEditVerdict \/ w = verdict[s])
                 /\ editLog' = editLog \cup {<<s, known, w>>}
           /\ UNCHANGED <<head, inbox, seen, known, review, stage, attempts, runs, doneCnt, pubLog, verdict, tests>>

\* TESTGEN-005: test candidates are generated once the verdict is out, while
\* the review runs. They succeed or fail; either way the verdict stands and
\* the review goes on to its end.
GenerateTests(s) == /\ review[s] = "running"
                    /\ tests[s] = "pending"
                    /\ IF BugTestsFirst THEN stage[s] = NStages ELSE verdict[s] # 0
                    /\ tests' = [tests EXCEPT ![s] = "done"]
                    /\ \E failed \in BOOLEAN :
                          review' = [review EXCEPT ![s] = IF failed /\ BugTestsFail THEN "failed" ELSE @]
                    /\ UNCHANGED <<head, inbox, seen, known, stage, attempts, runs, doneCnt, pubLog, verdict, editLog>>

\* The review ends after its verdict, its edit if any, and its test candidates.
Finish(s) == /\ review[s] = "running"
             /\ verdict[s] # 0
             /\ tests[s] = "done"
             /\ review' = [review EXCEPT ![s] = "succeeded"]
             /\ UNCHANGED <<head, inbox, seen, known, stage, attempts, runs, doneCnt, pubLog, verdict, editLog, tests>>

Next == \/ Push
        \/ \E d \in Deliveries : Deliver(d)
        \/ \E s \in Shas : \/ Start(s) \/ StageOk(s) \/ StageRetry(s)
                           \/ StageFail(s) \/ Restart(s) \/ Cancel(s) \/ Publish(s)
                           \/ Edit(s) \/ GenerateTests(s) \/ Finish(s)

Fairness == \A s \in Shas : WF_vars(StageOk(s)) /\ WF_vars(Publish(s)) /\ WF_vars(GenerateTests(s)) /\ WF_vars(Finish(s))

Spec == Init /\ [][Next]_vars /\ Fairness

-----------------------------------------------------------------------------
TypeOK == /\ head \in Shas
          /\ inbox \subseteq Deliveries
          /\ seen \subseteq inbox
          /\ known \in 0..MaxSha
          /\ review \in [Shas -> States]
          /\ stage \in [Shas -> 0..NStages]
          /\ attempts \in [Shas -> 0..MaxRetry]
          /\ verdict \in [Shas -> {0} \cup Verdicts]
          /\ tests \in [Shas -> {"pending", "done"}]

\* LIFE-004: one execution per review target, whatever is redelivered.
AtMostOneExecPerTarget == \A s \in Shas : runs[s] <= 1

\* LIFE-008: a completed stage is never executed again.
CompletedStageNotReRun == \A s \in Shas, k \in Stages : doneCnt[s][k] <= 1

\* LIFE-007: nothing is published for a SHA that was not the newest accepted.
NoPublishWhenStale == \A p \in pubLog : p[1] = p[2]

\* LIFE-015: an edit happens only for the newest accepted head.
EditNotStale == \A e \in editLog : e[1] = e[2]

\* LIFE-015: an edit never changes the published verdict.
EditKeepsVerdict == \A e \in editLog : e[3] = verdict[e[1]]

\* LIFE-015: a published verdict is never replaced by another.
VerdictIsFinal ==
    [][\A s \in Shas : verdict[s] # 0 => verdict'[s] = verdict[s]]_vars

\* TESTGEN-005: test candidates are generated only after the verdict is out.
TestsAfterVerdict == \A s \in Shas : tests[s] = "done" => verdict[s] # 0

\* TESTGEN-005: a published verdict stands: the review never ends as failed.
VerdictStands == \A s \in Shas : verdict[s] # 0 => review[s] # "failed"

\* TESTGEN-005: a review ends successfully only after its test candidates.
FinishedAfterTests == \A s \in Shas : review[s] = "succeeded" => tests[s] = "done"

\* LIFE-001/004: at most one live review at a time.
AtMostOneLive ==
    Cardinality({s \in Shas : review[s] \in {"queued", "running"}}) <= 1

\* LIFE-002: terminal states are final.
TerminalIsFinal ==
    [][\A s \in Shas : review[s] \in Terminal => review'[s] = review[s]]_vars

\* LIFE-006: no stage progresses after cancellation or supersession.
NoStageAfterCancel ==
    [][\A s \in Shas : review[s] \in {"cancelled", "superseded"}
                          => stage'[s] = stage[s]]_vars

\* Liveness: a running review reaches a terminal state.
RunningEventuallyTerminal ==
    \A s \in Shas : (review[s] = "running") ~> (review[s] \in Terminal)
=============================================================================
