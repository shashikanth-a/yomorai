---------------------------- MODULE IntentLink ----------------------------
(***************************************************************************)
(* Intent links of two differences of one scenario: a CAUSE (an added     *)
(* element) and a MOVED difference derived from it: a layout shift, or an  *)
(* aggregate DOM count of elements removed and added (derivedKind).        *)
(* Requirements: CLASS-017, CLASS-018, CLASS-019, CLASS-020, CLASS-021.    *)
(*                                                                         *)
(* Deterministic links come first: an element's text verbatim in the       *)
(* author's intent (text), and a displacement equal to the height of an    *)
(* intended element it contains or follows (consequence), or a DOM count  *)
(* every counted element of which is the intended element or lies inside  *)
(* it (aggregate, CLASS-021). Only what is                                 *)
(* still unlinked goes to the linker model, in at most one call, and only  *)
(* when the budget covers it; a skipped call is an evidence gap. A model   *)
(* proposal is untrusted: the model may propose anything for any open      *)
(* difference, with a quote that is or is not in the cited item and an     *)
(* element that is or is not in the difference. It links only when code   *)
(* verified both, the pull request is not from a fork (whose author wrote  *)
(* the description the linker read), and the cited item is relevant to the *)
(* element (they share a content word). A model link stands for its own   *)
(* difference only: it never seeds a consequence. A description can       *)
(* instruct the model, so a real quote and a real element prove nothing.   *)
(* With production's commit unknown, a difference nothing                  *)
(* in the pull request reaches or names is inconclusive (drift).           *)
(* The gate then decides the cause, and the moved element after it.        *)
(* A scenario is linked as soon as its classification is in; when that    *)
(* classification is withdrawn afterwards (the classifier turned out      *)
(* unavailable), differences the one call was not about may be open: they *)
(* are an evidence gap, never asked about in a second call.               *)
(*                                                                         *)
(* All combinations of facts are explored through the initial states.      *)
(*                                                                         *)
(* Planted bugs (each switched on by its own configuration):               *)
(*  Bug            a model proposal links without its quote and element    *)
(*                 being verified.                                         *)
(*  BugConsequence any displacement of an element after an intended one    *)
(*                 is its consequence, whatever its size.                  *)
(*  BugFailure     a link excuses a deterministic failure.                 *)
(*  BugBudget      the linker is called when the budget cannot cover it.   *)
(*  BugDrift       production drift is ignored: an untouched element's    *)
(*                 difference is blamed on the pull request.               *)
(*  BugInjection   a verified proposal links on a fork's pull request, or  *)
(*                 to an item unrelated to the element (CLASS-020).        *)
(*  BugSeed        a model link seeds a consequence (CLASS-018).           *)
(*  BugAggregate   a DOM count next to an intended element is its          *)
(*                 aggregate, whatever elements it counts (CLASS-021).     *)
(*  BugRelink      a scenario whose classification was withdrawn after its *)
(*                 call is linked again in a second call (CLASS-020).      *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS Bug, BugConsequence, BugFailure, BugBudget, BugDrift, BugInjection, BugSeed, BugAggregate, BugRelink

D == {"cause", "moved"}
Proposals == {"none", "bad_quote", "bad_element", "verified"}
Labels == {"intended_change", "confirmed_regression", "unintended_change", "inconclusive"}
Vias == {"none", "text", "consequence", "aggregate", "model"}
\* What the derived difference is: a layout shift (CLASS-018) or an aggregate DOM count (CLASS-021).
Kinds == {"shift", "count"}

VARIABLES complete,   \* [D -> BOOLEAN] comparable evidence in both environments
          detFail,    \* [D -> BOOLEAN] a deterministic failure was observed
          textLink,   \* [D -> BOOLEAN] its text is verbatim in an admissible item's author text
          touched,    \* [D -> BOOLEAN] a changed file reaches it, or an intent item names it
          unknownProd,\* production's commit is unknown
          follows,    \* the moved element contains or follows the cause
          heightMatch,\* the displacement equals the cause's height within 2 px
          derivedKind,\* Kinds: what the MOVED difference is
          covered,    \* every element the count counts is recorded and is (inside) the intended cause
          budget,     \* the review budget covers one linker call
          fork,       \* the pull request's head is in a fork
          relevant,   \* [D -> BOOLEAN] the item a proposal cites shares a content word with the element
          withdrawn,  \* the classification the call was chosen on was withdrawn after it (model_unavailable)
          phase,      \* "link", "decide", "done"
          calls,      \* linker calls made
          gap,        \* an evidence gap records a skipped linker call
          proposal,   \* [D -> Proposals] what the model proposed, and what code found
          label,      \* [D -> Labels \cup {"none"}]
          via         \* [D -> Vias] the link that made it intended

vars == <<complete, detFail, textLink, touched, unknownProd, follows, heightMatch, derivedKind, covered, budget, fork, relevant, withdrawn, phase, calls, gap, proposal, label, via>>

Init == /\ complete \in [D -> BOOLEAN]
        /\ detFail \in [D -> BOOLEAN]
        /\ textLink \in [D -> BOOLEAN]
        /\ touched \in [D -> BOOLEAN]
        /\ unknownProd \in BOOLEAN
        /\ follows \in BOOLEAN
        /\ heightMatch \in BOOLEAN
        /\ derivedKind \in Kinds
        /\ covered \in BOOLEAN
        /\ budget \in BOOLEAN
        /\ fork \in BOOLEAN
        /\ relevant \in [D -> BOOLEAN]
        /\ withdrawn \in BOOLEAN
        /\ phase = "link"
        /\ calls = 0
        /\ gap = FALSE
        /\ proposal = [d \in D |-> "none"]
        /\ label = [d \in D |-> "none"]
        /\ via = [d \in D |-> "none"]

\* A link applies to a difference with complete evidence and, unless the bug
\* is planted, never to a deterministic failure (CLASS-013 keeps those).
Linkable(d) == complete[d] /\ (BugFailure \/ ~detFail[d])

\* CLASS-020: a proposal counts only when code found its quote in the item and its element in the difference,
\* the pull request is not from a fork, and the cited item is relevant to the element.
Verified(d) == /\ IF Bug THEN proposal[d] # "none" ELSE proposal[d] = "verified"
               /\ (BugInjection \/ (~fork /\ relevant[d]))

\* CLASS-018: the moved element is the cause's consequence when the cause is intended.
Consequence(causeIntended) == causeIntended /\ derivedKind = "shift" /\ follows /\ (BugConsequence \/ heightMatch)

\* CLASS-021: the DOM count is the cause's aggregate when the cause is intended and it counts nothing else.
Aggregate(causeIntended) == causeIntended /\ derivedKind = "count" /\ (BugAggregate \/ covered)

\* Either way the MOVED difference derives from the cause.
Derived(causeIntended) == Consequence(causeIntended) \/ Aggregate(causeIntended)

\* Before the linker: what the deterministic steps already link.
DetLinked(d) == Linkable(d) /\ (textLink[d] \/ (d = "moved" /\ Derived(Linkable("cause") /\ textLink["cause"])))

\* CLASS-020: what the linker may be asked about: still unlinked, complete, not a failure.
Open(d) == complete[d] /\ ~detFail[d] /\ ~DetLinked(d)

\* CLASS-019: production may have drifted, and nothing in the pull request reaches or names the element.
Drift(d) == ~BugDrift /\ unknownProd /\ ~touched[d] /\ ~detFail[d]

\* One call for the scenario's open differences, only within budget; otherwise a gap. When the classification it was
\* chosen on is withdrawn after the call, the scenario is linked again on the same answer, and what it was not about
\* is a gap (BugRelink: a second call is made instead).
Link == /\ phase = "link"
        /\ IF \E d \in D : Open(d)
           THEN IF budget \/ BugBudget
                THEN /\ calls' = IF withdrawn /\ BugRelink THEN calls + 2 ELSE calls + 1
                     /\ \E p \in [D -> Proposals] :
                          /\ \A d \in D : ~Open(d) => p[d] = "none"
                          /\ proposal' = p
                     /\ gap' = (withdrawn /\ ~BugRelink)
                ELSE /\ gap' = TRUE
                     /\ UNCHANGED <<calls, proposal>>
           ELSE UNCHANGED <<calls, gap, proposal>>
        /\ phase' = "decide"
        /\ UNCHANGED <<complete, detFail, textLink, touched, unknownProd, follows, heightMatch, derivedKind, covered, budget, fork, relevant, withdrawn, label, via>>

\* The link of a difference, by preference: text, then consequence or aggregate, then a verified model proposal.
ViaOf(d, causeIntended) ==
    IF ~Linkable(d) THEN "none"
    ELSE IF textLink[d] THEN "text"
    ELSE IF d = "moved" /\ Consequence(causeIntended) THEN "consequence"
    ELSE IF d = "moved" /\ Aggregate(causeIntended) THEN "aggregate"
    ELSE IF Verified(d) THEN "model"
    ELSE "none"

\* The gate (classification.ts `decide`) restricted to what links change. Without a link or
\* drift, the classifier's "unintended" stands (the worst case for drift).
LabelOf(d, v) ==
    IF ~complete[d] THEN "inconclusive"
    ELSE IF detFail[d] /\ ~BugFailure THEN "confirmed_regression"
    ELSE IF v # "none" THEN "intended_change"
    ELSE IF detFail[d] THEN "confirmed_regression"
    ELSE IF Drift(d) THEN "inconclusive"
    ELSE "unintended_change"

Decide == /\ phase = "decide"
          /\ LET vc == ViaOf("cause", FALSE)
                 lc == LabelOf("cause", vc)
                 \* CLASS-018, CLASS-021: only an intended change not decided through a model link seeds a
                 \* consequence or an aggregate.
                 vm == ViaOf("moved", lc = "intended_change" /\ (BugSeed \/ vc # "model"))
                 lm == LabelOf("moved", vm)
             IN /\ via' = [via EXCEPT !["cause"] = vc, !["moved"] = vm]
                /\ label' = [label EXCEPT !["cause"] = lc, !["moved"] = lm]
          /\ phase' = "done"
          /\ UNCHANGED <<complete, detFail, textLink, touched, unknownProd, follows, heightMatch, derivedKind, covered, budget, fork, relevant, withdrawn, calls, gap, proposal>>

Next == Link \/ Decide

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
TypeOK == /\ phase \in {"link", "decide", "done"}
          /\ calls \in 0..2
          /\ proposal \in [D -> Proposals]
          /\ label \in [D -> Labels \cup {"none"}]
          /\ via \in [D -> Vias]

\* CLASS-020: a model proposal alone never decides; a model link was verified.
ModelLinkVerified == \A d \in D : via[d] = "model" => proposal[d] = "verified"

\* CLASS-020: a model link exists only for a same-repository pull request and an item relevant to the element.
ModelLinkSameRepoRelevant == \A d \in D : via[d] = "model" => ~fork /\ relevant[d]

\* CLASS-017, CLASS-018, CLASS-020: an intended change rests on a link.
IntendedHasLink == \A d \in D : label[d] = "intended_change" => via[d] # "none"

\* CLASS-018: a consequence needs an intended cause it contains or follows, and a matching height.
ConsequenceNeedsIntendedCause ==
    via["moved"] = "consequence" => label["cause"] = "intended_change" /\ derivedKind = "shift" /\ follows /\ heightMatch

\* CLASS-021: an aggregate needs an intended cause and counts only elements that are (inside) it.
AggregateNeedsIntendedElements ==
    via["moved"] = "aggregate" => label["cause"] = "intended_change" /\ derivedKind = "count" /\ covered

\* CLASS-018: a consequence is never seeded by a model link.
ConsequenceNotFromModelLink == via["moved"] \in {"consequence", "aggregate"} => via["cause"] # "model"

\* CLASS-013: no link excuses a deterministic failure.
NoLinkForFailure == \A d \in D : detFail[d] => label[d] # "intended_change"

\* CLASS-020: the linker is called at most once, only within budget, and only about open differences.
CallNeedsBudget == calls > 0 => budget
AtMostOneCall == calls <= 1
ProposalsOnlyForOpen == \A d \in D : proposal[d] # "none" => Open(d)

\* CLASS-020: differences a scenario's one call was not about, after its classification was withdrawn, are a gap.
WithdrawnIsGap == (phase # "link" /\ withdrawn /\ calls > 0) => gap

\* CLASS-020: a call the budget could not cover is recorded as an evidence gap.
SkippedCallIsGap == (phase # "link" /\ ~budget /\ \E d \in D : Open(d)) => gap

\* CLASS-019: a difference production drift may explain is not blamed on the pull request.
DriftNotBlamed == \A d \in D : (unknownProd /\ ~touched[d] /\ ~detFail[d]) => label[d] # "unintended_change"

\* CLASS-004: missing evidence never becomes a negative finding.
MissingEvidenceNotNegative == \A d \in D : ~complete[d] => label[d] \in {"none", "inconclusive"}

\* Labels are decided once.
LabelIsFinal == [][\A d \in D : label[d] # "none" => label'[d] = label[d]]_vars
=============================================================================
