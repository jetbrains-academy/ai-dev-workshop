import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { REPORT, SAVE_LINE, UNREPORTED, adaptFinalReview, extendRead, gateStep, ledgerLines, normalVerdict, readDropped, replyGives, reviewStep, reviewText,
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

const skillFile = `${process.env.SUPERPOWERS_DIR}/skills/executing-plans/SKILL.md`;
const needsSkill = { skip: !process.env.SUPERPOWERS_DIR && "set SUPERPOWERS_DIR as shown in pi-extension.md" };
test("the skill's review and finish sections, diagram boxes and fix rows give way to save_review", needsSkill, async () => {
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

// Second review, 2026-11-28: ways a verdict got through, or got stuck, without the diff having been read.
test("where no verdict can be given the step says why and what to do, and is not a save", () => {
  const blocked = (record, over) => {
    const f = facts({ base: "h0", ...over });
    const step = gateStep(record, f);
    assert.equal(step.kind, "blocked", JSON.stringify(step));
    return stepLine(step, f, "FALLBACK.");
  };
  // The skill's scripts are not known, but there is an approval commit: a diff exists and cannot be packaged.
  assert.equal(blocked({}, { command: undefined }), "No review package can be built: the executing-plans skill's " +
    "scripts were not found. Tell the user and stop for human verification.");
  // HEAD is still the approval commit: review-package rejects an empty range.
  assert.equal(blocked({}, { head: "h0" }), "Nothing has been committed since the plan was approved, so there is no " +
    `diff to review. If the plan's changes are not committed yet, commit them and then run \`${command}\`. If there ` +
    "are none, tell the user and stop for human verification.");
  // A line longer than Pi's read can return: the diff cannot be read whole.
  assert.equal(blocked({ diff: "w/r.diff", head: "h1", read: { through: 11, done: false, calls: ["r1"], tooLong: 12 } }, {}),
    "Line 12 of `w/r.diff` is too long for `read`, so the diff cannot be read whole and no verdict can be saved. " +
    "Tell the user and stop for human verification.");
  assert.deepEqual(gateStep({}, facts({ command: undefined, head: undefined, base: undefined })), { kind: "save" },
    "no approval commit at all: nothing to package");
});

test("a line too long for read is not read, and stops the count there", () => {
  const notice = "[Line 12 is 52.0KB, exceeds 50.0KB limit. Use bash: sed -n '12p' w/r.diff | head -c 51200]";
  const first = { through: 11, done: false, calls: ["r1"], sent: true };
  assert.deepEqual(extendRead(first, 12, notice, "r2"), { through: 11, done: false, calls: ["r1"], tooLong: 12 });
  assert.deepEqual(extendRead(undefined, undefined, notice.replace("12", "1"), "r1"), { through: 0, done: false, calls: [], tooLong: 1 });
});

test("a new read has not been sent to the model yet", () => {
  assert.equal(extendRead({ through: 2000, done: false, calls: ["r1"], sent: true }, 2001, "rest", "r2").sent, undefined);
});

test("a reply gives the verdict only when it states that verdict and not another", () => {
  assert.equal(replyGives("Final review: Ready. No findings.", "ready"), true);
  assert.equal(replyGives("I have already committed the docs.", "ready"), false);
  assert.equal(replyGives("The verdict is not ready.", "ready"), false);
  assert.equal(replyGives("Verdict: ready with fixes (one finding).", "ready"), false);
  assert.equal(replyGives("Verdict: ready with\nfixes (one finding).", "ready with fixes"), true);
  assert.equal(replyGives("The verdict is NOT READY: the route is missing.", "not ready"), true);
  assert.equal(replyGives("Not ready yet, but ready with fixes after one change.", "ready with fixes"), true);
});

test("a diff marked too large for the request blocks the review until a new package is built", () => {
  const record = { diff: "w/r.diff", head: "h1", read: { through: 0, done: true, calls: ["r1"], sent: true }, tooBig: true };
  const step = gateStep(record, facts());
  assert.equal(step.kind, "blocked");
  assert.equal(stepLine(step, facts(), "F."), "`w/r.diff` is too large to stay in the request, so it cannot be reviewed here and " +
    "no verdict can be saved. Tell the user and stop for human verification.");
  assert.deepEqual(gateStep({ ...record, head: "h0" }, facts()), { kind: "package" }, "a package for the current commit comes first");
});
