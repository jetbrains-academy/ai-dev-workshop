# Review Tool Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give the final review of an approved plan a defined end: a `save_review` tool that Pi is led to step by step, that accepts a verdict only for the commit whose whole diff is in the request, and whose result tells Pi to report and stop.

**Architecture:** The review's rules are pure functions in a new module, `pi-extensions/final-review.ts`: which step comes next, what each step line says, how far the diff has been read, what the tool stores and returns, and how the pinned skill text is adapted. `pi-extensions/plan-approval.ts` holds the review record in its session entry and calls those functions from its existing event handlers and from one new tool.

**Tech Stack:** TypeScript on Pi 1.6.1's extension API (`@earendil-works/pi-coding-agent`), typebox for the tool schema, `node --test` for unit and integration tests, `tsc --noEmit`.

**Spec:** `docs/superpowers/specs/2026-11-28-review-tool-design.md`

## Global Constraints

- No text in the extension or the tool names this project, its stack, a phase, or what a correct implementation contains.
- The user's prompts do not change, and the pinned Superpowers package is not edited; its skill text is adapted in the request only.
- The tool's description and schema stay near 150 tokens. Its fields are short: `verdict`, `summary`, `findings`.
- `save_review` is in the tool list for the whole execution stage and not outside it.
- State that must survive a compaction or a deleted workspace lives in the `plan-approval` session entry.
- Every step line, refusal and note ends with the one command to run or tool to call.
- Findings are reported, never fixed. No fix pass, no roadmap check, no subagent path.
- Checks before every commit step:
  ```bash
  export PI_PACKAGE_DIR=$HOME/.volta/tools/image/packages/@earendil-works/pi-coding-agent/lib/node_modules/@earendil-works/pi-coding-agent SUPERPOWERS_DIR=$HOME/.pi/agent/git/github.com/obra/superpowers
  node --test --test-reporter=tap tests/pi/*.test.mjs
  (cd pi-extensions && npx --no-install tsc --noEmit -p .)
  ```
  Expected: `# fail 0` and `tsc` exit 0. Python is untouched; `uv run --frozen python -m pytest tests` runs once, in Task 7.
- Commits are local. Nothing is pushed, and no trial with the model is run, without the user's say.

## Review Focus

1. **The diff read by another spelling of its path** (absolute, or with `./`): it counts as the diff. Mellum often rebuilds absolute paths. Test in Task 3.
2. **A `git commit` that fails:** it adds no step line and changes no record. Test in Task 3.
3. **A verdict in another case or spacing** (`Ready`, `ready  with fixes`): accepted as the matching value; anything else is refused with the three values named. Test in Task 4.
4. **A finding with a line break or backticks:** its ledger line stays one line. Test in Task 1.
5. **No approval commit recorded** (the project is not a git repository): no package can be built, so the last-task result keeps today's hand-off sentence, names `save_review`, and the tool accepts once every task is recorded. Test in Task 4.

---

## File Structure

- Create `pi-extensions/final-review.ts`: pure rules of the review. No Pi imports, no file or git access.
- Create `tests/pi/final-review.test.mjs`: unit tests for that module.
- Modify `pi-extensions/plan-approval.ts`: the review record in `PlanState`, the tool, and calls from `tool_result`, `session_before_compact`, `before_agent_start`, `agent_end`, `adaptExecutingPlans`.
- Modify `tests/pi/plan-approval.integration.test.mjs`: one test per behaviour, using the existing `approvedRun`, `fakeUv`, `git`, `compactEvent` helpers.
- Modify `pi-extension.md` and `README.md` (Task 7).

---

### Task 1: Review record, next step and step lines

**Files:**
- Create: `pi-extensions/final-review.ts`
- Test: `tests/pi/final-review.test.mjs`

**Interfaces:**
- Produces:
  ```ts
  export const SAVE_REVIEW = "save_review";
  export const VERDICTS = ["ready", "ready with fixes", "not ready"] as const;
  export type Verdict = (typeof VERDICTS)[number];
  export interface SavedReview { verdict: Verdict; summary: string; findings: string[]; head?: string }
  export interface ReadProgress { through: number; done: boolean; calls: string[] }
  export interface ReviewRecord { diff?: string; head?: string; read?: ReadProgress; saved?: SavedReview;
    reported?: boolean; prompted?: boolean }
  /** `command` is the review-package call; undefined when no approval commit or skill path is known. */
  export interface ReviewFacts { uncommitted: string[]; head?: string; diffExists: boolean; command?: string }
  export type ReviewStep =
    | { kind: "commit"; files: string[] } | { kind: "package" } | { kind: "read"; diff: string; from: number }
    | { kind: "save" } | { kind: "report"; review: SavedReview; prompted: boolean }
    | { kind: "done"; review: SavedReview };
  export const REPORT: string; export const UNREPORTED: string; export const SAVE_LINE: string;
  export function gateStep(record: ReviewRecord, facts: ReviewFacts): ReviewStep;   // never "report" or "done"
  export function reviewStep(record: ReviewRecord, facts: ReviewFacts): ReviewStep;
  export function stepLine(step: ReviewStep, facts: ReviewFacts, fallback: string): string;
  export function normalVerdict(value: string): Verdict | undefined;
  export function reviewText(review: SavedReview): string;
  export function ledgerLines(review: SavedReview): string[];
  ```

- [ ] **Step 1: Write the failing tests**

```js
import assert from "node:assert/strict";
import { test } from "node:test";
import { REPORT, SAVE_LINE, UNREPORTED, gateStep, ledgerLines, normalVerdict, reviewStep, reviewText,
  stepLine } from "../../pi-extensions/final-review.ts";

const command = "'/s/review-package' 'docs/p.md' abc HEAD";
const facts = (over = {}) => ({ uncommitted: [], head: "h1", diffExists: true, command, ...over });
const read = { through: 40, done: true, calls: ["r1"] };
const saved = { verdict: "ready with fixes", summary: "Works; one gap.", findings: ["app.py:12 no 404 test"], head: "0123456789ab" };

test("the next step is the first condition that fails, in order", () => {
  assert.deepEqual(gateStep({}, facts({ uncommitted: ["app.py"] })), { kind: "commit", files: ["app.py"] });
  assert.deepEqual(gateStep({}, facts()), { kind: "package" });
  assert.deepEqual(gateStep({ diff: "d.diff", head: "h0", read }, facts()), { kind: "package" }, "HEAD moved");
  assert.deepEqual(gateStep({ diff: "d.diff", head: "h1", read }, facts({ diffExists: false })), { kind: "package" });
  assert.deepEqual(gateStep({ diff: "d.diff", head: "h1" }, facts()), { kind: "read", diff: "d.diff", from: 1 });
  assert.deepEqual(gateStep({ diff: "d.diff", head: "h1", read: { through: 2000, done: false, calls: ["r1"] } }, facts()),
    { kind: "read", diff: "d.diff", from: 2001 });
  assert.deepEqual(gateStep({ diff: "d.diff", head: "h1", read }, facts()), { kind: "save" });
  assert.deepEqual(gateStep({}, facts({ command: undefined, head: undefined })), { kind: "save" }, "no package possible");
});

test("a saved review comes before the gate: report it, then it is done", () => {
  const dirty = facts({ uncommitted: ["app.py"], head: "h9" });
  assert.deepEqual(reviewStep({ saved }, dirty), { kind: "report", review: saved, prompted: false });
  assert.deepEqual(reviewStep({ saved, prompted: true }, dirty), { kind: "report", review: saved, prompted: true });
  assert.deepEqual(reviewStep({ saved, reported: true }, dirty), { kind: "done", review: saved });
  assert.deepEqual(gateStep({ saved, reported: true }, dirty), { kind: "commit", files: ["app.py"] }, "a later call is gated again");
});

test("each step line ends with the one thing to do", () => {
  const line = (step, f = facts()) => stepLine(step, f, "FALLBACK.");
  assert.equal(line({ kind: "commit", files: ["app.py", "tests/t.py"] }),
    "Not committed yet: app.py, tests/t.py. The review reads commits, and the finish step will not mark the phase " +
    "done while they are uncommitted.\nNext: commit them with `git add app.py tests/t.py` and then `git commit`.");
  assert.equal(line({ kind: "package" }), `Next: the final review. Run \`${command}\` from the project root.`);
  assert.equal(line({ kind: "read", diff: "w/r.diff", from: 1 }), "Next: `read` `w/r.diff`.");
  assert.equal(line({ kind: "read", diff: "w/r.diff", from: 2001 }), "Next: `read` `w/r.diff` with `offset` 2001 for the rest.");
  assert.equal(line({ kind: "save" }), SAVE_LINE);
  assert.equal(SAVE_LINE, "Next: call `save_review`. Check the diff against the plan: is anything a task asked for " +
    "missing or different, does a test exercise each new behaviour, and is there a bug you can point to by file and " +
    "line? Do not change any files.");
  assert.equal(line({ kind: "save" }, facts({ command: undefined })), "FALLBACK. Record the review with `save_review`.");
  assert.equal(line({ kind: "report", review: saved, prompted: false }), `${reviewText(saved)}\n${REPORT}`);
  assert.equal(line({ kind: "report", review: saved, prompted: true }), `${reviewText(saved)}\n${UNREPORTED}`);
  assert.equal(line({ kind: "done", review: saved }),
    "The final review is recorded (`ready with fixes` at `0123456`). Carry on with the user's latest request.");
  assert.equal(REPORT, "Report this review to the user as it stands and stop for human verification. Do not fix the " +
    "findings. The user's finish prompt runs the checks and marks the phase done.");
  assert.equal(UNREPORTED, "This review has not reached the user. Include it in your reply, then carry on with the " +
    "user's latest request.");
});

test("the review text and ledger lines name the verdict, the commit and each finding on one line", () => {
  assert.equal(reviewText(saved), "Final review: ready with fixes at 0123456\nWorks; one gap.\nFindings:\n- app.py:12 no 404 test");
  assert.equal(reviewText({ ...saved, findings: [], head: undefined }), "Final review: ready with fixes\nWorks; one gap.\nFindings: none.");
  assert.deepEqual(ledgerLines({ ...saved, findings: ["app.py:3 `x`\n  is unused"] }), [
    "Final review: self-review (no subagent tool): ready with fixes at 0123456",
    "Final: finding (reported, not fixed): app.py:3 `x` is unused",
  ]);
});

test("a verdict is matched whatever its case and spacing; anything else is not a verdict", () => {
  assert.equal(normalVerdict(" Ready "), "ready");
  assert.equal(normalVerdict("ready  With fixes"), "ready with fixes");
  assert.equal(normalVerdict("NOT READY"), "not ready");
  assert.equal(normalVerdict("yes"), undefined);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `node --test --test-reporter=tap tests/pi/final-review.test.mjs`
Expected: FAIL, the module does not exist.

- [ ] **Step 3: Implement the module's exports listed under Interfaces**

`gateStep` checks, in order: `facts.uncommitted` non-empty → commit; `facts.command` undefined → save; record has no `diff`, or `record.head !== facts.head`, or `!facts.diffExists` → package; `record.read?.done` not true → read from `(record.read?.through ?? 0) + 1`; else save. `reviewStep` returns report or done when `record.saved` is set, otherwise `gateStep`. Whitespace in summary and findings is collapsed to single spaces wherever it is printed. A short commit is the first 7 characters of `head`; where a review has no `head`, the " at <commit>" part is left out of every text.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `node --test --test-reporter=tap tests/pi/final-review.test.mjs`
Expected: `# fail 0`

- [ ] **Step 5: Commit**

```bash
git add pi-extensions/final-review.ts tests/pi/final-review.test.mjs
git commit -m "Add the final review's steps and their lines"
```

---

### Task 2: How far the diff has been read, and whether a compaction dropped it

**Files:**
- Modify: `pi-extensions/final-review.ts`
- Test: `tests/pi/final-review.test.mjs`

**Interfaces:**
- Consumes: `ReadProgress` from Task 1.
- Produces:
  ```ts
  /** `offset` is the read call's 1-based start line; `text` is the read's result text. */
  export function extendRead(read: ReadProgress | undefined, offset: number | undefined, text: string, callId: string): ReadProgress;
  export interface BranchEntry { id: string; type: string; message?: { role?: string; toolCallId?: string } }
  /** True when any of `calls` has its tool result before the first kept entry. */
  export function readDropped(entries: BranchEntry[], firstKeptEntryId: string, calls: string[]): boolean;
  ```

- [ ] **Step 1: Write the failing tests**

Pi's `read` ends a cut-off result with one of these notices (from `dist/core/tools/read.js` of the pinned Pi): `[Showing lines 1-2000 of 5200. Use offset=2001 to continue.]`, `[Showing lines 1-812 of 5200 (50.0KB limit). Use offset=813 to continue.]`, `[4200 more lines in file. Use offset=1001 to continue.]`.

```js
import { extendRead, readDropped } from "../../pi-extensions/final-review.ts";

test("a read counts as far as it went, and only when it starts where the last one stopped", () => {
  const cut = "x\n\n[Showing lines 1-2000 of 5200. Use offset=2001 to continue.]";
  assert.deepEqual(extendRead(undefined, undefined, "whole diff", "r1"), { through: 0, done: true, calls: ["r1"] });
  assert.deepEqual(extendRead(undefined, undefined, cut, "r1"), { through: 2000, done: false, calls: ["r1"] });
  assert.deepEqual(extendRead(undefined, 1, "a\n\n[4200 more lines in file. Use offset=1001 to continue.]", "r1"),
    { through: 1000, done: false, calls: ["r1"] });
  const first = { through: 2000, done: false, calls: ["r1"] };
  assert.deepEqual(extendRead(first, 2001, "rest", "r2"), { through: 2000, done: true, calls: ["r1", "r2"] });
  assert.deepEqual(extendRead(first, 1500, "rest", "r2"), { through: 2000, done: true, calls: ["r1", "r2"] }, "overlap is fine");
  assert.deepEqual(extendRead(first, 3000, "rest", "r2"), first, "a gap adds nothing");
  assert.deepEqual(extendRead(undefined, 500, "rest", "r1"), { through: 0, done: false, calls: [] }, "the start was never read");
});

test("a read is dropped when its result is before the first kept entry", () => {
  const result = (id, toolCallId) => ({ id, type: "message", message: { role: "toolResult", toolCallId } });
  const entries = [result("e1", "r1"), { id: "e2", type: "custom" }, result("e3", "r2"), result("e4", "other")];
  assert.equal(readDropped(entries, "e3", ["r1", "r2"]), true);
  assert.equal(readDropped(entries, "e1", ["r1", "r2"]), false);
  assert.equal(readDropped(entries, "e4", ["r2"]), true);
  assert.equal(readDropped(entries, "missing", ["r1"]), false, "an unknown boundary drops nothing");
  assert.equal(readDropped(entries, "e3", []), false);
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `node --test --test-reporter=tap tests/pi/final-review.test.mjs`
Expected: FAIL, `extendRead` is not exported.

- [ ] **Step 3: Implement `extendRead` and `readDropped` in `pi-extensions/final-review.ts`**

A result is cut off when its text ends with `Use offset=N to continue.]`; the read then goes through line N−1. A read whose start line is above `through + 1` is ignored. `done` stays true once set.

- [ ] **Step 4: Run to verify they pass**

Run: `node --test --test-reporter=tap tests/pi/final-review.test.mjs`
Expected: `# fail 0`

- [ ] **Step 5: Commit**

```bash
git add pi-extensions/final-review.ts tests/pi/final-review.test.mjs
git commit -m "Track how far the review diff has been read"
```

---

### Task 3: Step lines in tool results

**Files:**
- Modify: `pi-extensions/plan-approval.ts` (`PlanState` near line 139; `finalReviewInstructions` near 257; the `tool_result` handler near 519–594)
- Test: `tests/pi/plan-approval.integration.test.mjs`

**Interfaces:**
- Consumes: `ReviewRecord`, `ReviewFacts`, `gateStep`, `reviewStep`, `stepLine`, `extendRead` from Tasks 1–2.
- Produces, inside `plan-approval.ts`:
  - `PlanState`'s approved variant gains `review?: ReviewRecord`. It is created (as `{}`) when the last task's result reports a passing suite; its presence means the review stage is open.
  - `reviewFacts(ctx: ExtensionContext, state: PlanState & { status: "approved" }): ReviewFacts` — uncommitted implementation files, current `HEAD`, whether `review.diff` exists on disk, and the `review-package` command (the string `finalReviewInstructions` builds today; undefined without an approval commit or skill path).
  - `finalReviewInstructions(...)` now returns `stepLine(reviewStep(record, facts), facts, FINAL_REVIEW_HANDOFF)`.
- Produces, in the test file: `reviewRun(context)`, extracted from the setup of "completion reports a green suite…": an approved run with git, the package symlinked under `.pi/git/…`, the executing skill started, an implementation commit, both tasks recorded. It calls `fakeUv(context, 0)` itself, and it writes `progress.md` beside the diff with the first line `# SDD ledger — plan: <plan>`, because these tests do not run the real `task-done`. Returns the run plus `{ completed, command, base, diff }`, where `diff` is the repo-relative path printed by really running `command`, and `packaged` is the result of passing that output through `run.result(command, output)`. Also `readResult(run, input, text, { id = "r1", isError = false } = {})`, which emits a `read` tool result.

- [ ] **Step 1: Write the failing tests**

Change two existing tests: in "completion names implementation files…" replace the last ordering assertion with

```js
assert.ok(text.trimEnd().endsWith("Next: commit them with `git add app.py tests/test_resolve.py` and then `git commit`."), text);
assert.doesNotMatch(text, /review-package/, "the review command waits for the commit");
```

and in "completion reports a green suite…" drop the two `reviewer` lines and the `report.*stop` match, assert instead that each text ends with ``Next: the final review. Run `${review}` from the project root.`` and does not contain `code-reviewer.md`, and assert `packageResult.content[0].text` ends with ``Next: `read` `${diff}`.``

Add:

```js
test("a commit after the last task gives the review command, or the commit line again", async (context) => {
  await fakeUv(context, 0);
  const { cwd, errors, result } = await approvedRun(context, { withGit: true });
  await writeFile(path.join(cwd, "app.py"), "app = 1\n");
  await writeFile(path.join(cwd, "models.py"), "m = 1\n");
  await result(taskDone(1), ledgerLine(1));
  await result(taskDone(2), ledgerLine(2));
  assert.equal(await result("git commit -m x", "nothing added", true), undefined, "a failed commit says nothing");
  git(cwd, "add", "app.py");
  git(cwd, "-c", "user.email=t@localhost", "-c", "user.name=T", "commit", "-q", "-m", "one");
  const again = (await result("git add app.py && git commit -m one", "[main abc] one")).content.at(-1).text;
  assert.match(again, /^Not committed yet: models\.py\./);
  git(cwd, "add", "models.py");
  git(cwd, "-c", "user.email=t@localhost", "-c", "user.name=T", "commit", "-q", "-m", "two");
  const next = (await result("git commit -m two", "[main def] two")).content.at(-1).text;
  assert.match(next, /^Next: the final review\. Run `.*review-package' .* HEAD` from the project root\.$/);
  assert.deepEqual(errors, []);
});

test("a commit before the last task is recorded gets no review line", async (context) => {
  const { errors, result } = await approvedRun(context, { withGit: true });
  await result(taskDone(1), ledgerLine(1));
  assert.equal(await result("git commit -m one", "[main abc] one"), undefined);
  assert.deepEqual(errors, []);
});

test("reading the diff to its end leads to save_review; a short read gives the offset", async (context) => {
  const run = await reviewRun(context);
  const cut = "diff…\n\n[Showing lines 1-2000 of 5200. Use offset=2001 to continue.]";
  const short = await readResult(run, { path: run.diff }, cut);
  assert.ok(short.content.at(-1).text === `Next: \`read\` \`${run.diff}\` with \`offset\` 2001 for the rest.`);
  // Review Focus 1: Mellum often rebuilds the absolute path.
  const rest = await readResult(run, { path: path.join(run.cwd, run.diff), offset: 2001 }, "rest", { id: "r2" });
  assert.match(rest.content.at(-1).text, /^Next: call `save_review`\. Check the diff against the plan/);
  assert.equal(await readResult(run, { path: "app.py" }, "app = 1"), undefined, "other reads are left alone");
  assert.deepEqual(run.errors, []);
});

test("a read of a diff that is gone sends Pi back to the package", async (context) => {
  const run = await reviewRun(context);
  await rm(path.join(run.cwd, ".superpowers"), { recursive: true, force: true });
  const gone = await readResult(run, { path: run.diff }, "ENOENT: no such file or directory", { isError: true });
  assert.ok(gone.content.at(-1).text.endsWith(`Run \`${run.command}\` from the project root.`), gone.content.at(-1).text);
  assert.deepEqual(run.errors, []);
});

test("building the package again clears what was read", async (context) => {
  const run = await reviewRun(context);
  await readResult(run, { path: run.diff }, "whole diff");
  await run.result(run.command, execFileSync("bash", ["-c", run.command], { cwd: run.cwd, encoding: "utf8" }));
  const summary = (await run.emit(compactEvent(run.cwd))).compaction.summary;
  assert.ok(summary.includes(`Next: \`read\` \`${run.diff}\`.`), summary);
  assert.deepEqual(run.errors, []);
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `node --test --test-reporter=tap tests/pi/plan-approval.integration.test.mjs`
Expected: the changed and new tests FAIL (today's text names `code-reviewer.md`; no line follows a commit or a read).

- [ ] **Step 3: Implement in `pi-extensions/plan-approval.ts`**

- Add `review?: ReviewRecord` to the approved state, `reviewFacts`, and the new `finalReviewInstructions` body.
- Last task recorded with a passing suite: store `review: {}` and append `ALL_DONE` plus the step line. The separate "Not committed yet" string built there today goes; `stepLine` writes it.
- `bash` result, not an error, command contains `git` followed by `commit` as words, `state.review` set and no review saved: append the step line.
- `review-package` result: keep the path rewrite; store `review: { diff, head: <git rev-parse HEAD> }` (dropping `read`, keeping `saved`, `reported`, `prompted`); the rewritten line's "Use `read` with the repo-relative path…" sentence becomes the step line.
- `read` result whose resolved path is the resolved `review.diff` (compare both the plain and the `realpathSync` root, as `repoRelativePath` does): on success store `extendRead(...)` with `event.toolCallId` and append the step line; on an error with the file missing, clear `diff`, `head` and `read` and append the step line. This check sits before the handler's `if (event.isError) return;`.
- A read or commit result while `state.review` is unset changes nothing.

- [ ] **Step 4: Run to verify they pass**

Run: the checks under Global Constraints.
Expected: `# fail 0`, `tsc` exit 0.

- [ ] **Step 5: Commit**

```bash
git add pi-extensions/plan-approval.ts tests/pi/plan-approval.integration.test.mjs
git commit -m "Lead the final review one step at a time"
```

---

### Task 4: The `save_review` tool

**Files:**
- Modify: `pi-extensions/plan-approval.ts` (tool registration near line 405; `before_agent_start` near 465; `readLedger` near 221)
- Test: `tests/pi/plan-approval.integration.test.mjs`

**Interfaces:**
- Consumes: `SAVE_REVIEW`, `gateStep`, `stepLine`, `normalVerdict`, `reviewText`, `ledgerLines`, `REPORT`, `VERDICTS`; `reviewFacts`, `reviewRun`, `readResult` from Task 3.
- Produces:
  - Tool `save_review`, `defaultActive: false`, `exposure: "model-only"`, parameters `{ verdict: string, summary: string, findings: string[] }`. Description: "Record the final review of the plan's changes and end the review. Give a verdict (ready, ready with fixes, or not ready), a one- or two-sentence summary, and one line per finding: file:line, what is wrong, why it matters. Findings are reported, not fixed."
  - `ledgerFile(cwd: string, plan: string): string | undefined` in `plan-approval.ts`, the `progress.md` whose first line names the plan; `readLedger` uses it.
  - In tests: `saveReview(run, input)`, which calls the tool's `execute` as the `save_design` test does.

- [ ] **Step 1: Write the failing tests**

```js
const review = { verdict: "ready with fixes", summary: "Works; one gap.", findings: ["app.py:1 no test for the\n  empty case"] };
const saveReview = (run, input = review) => run.runner.getToolDefinition("save_review")
  .execute("save", input, undefined, undefined, run.runner.createToolContext("save", undefined));

test("save_review is offered for the whole execution stage and no other", async (context) => {
  const { errors, say, start, activeTools } = await approvedRun(context);
  assert.ok(activeTools().includes("save_review"));
  assert.deepEqual(activeTools().filter((name) => name !== "save_review"), normalTools);
  await say(FINISH);
  await start(FINISH);
  assert.deepEqual(activeTools(), normalTools);
  assert.deepEqual(errors, []);
});

test("save_review refuses with the next step until the review is ready to give", async (context) => {
  await fakeUv(context, 0);
  const early = await approvedRun(context, { withGit: true });
  await assert.rejects(() => saveReview(early), /Next: Task 1\b/);
  const run = await reviewRun(context);
  await assert.rejects(() => saveReview(run), new RegExp(`Next: \`read\` \`${run.diff.replaceAll(".", "\\.")}\`\\.$`));
  await readResult(run, { path: run.diff }, "x\n\n[Showing lines 1-9 of 20. Use offset=10 to continue.]");
  await assert.rejects(() => saveReview(run), /with `offset` 10 for the rest\.$/);
  await readResult(run, { path: run.diff, offset: 10 }, "rest", { id: "r2" });
  await assert.rejects(() => saveReview(run, { ...review, verdict: "yes" }), /ready, ready with fixes, not ready/);
  await writeFile(path.join(run.cwd, "app.py"), "app = 2\n");
  await assert.rejects(() => saveReview(run), /Not committed yet: app\.py\.[^]*Next: commit them/);
  git(run.cwd, "add", "app.py");
  git(run.cwd, "-c", "user.email=t@localhost", "-c", "user.name=T", "commit", "-q", "-m", "more");
  await assert.rejects(() => saveReview(run), /Next: the final review\. Run `/, "HEAD moved since the package");
  assert.deepEqual(run.errors, []);
});

test("save_review refuses when the package's diff is gone", async (context) => {
  const run = await reviewRun(context);
  await readResult(run, { path: run.diff }, "whole diff");
  await rm(path.join(run.cwd, run.diff));
  await assert.rejects(() => saveReview(run), /Next: the final review\. Run `/);
  assert.deepEqual(run.errors, []);
});

test("an accepted review is written to the ledger, kept in the session and returned with the stop", async (context) => {
  const run = await reviewRun(context);
  await readResult(run, { path: run.diff }, "whole diff");
  const head = git(run.cwd, "rev-parse", "HEAD");
  const out = await saveReview(run, { ...review, verdict: " Ready with  fixes " });   // Review Focus 3
  const text = out.content[0].text;
  assert.ok(text.startsWith(`Final review: ready with fixes at ${head.slice(0, 7)}\nWorks; one gap.\nFindings:\n- app.py:1 no test for the empty case`), text);
  assert.ok(text.endsWith("Report this review to the user as it stands and stop for human verification. Do not fix " +
    "the findings. The user's finish prompt runs the checks and marks the phase done."), text);
  const ledger = await readFile(path.join(run.cwd, path.dirname(run.diff), "progress.md"), "utf8");
  assert.ok(ledger.includes(`\nFinal review: self-review (no subagent tool): ready with fixes at ${head.slice(0, 7)}\n` +
    "Final: finding (reported, not fixed): app.py:1 no test for the empty case\n"), ledger);
  const state = run.session.getBranch().findLast((entry) => entry.customType === "plan-approval").data;
  assert.deepEqual(state.review.saved, { verdict: "ready with fixes", summary: "Works; one gap.",
    findings: ["app.py:1 no test for the empty case"], head });
  assert.deepEqual(state.progress.recorded, [1, 2], "task progress is kept");
  await saveReview(run, { ...review, verdict: "ready", findings: [] });
  assert.equal(run.session.getBranch().findLast((entry) => entry.customType === "plan-approval").data.review.saved.verdict, "ready");
  assert.deepEqual(run.errors, []);
});

test("without a ledger the review is still accepted", async (context) => {
  const run = await reviewRun(context);
  await readResult(run, { path: run.diff }, "whole diff");
  await rm(path.join(run.cwd, path.dirname(run.diff), "progress.md"), { force: true });
  assert.match((await saveReview(run)).content[0].text, /^Final review: ready with fixes at /);
  assert.deepEqual(run.errors, []);
});

// Review Focus 5.
test("in a project with no approval commit, the hand-off names save_review and the tool accepts", async (context) => {
  await fakeUv(context, 0);
  const run = await approvedRun(context);
  await run.result(taskDone(1), ledgerLine(1));
  const text = (await run.result(taskDone(2), ledgerLine(2))).content.at(-1).text;
  assert.ok(text.endsWith("Record the review with `save_review`."), text);
  assert.match((await saveReview(run)).content[0].text, /^Final review: ready with fixes\n/);
  assert.deepEqual(run.errors, []);
});

test("the tool's description names no project and stays short", async (context) => {
  const { runner } = await approvedRun(context);
  const tool = runner.getToolDefinition("save_review");
  assert.doesNotMatch(tool.description, /phase|complaint|fastapi|pytest|roadmap/i);
  assert.ok((tool.description + JSON.stringify(tool.parameters)).length < 900, "near 150 tokens with its schema");
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `node --test --test-reporter=tap tests/pi/plan-approval.integration.test.mjs`
Expected: the new tests FAIL, `save_review` is not registered.

- [ ] **Step 3: Implement**

- Register the tool beside the savers. `execute`: not in the approved stage → throw "save_review is available only while a plan is being executed."; a task not recorded → throw the existing next-task line; `normalVerdict` undefined → throw naming `VERDICTS`; `gateStep` not `save` → throw `stepLine` of that step. Then append `ledgerLines` to `ledgerFile` when there is one, store `review.saved` (with `head` from the record, `reported` and `prompted` cleared), and return `reviewText` + newline + `REPORT`.
- `before_agent_start`: in the approved stage add `SAVE_REVIEW` to the active tools if missing; in any other stage remove it if present. The restore after drafting keeps working: it runs first, then the add.

- [ ] **Step 4: Run to verify they pass**

Run: the checks under Global Constraints.
Expected: `# fail 0`, `tsc` exit 0. "drafting exposes the stage's saver and restores the prior tools after plan approval" needs its expected list extended by `save_review`.

- [ ] **Step 5: Commit**

```bash
git add pi-extensions/plan-approval.ts tests/pi/plan-approval.integration.test.mjs
git commit -m "Add save_review, the end of the final review"
```

---

### Task 5: After a compaction

**Files:**
- Modify: `pi-extensions/plan-approval.ts` (`session_before_compact` near line 614)
- Test: `tests/pi/plan-approval.integration.test.mjs`

**Interfaces:**
- Consumes: `readDropped`, `reviewStep`, `stepLine`; `reviewRun`, `readResult`, `saveReview`, `compactEvent`.
- Produces: `compactEvent(cwd, { branchEntries = [], firstKeptEntryId = "keep-1" } = {})` in the test file (two optional fields added to the existing helper).

- [ ] **Step 1: Write the failing tests**

```js
const readEntry = (id, toolCallId) => ({ id, type: "message", parentId: null, timestamp: "", message: { role: "toolResult", toolCallId } });
const summaryOf = async (run, options) => (await run.emit(compactEvent(run.cwd, options))).compaction.summary;

test("the compaction summary names the one review step that is next", async (context) => {
  const run = await reviewRun(context);
  assert.ok((await summaryOf(run)).includes(`Next: \`read\` \`${run.diff}\`.`));
  await readResult(run, { path: run.diff }, "whole diff");
  const kept = { branchEntries: [readEntry("keep-1", "r1")], firstKeptEntryId: "keep-1" };
  const save = await summaryOf(run, kept);
  assert.match(save, /Next: call `save_review`\./);
  assert.doesNotMatch(save, /review-package|code-reviewer/);
  await writeFile(path.join(run.cwd, "app.py"), "app = 3\n");
  assert.match(await summaryOf(run, kept), /Next: commit them with `git add app\.py`/);
  assert.deepEqual(run.errors, []);
});

test("a compaction that drops the diff's read makes Pi read it again before a verdict", async (context) => {
  const run = await reviewRun(context);
  await readResult(run, { path: run.diff }, "whole diff");
  const dropped = { branchEntries: [readEntry("e1", "r1"), readEntry("keep-1", "other")], firstKeptEntryId: "keep-1" };
  assert.ok((await summaryOf(run, dropped)).includes(`Next: \`read\` \`${run.diff}\`.`));
  await assert.rejects(() => saveReview(run), /Next: `read` `/);
  await readResult(run, { path: run.diff }, "whole diff", { id: "r3" });
  assert.match((await saveReview(run)).content[0].text, /^Final review:/);
  assert.deepEqual(run.errors, []);
});

test("after a saved review the summary carries it, then only says it is recorded", async (context) => {
  const run = await reviewRun(context);
  await readResult(run, { path: run.diff }, "whole diff");
  await saveReview(run);
  const first = await summaryOf(run);
  assert.match(first, /Final review: ready with fixes at [0-9a-f]{7}\n/);
  assert.match(first, /Report this review to the user as it stands and stop for human verification\./);
  await run.emit({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop",
    content: [{ type: "text", text: "Verdict: ready with fixes. One finding." }] }] });
  const later = await summaryOf(run);
  assert.match(later, /The final review is recorded \(`ready with fixes` at `[0-9a-f]{7}`\)\. Carry on with the user's latest request\./);
  assert.doesNotMatch(later, /stop for human verification/);
  assert.deepEqual(run.errors, []);
});
```

The third test's last half depends on Task 6; write it now and expect only that half to fail until then.

- [ ] **Step 2: Run to verify they fail**

Run: `node --test --test-reporter=tap tests/pi/plan-approval.integration.test.mjs`
Expected: the second test FAILS (the dropped read still counts); the third fails at `later`.

- [ ] **Step 3: Implement**

In `session_before_compact`, before the summary is built: when `state.review?.read` is set, no review is saved, and `readDropped(event.branchEntries, event.preparation.firstKeptEntryId, read.calls)` is true, store the state without `review.read`. A compaction that then fails costs one extra read. The summary line already comes from `finalReviewInstructions`.

- [ ] **Step 4: Run to verify**

Run: the checks under Global Constraints.
Expected: only the `later` assertions of the third test still fail.

- [ ] **Step 5: Commit**

```bash
git add pi-extensions/plan-approval.ts tests/pi/plan-approval.integration.test.mjs
git commit -m "Resume the final review from its next step after a compaction"
```

---

### Task 6: When the review counts as reported

**Files:**
- Modify: `pi-extensions/plan-approval.ts` (`agent_end` near line 596; `before_agent_start` near 465)
- Test: `tests/pi/plan-approval.integration.test.mjs`

**Interfaces:**
- Consumes: `reviewText`, `UNREPORTED`; `reviewRun`, `readResult`, `saveReview`, `summaryOf`.
- Produces: a `before_agent_start` message with `customType: "review-note"`, `display: true`, content `reviewText(saved) + "\n" + UNREPORTED`.

- [ ] **Step 1: Write the failing tests**

```js
const ended = (run, text, stopReason = "stop") => run.emit({ type: "agent_end",
  messages: [{ role: "assistant", stopReason, content: [{ type: "text", text }] }] });
const reviewNotes = (result) => (result?.messages ?? []).filter((m) => m.customType === "review-note");
const savedRun = async (context) => {
  const run = await reviewRun(context);
  await readResult(run, { path: run.diff }, "whole diff");
  await saveReview(run);
  return run;
};

test("a run that ends normally with the verdict in its reply marks the review reported", async (context) => {
  const run = await savedRun(context);
  await ended(run, "Final review: Ready with fixes. One finding.");
  assert.deepEqual(reviewNotes(await run.start("Please also commit the docs.")), []);
  assert.match(await summaryOf(run), /The final review is recorded/);
  assert.deepEqual(run.errors, []);
});

test("an interrupted review turn stays unreported, and the next run starts with the review", async (context) => {
  const run = await savedRun(context);
  await ended(run, "Final review: ready with", "aborted");
  await run.say("Resolve must be a POST form.");
  const notes = reviewNotes(await run.start("Resolve must be a POST form."));
  assert.equal(notes.length, 1);
  assert.match(notes[0].content, /^Final review: ready with fixes at [0-9a-f]{7}\n/);
  assert.ok(notes[0].content.endsWith("This review has not reached the user. Include it in your reply, then carry " +
    "on with the user's latest request."), notes[0].content);
  const summary = await summaryOf(run);
  assert.match(summary, /This review has not reached the user\./);
  assert.doesNotMatch(summary, /stop for human verification/);
  await ended(run, "Done. The earlier review said ready with fixes: one finding.");
  assert.deepEqual(reviewNotes(await run.start("Thanks.")), []);
  assert.deepEqual(run.errors, []);
});

test("a normal end whose reply leaves the verdict out does not mark it reported", async (context) => {
  const run = await savedRun(context);
  await ended(run, '{"verification_evidence": {"exit_code": 0}}');
  assert.equal(reviewNotes(await run.start("Anything to report?")).length, 1);
  assert.deepEqual(run.errors, []);
});

test("the finish prompt gets no review note", async (context) => {
  const run = await savedRun(context);
  await ended(run, "cut off", "aborted");
  await run.say(FINISH);
  assert.deepEqual(reviewNotes(await run.start(FINISH)), []);
  assert.deepEqual(run.errors, []);
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `node --test --test-reporter=tap tests/pi/plan-approval.integration.test.mjs`
Expected: FAIL, nothing marks a review reported and no note is given.

- [ ] **Step 3: Implement**

- `agent_end`: in the approved stage with a saved, unreported review, take the last assistant message of `event.messages`; when its `stopReason` is `"stop"` and its text contains the stored verdict (case-insensitive), store `review.reported = true`. Keep the existing `runEnded = true`.
- `before_agent_start`: in the approved stage with a saved, unreported review, store `review.prompted = true` and return the `review-note` message. The finish prompt has already moved the state to `finished`, so it gets none.

- [ ] **Step 4: Run to verify they pass**

Run: the checks under Global Constraints.
Expected: `# fail 0` (Task 5's third test now passes whole), `tsc` exit 0.

- [ ] **Step 5: Commit**

```bash
git add pi-extensions/plan-approval.ts tests/pi/plan-approval.integration.test.mjs
git commit -m "Count a review as reported when its verdict is in a finished reply"
```

---

### Task 7: The skill text, and the notes

**Files:**
- Modify: `pi-extensions/final-review.ts`, `pi-extensions/plan-approval.ts` (`adaptExecutingPlans` near line 303)
- Modify: `pi-extension.md`, `README.md:109`
- Test: `tests/pi/final-review.test.mjs`, `tests/pi/plan-approval.integration.test.mjs`

**Interfaces:**
- Produces: `export function adaptFinalReview(text: string, reportAndStop: string): string` in `final-review.ts`. `adaptExecutingPlans` returns `adaptFinalReview(text, REPORT_AND_STOP)` with the existing `replaceAll` of the finishing directive applied after it.

- [ ] **Step 1: Write the failing tests**

In `tests/pi/final-review.test.mjs`, against the pinned skill. The first test is skipped with a message when `SUPERPOWERS_DIR` is unset:

```js
import { readFile } from "node:fs/promises";
import { adaptFinalReview } from "../../pi-extensions/final-review.ts";
const skillFile = `${process.env.SUPERPOWERS_DIR}/skills/executing-plans/SKILL.md`;

test("the skill's review and finish sections, diagram boxes and fix rows give way to save_review", async () => {
  const upstream = await readFile(skillFile, "utf8");
  for (const present of ["## Final Review", "## Finish", "code-reviewer.md", "ONE fix pass",
    "Final review clean: delete this plan's workspace", "The fix is obvious, no need for a failing test first",
    "I'll fix the minors too while I'm in there"]) {
    assert.ok(upstream.includes(present), `review the adaptation: the pinned skill no longer has "${present}"`);
  }
  const adapted = adaptFinalReview(upstream, "REPORT AND STOP");
  for (const gone of ["code-reviewer.md", "fix pass", "delete this plan's workspace", "Deferred minors",
    "The fix is obvious", "I'll fix the minors too", "## Finish"]) {
    assert.ok(!adapted.includes(gone), gone);
  }
  assert.equal(adapted.split("## Final Review").length - 1, 1);
  const section = adapted.slice(adapted.indexOf("## Final Review"), adapted.indexOf("## Common Rationalizations"));
  assert.ok(section.length < 900, "one short section");
  for (const kept of ["review-package", "`read`", "`save_review`", "reported, not fixed", "REPORT AND STOP."]) {
    assert.ok(section.includes(kept), kept);
  }
  assert.match(adapted, /"Final whole-branch review \(fresh reviewer if you have one\)" -> "save_review: report the findings, fix nothing";/);
  assert.match(adapted, /"save_review: report the findings, fix nothing" -> "Use superpowers:finishing-a-development-branch";/);
  assert.ok(adapted.includes("## The Task Loop") && adapted.includes("| \"I remember what Task N says\""), "the rest is untouched");
});

test("each part of the adaptation is skipped when its text is not found", () => {
  assert.equal(adaptFinalReview("# Other skill\n\ntext\n", "R"), "# Other skill\n\ntext\n");
  const noTable = "## Final Review\nold\n## Finish\nold\n## Common Rationalizations\nrows\n";
  assert.match(adaptFinalReview(noTable, "R"), /^## Final Review\n[^]*save_review[^]*\n## Common Rationalizations\nrows\n$/);
  const noEnd = "## Final Review\nold\n";
  assert.equal(adaptFinalReview(noEnd, "R"), noEnd, "no closing heading: the section is left alone");
});
```

In the integration test "execution projects the pinned skill's human-review handoff…", add for both `loaded` and `rereadText`:

```js
assert.match(loaded, /`save_review`/);
assert.doesNotMatch(loaded, /code-reviewer\.md|fix pass|## Finish/);
```

- [ ] **Step 2: Run to verify they fail**

Run: `SUPERPOWERS_DIR=$HOME/.pi/agent/git/github.com/obra/superpowers node --test --test-reporter=tap tests/pi/final-review.test.mjs`
Expected: FAIL, `adaptFinalReview` is not exported.

- [ ] **Step 3: Implement `adaptFinalReview`**

Three independent replacements, each applied only when all of its anchors are present:

1. From `## Final Review` up to `## Common Rationalizations` becomes:
   ```markdown
   ## Final Review

   When every task is recorded, each tool result names the next step: commit what is left, run
   `review-package`, `read` the diff it prints, then call `save_review` with a verdict, a short summary and
   one line per finding. Findings are reported, not fixed. <reportAndStop>.

   ```
2. In the diagram: the label `Re-grade, then: Critical/Important → ONE fix pass, each fix RED→GREEN + green suite; Minor → ledger` becomes `save_review: report the findings, fix nothing` everywhere; the three lines containing `Final review clean: delete this plan's workspace` are removed and the edge `"save_review: report the findings, fix nothing" -> "Use superpowers:finishing-a-development-branch";` is added where the last of them stood.
3. The two table rows that start `| "The fix is obvious, no need for a failing test first"` and `| "I'll fix the minors too while I'm in there"` are removed.

- [ ] **Step 4: Run to verify they pass**

Run: the checks under Global Constraints, then `uv run --frozen python -m pytest tests`.
Expected: `# fail 0`, `tsc` exit 0, `7 passed`.

- [ ] **Step 5: Update the notes**

- `pi-extension.md`: where the final review hand-off is described (the paragraph that ends "…supplies the local reviewer path and `review-package` command with the commit recorded at approval"), replace the reviewer-path wording with what was built: the chain of step lines, the `save_review` tool and its four conditions, the cleared read after a compaction, when a review counts as reported, and the adapted skill text. Give the reasons with their evidence from the spec's "Intent and why" (a quarter of execution time in 25 runs; 6 of 23 reviews restarted; the PyCharm session's 382 of 537 seconds). State that it has not been tried with Mellum.
- `README.md:109`: "After Pi reports its final review" stays true; add one sentence that the review ends with a verdict and a list of findings that Pi does not fix.

- [ ] **Step 6: Commit**

```bash
git add pi-extensions/final-review.ts pi-extensions/plan-approval.ts tests/pi/final-review.test.mjs tests/pi/plan-approval.integration.test.mjs pi-extension.md README.md
git commit -m "Point the executing-plans skill at save_review"
```
