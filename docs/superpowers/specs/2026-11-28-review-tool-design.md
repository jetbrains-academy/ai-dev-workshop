# A review tool that ends the final review

Date: 2026-11-28. Status: revised after the user's review; awaiting approval of this revision.

## Intent and why

When Pi finishes the last task of an approved plan, the final review should take about a minute and end by
itself. Today it is the slowest and least reliable part of execution:

- In 25 full runs on 2026-11-28 the review stage took a quarter of execution time. In 6 of the 23 runs that
  reached a review it filled the context, compacted, and started over (about 140 seconds each).
- In a PyCharm session the same day it took 382 of 537 execution seconds. Mellum read the diff five times and
  `code-reviewer.md` seven times, tried to write the review into the diff file and then into the plan, and
  ended with a JSON block instead of a review.

The cause is the hand-off. The extension points Mellum at `code-reviewer.md`, a 6,400-character template
addressed to a reviewer subagent that Mellum cannot dispatch. Nothing says what a finished review looks like,
and the extension cannot tell when one exists.

What has worked with Mellum is an exact next command at the end of a tool result (followed 111 of 114 times)
and a form to fill in (`save_design`, `save_plan`). This design uses both.

## Goals

- The review is a chain of steps, each named by the result of the step before: commit what is left, build the
  package, read the diff, call `save_review`.
- `save_review` is the defined end of the review. Its result tells Pi to report and stop.
- A saved verdict covers one commit, names it, and was given with that commit's whole diff in the request.
- After a compaction, Pi is told only the first step that is not done yet.
- Findings are reported to the user. Nothing is fixed.

## Non-goals

- No fix pass. The skill's sorting of findings into a fix pass is left out, on the user's decision.
- No check of the roadmap's acceptance bullets. The user's own check stays the acceptance check.
- No path for a harness that has a subagent tool. This is the self-review path only.
- The finish prompt does not require a saved review. It runs its checks as it does now.
- The review is not reopened when the user asks for a change after it. The stored verdict keeps naming the
  commit it covered; the finish prompt's checks are what cover the change.
- Nothing stops Pi from calling more tools after `save_review`, and a repeated read of the diff is not stubbed.
  Add either only if runs show a need.
- A review package built from the wrong base (Mellum swapped the given base for its own in 3 of 25 runs) is
  not addressed.

## Anti-goals

- Text in the extension or the tool that names this project, its stack, Phase 4, or what a correct
  implementation contains. The tool must work unchanged for any plan.
- The extension writing or grading the review. Mellum reads the diff and gives the verdict.
- A review stage that is slower than today's in the ordinary case.

## Constraints

- It is wired from `pi-extensions/plan-approval.ts`, with the review's own logic in a module beside it
  (that file is already 725 lines). Test-first, with Pi integration tests in
  `tests/pi/plan-approval.integration.test.mjs`. Project details stay in `.pi/project.json`.
- The Superpowers package is pinned and not edited. Its skill text is adapted in the request, as
  `adaptExecutingPlans` already does.
- The user's prompts do not change. Everything that leads Pi to the tool comes from the extension.
- Every request counts against a 60K window. The tool's description and schema should stay near 150 tokens.
- State that must survive a compaction or a deleted workspace is kept in the session entry (`plan-approval`),
  as task progress is.
- Mellum's tool-call JSON sometimes breaks on long text. The tool's fields are short.

## Approaches

1. **A review tool (chosen).** `save_review` takes a verdict and short findings, records them, and tells Pi to
   report and stop. Step lines lead to it and the compaction summary resumes from the first unfinished step.
   Largest build; the demo no longer shows Superpowers' reviewer text.
2. **Step lines only.** The same step lines, ending with "write the review in your reply and stop", plus a stub
   for repeated reads. Smaller and keeps the template, but the review still ends in free-form prose, which is
   where the PyCharm session went wrong, and the extension still cannot see the end.
3. **The extension hands over everything.** The extension runs `review-package` itself and returns the diff
   with instructions; Mellum replies in one turn. Fastest, but the audience no longer sees Mellum do the review
   steps and the extension does more of Mellum's work.

The user chose the first: it gives the review an end the extension can see, and it uses the two things that
have worked with Mellum.

## Design

### What triggers the tool

No prompt changes. Three things lead Pi to `save_review`, all from the extension:

- The tool is in the tool list for the whole execution stage.
- Each tool result in the chain below ends with the next step; the last one says to call `save_review`.
- The adapted skill text names the tool where it used to name `code-reviewer.md`.

### The tool

`save_review`, registered beside `save_design` and `save_plan`, shown to the model only.

| Field | Type | Meaning |
|---|---|---|
| `verdict` | one of `ready`, `ready with fixes`, `not ready` | the review's conclusion |
| `summary` | string | one or two sentences on why |
| `findings` | array of strings, may be empty | one line each: `file:line`, what is wrong, why it matters |

Description, in substance: "Record the final review of the plan's changes and end the review. Give a verdict,
a one- or two-sentence summary, and one line per finding. Findings are reported, not fixed."

A call is accepted only when all of these hold. Each refusal names the one next step and its command, in the
words of the step lines below.

| Condition | Next step when it fails |
|---|---|
| A plan is approved and every task is recorded | the next task's command |
| No implementation file is uncommitted | the commit line |
| A package was built at the current HEAD and its diff file exists | the `review-package` command |
| That diff has been read to its last line, and the read is still in the request | the `read` line, from the first unread line |

When accepted, it:

1. Appends to the plan's ledger (`.superpowers/sdd/<workspace>/progress.md`, found the way `readLedger`
   finds it): `Final review: self-review (no subagent tool): <verdict> at <short commit>`, then one line per
   finding, `Final: finding (reported, not fixed): <text>`. If no ledger is found it skips this and still
   succeeds.
2. Stores the review in the session entry, with the commit it covers.
3. Returns the review as short Markdown (verdict, commit, summary, findings), followed by: "Report this review
   to the user as it stands and stop for human verification. Do not fix the findings. The user's finish prompt
   runs the checks and marks the phase done."

The same conditions apply to every call, first or later. A later call replaces the stored review and appends a
new set of ledger lines. Nothing asks for a later call; after a user-requested fix moves HEAD, the stored
verdict still names the commit it covered, and a new call would first have to rebuild and read the package.

The tool is active for the whole execution stage, so the tool list (the start of every request) does not
change part-way through a run.

### The step lines

The approved plan's session entry gains a review record: the diff path, the HEAD the package was built at,
how far the diff has been read, the saved review with its commit, and whether it has been reported.

1. **Last task recorded** (existing result), after "Every task in the plan is recorded…". Each result ends
   with one command, because Mellum follows the last one it is given:
   - Implementation files uncommitted: the existing "Not committed yet" sentence, ending "Next: commit them
     with `git add <files>` and then `git commit`." The review command is not given yet.
   - Nothing uncommitted: "Next: the final review. Run `<review-package command>` from the project root."
2. **A `git commit` result** while every task is recorded and no package exists for the current HEAD. If
   implementation files are still uncommitted, repeat the commit line; otherwise append the review line from
   step 1. (In one run of 25 Mellum saw the commit sentence, ran `review-package` instead, and the phase was
   not marked done.)
3. **`review-package` result** (existing rewrite of the "wrote …diff" line). Record the diff path and the
   current HEAD, and clear the read progress. The result ends: "Next: `read` `<repo-relative diff path>`."
4. **`read` of that diff.** Only a successful read counts, and only as far as it went:
   - The read reaches the last line, with every earlier line read before it since the package was built:
     the diff counts as read. Append: "Next: call `save_review`. Check the diff against the plan: is anything
     a task asked for missing or different, does a test exercise each new behaviour, and is there a bug you
     can point to by file and line? Do not change any files."
   - The read stops short, through Pi's own cut-off (50KB or 2,000 lines) or a `limit`: record the last line
     read and append: "Next: `read` `<diff>` from line N", with the offset to pass.
   - The read fails because the file is gone (the workspace was deleted): clear the package record and append
     the `review-package` line from step 1.

The sentences about `code-reviewer.md`, "Include any uncommitted implementation changes in the review" and
"Complete the executing-plans final review" all go. The package holds commits only, so the commit step is what
brings the changes into the review.

The three questions in step 4 are the only review guidance Mellum gets. They are a short generic stand-in for
the template's "What to Check" list. `code-reviewer.md` is not read.

### After a compaction

When a compaction drops the diff's read result from the request, the read progress is cleared, so the tool
will not accept a verdict until the diff is read again. Pi's compaction event gives the first kept entry and
the branch's entries, and a turn's end gives each tool result's entry id, so the extension can tell whether
the read was kept. A read that was kept still counts.

`finalReviewInstructions`, which feeds the guard's compaction summary, then names one step from the record:

| State | The summary says |
|---|---|
| implementation files uncommitted | the commit line |
| no package for the current HEAD, or its diff file is gone | the `review-package` line |
| package built, diff not read to the end (or the read was dropped) | the `read` line, from the first unread line |
| diff read and kept, no review saved | "Call `save_review`", with step 4's questions |
| review saved, not reported, no later user prompt | the stored review and "Report this review … and stop for human verification." |
| review saved, not reported, the user has sent a later prompt | the stored review and "This review has not reached the user. Include it in your reply, then carry on with the user's latest request." |
| review saved and reported | "The final review is recorded (`<verdict>` at `<commit>`). Carry on with the user's latest request." |

### After the review

The session stays in the approved stage until the finish prompt, and the user may send other prompts first: a
review note, a request to commit.

A saved review counts as reported when a run ends normally (not interrupted, not on an error) and its final
reply contains the stored verdict. A new user prompt does not mark it.

If the run that saved the review is interrupted, or ends without the verdict in its reply, the review stays
unreported. The next run then starts with a short note from the extension carrying the stored review and the
same "has not reached the user" sentence as in the table, and the review is marked reported when a run ends
normally with the verdict in its reply.

Looking for the verdict's words is as close as the extension can get to "the verdict reached the user". If Pi
reports the review in other words, the note is repeated at the start of each later run until the finish
prompt. (My call, in carrying out the user's third change: the alternative, counting any normal end of the
run, would mark a review reported when Pi's last reply was about something else.)

The review is not reopened by later prompts or commits.

### The skill text

`adaptExecutingPlans` changes the pinned skill in three places, each left as it is when its text is not found:

- **The "Final Review" and "Finish" sections** (from `## Final Review` up to `## Common Rationalizations`,
  about 4,000 characters) become one short section: the steps, the tool's name, "findings are reported, not
  fixed", and the existing report-and-stop sentence. The PyCharm session quoted the Final Review section as
  its reason to look for `code-reviewer.md`; the two sections also describe the fix pass, the lists of rulings
  and deferred minors, and deleting the workspace that holds the ledger.
- **The process diagram.** The two boxes after the final review ("Re-grade, then: Critical/Important → ONE fix
  pass…" and "Final review clean: delete this plan's workspace") and their arrows become one box: save the
  review with `save_review` and report the findings.
- **The rationalizations table.** The rows about fixing review findings ("The fix is obvious, no need for a
  failing test first", "I'll fix the minors too") are removed.

If the sections are not found, the existing replacement of the finishing directive still applies.

### What stays as it is

The user's prompts, the find hint, the `review-package` path rewrite, the finish prompt and `keep-branch.ts`,
and the planning-stage stubs.

## Left to the builder

- The exact wording of the tool description, step lines, refusals and the note, within the substance above.
  Each should end with the command to run or the tool to call.
- How the three verdict values are declared in the schema, and whether a near-miss value (`Ready`, `yes`) is
  normalised or refused. Prefer whatever costs Mellum the fewest retries.
- How a read of the diff is recognised (absolute or relative path) and how its extent is worked out: from the
  call's `offset` and `limit` against the file's line count, or from Pi's truncation notice.
- How a dropped read result is identified from the compaction event. If that proves unreliable, clear the read
  progress on every compaction that happens before a review is saved.
- How a normal end of a run is told from an interrupted one (the final assistant message's stop reason).
- How tool activation is wired, as long as the tool list is the same in every execution request.
- The layout of the Markdown the tool returns.
- Updating `pi-extension.md` (and the README if it describes the final review) with what was built and why.

## How it will be judged

Tests, one per behaviour:

- each step line: both forms of step 1, the commit result, the package result, a complete read, a short read
  with its offset, a read of a missing diff;
- each refusal of `save_review`: tasks left, files uncommitted, HEAD moved since the package, diff file gone,
  diff not read to the end, read dropped by a compaction;
- an accepted call: the ledger lines with the commit, the stored review, the returned text;
- each row of the compaction table, and a kept read still counting;
- reporting: a normal run end with the verdict marks it; an interrupted run does not, a following prompt does
  not, and the next run gets the note;
- the three skill adaptations and the fallback of each;
- no project text in the tool.

With the model, only after the user agrees to a trial. Readings to set against the 25 runs of 2026-11-28:

- `save_review` is called, and the tool's result alone ends the turn, in nearly every run.
- Time from the last recorded task to the final reply: about a minute (it was about 100 seconds on average,
  restarts included).
- Fewer review compactions than 6 in 23.
- No run reads the diff or looks for `code-reviewer.md` repeatedly, and none starts fixing findings.

Risks to watch in those runs: the tool call failing on malformed JSON when a finding is long, and refusals
costing more turns than they save.
