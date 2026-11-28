import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

for (const name of ["PI_PACKAGE_DIR", "SUPERPOWERS_DIR"]) {
  if (!process.env[name]) throw new Error(`Set ${name} as shown in pi-extension.md.`);
}
const sdk = await import(pathToFileURL(path.join(process.env.PI_PACKAGE_DIR, "dist/index.js")).href);
const extension = fileURLToPath(new URL("../../pi-extensions/plan-approval.ts", import.meta.url));
const repo = fileURLToPath(new URL("../../", import.meta.url));
// Temporary projects get the repo's own .pi/project.json, so the tests exercise the shipped values.
const withConfig = async (cwd) => {
  await mkdir(path.join(cwd, ".pi"), { recursive: true });
  await writeFile(path.join(cwd, ".pi/project.json"), await readFile(path.join(repo, ".pi/project.json")));
};
const NOTE_CONTEXT = { phase: 4, test: "uv run --frozen python -m pytest tests" };
const skills = sdk.loadSkillsFromDir({ dir: path.join(process.env.SUPERPOWERS_DIR, "skills"), source: "user" }).skills;
const brainstormingSkill = skills.find((skill) => skill.name === "brainstorming");
const writingPlans = skills.find((skill) => skill.name === "writing-plans").filePath;
const executingSkill = skills.find((skill) => skill.name === "executing-plans");
const normalTools = ["read", "ls", "find", "grep", "write", "edit", "bash", "tool_search"];

function bindActiveTools(runtime, active = normalTools) {
  runtime.getActiveTools = () => active;
  runtime.setActiveTools = (tools) => { active = tools; };
  return runtime.getActiveTools;
}

async function setup(context, reuse) {
  const cwd = reuse?.cwd ?? await mkdtemp(path.join(tmpdir(), "pi-phase4-approval-"));
  if (!reuse?.cwd) {
    context.after(() => rm(cwd, { recursive: true, force: true }));
    await mkdir(path.join(cwd, "docs/superpowers/plans"), { recursive: true });
    if (!reuse?.noConfig) await withConfig(cwd);
  }
  const loaded = await sdk.discoverAndLoadExtensions([extension], cwd, cwd);
  assert.deepEqual(loaded.errors, []);
  const session = reuse?.session ?? sdk.SessionManager.inMemory(cwd);
  // Pi binds appendEntry and sendMessage to the session at startup; do the same here.
  loaded.runtime.appendEntry = (customType, data) => session.appendCustomEntry(customType, data);
  const activeTools = bindActiveTools(loaded.runtime, reuse?.activeTools);
  const sent = [];
  loaded.runtime.sendMessage = (message, options) => sent.push({ message, options });
  const runner = new sdk.ExtensionRunner(loaded.extensions, loaded.runtime, cwd, session, undefined);
  const errors = [];
  runner.onError((error) => errors.push(error));
  const say = (text) => runner.emitInput(text, undefined, "rpc");
  const start = (prompt, availableSkills = skills) => runner.emitBeforeAgentStart(
    { messageType: "user", prompt }, { cwd, skills: availableSkills },
  );
  const call = (toolName, input) => runner.emitToolCall({ type: "tool_call", toolCallId: "call", toolName, input });
  const compact = () => runner.emit({
    type: "session_compact", fromExtension: false, reason: "threshold", willRetry: false,
    compactionEntry: { type: "compaction", id: "c", parentId: null, timestamp: new Date().toISOString(),
      summary: "s", firstKeptEntryId: "x", tokensBefore: 45000 },
  });
  const result = (command, text, isError = false) => runner.emitToolResult({ type: "tool_result", toolCallId: "b",
    toolName: "bash", input: { command }, content: [{ type: "text", text }], isError });
  const emit = (event) => runner.emit(event);
  return { cwd, session, errors, say, start, call, sent, compact, result, emit, runner, activeTools };
}

const brainstorm = "Use Superpowers to brainstorm Phase 4 in specs/roadmap.md and save the design under docs/superpowers/specs/.";
const planning = "The Phase 4 design looks good. Please proceed with implementation planning.";
const editModel = { path: "models.py", edits: [{ oldText: "a", newText: "b" }] };

test("before design approval, code edits are refused with the design-only step", async (context) => {
  const { errors, say, start, call } = await setup(context);
  await say(brainstorm);
  await start(brainstorm);
  const refused = await call("edit", editModel);
  assert.equal(refused?.block, true);
  assert.match(refused.reason, /docs\/superpowers\/specs\//);
  assert.match(refused.reason, /end your turn/i);
  assert.equal(refused.terminate, undefined);
  assert.match(refused.reason, /^Blocked just now: your `edit` call on `models\.py`/);
  const shell = await call("bash", { command: 'find . -name "SKILL.md" 2>/dev/null || ls' });
  assert.equal(shell?.block, true);
  assert.match(shell.reason, /^Blocked just now: your `bash` call `find \. -name "SKILL\.md" 2>\/dev\/null \|\| ls`/);
  assert.match(shell.reason, /save_design/);
  assert.equal((await call("bash", { command: "date" }))?.block, true);
  assert.equal((await call("write", { path: "docs/superpowers/specs/draft.md" }))?.block, true);
  assert.deepEqual(errors, []);
});

test("drafting exposes the stage's saver and restores the prior tools after plan approval", async (context) => {
  const run = await setup(context);
  await run.say(brainstorm);
  await run.start(brainstorm);
  assert.deepEqual(run.activeTools(), ["read", "ls", "find", "grep", "save_design"]);
  await run.start("Refine the draft.");
  const resumed = await setup(context, { cwd: run.cwd, session: run.session, activeTools: run.activeTools() });
  await resumed.say(planning);
  await resumed.start(planning);
  assert.deepEqual(resumed.activeTools(), ["read", "ls", "find", "grep", "save_plan"]);
  await writeFile(path.join(run.cwd, "docs/superpowers/plans/current.md"), "# Plan\n");
  await resumed.say(APPROVAL);
  await resumed.start(APPROVAL);
  assert.deepEqual(resumed.activeTools(), [...normalTools, "save_review"]);
  assert.deepEqual([...run.errors, ...resumed.errors], []);
});

test("save_design writes or revises only a design draft in the design stage", async (context) => {
  const { cwd, errors, say, start, call, runner } = await setup(context);
  await say(brainstorm);
  await start(brainstorm);
  const draft = "docs/superpowers/specs/phase-4-design.md";
  const tool = runner.getToolDefinition("save_design");
  assert.equal(tool?.defaultActive, false);
  const save = (path, content = "# Draft\n") => tool.execute("save", { path, content }, undefined, undefined,
    runner.createToolContext("save", undefined));
  assert.equal((await call("save_design", { path: draft }))?.block, undefined);
  const result = await save(draft);
  assert.ok(result.content[0].text.includes(draft));
  assert.match(result.content[0].text, /approval/);
  assert.equal(await readFile(path.join(cwd, draft), "utf8"), "# Draft\n");
  await save(draft, "# Revised draft\n");
  const linked = path.join(cwd, "docs/superpowers/specs/alias.md");
  await symlink(path.join(cwd, draft), linked);
  for (const invalid of ["models.py", "docs/superpowers/plans/plan.md", "docs/superpowers/specs/../plans/plan.md", linked]) {
    await assert.rejects(() => save(invalid), /docs\/superpowers\/specs\//, invalid);
  }
  assert.equal(await readFile(path.join(cwd, draft), "utf8"), "# Revised draft\n");
  await say(planning);
  await start(planning);
  await assert.rejects(() => save(draft), /design stage/);
  assert.deepEqual(errors, []);
});

test("brainstorming saves a draft before approval on skill load and reread", async (context) => {
  const { cwd, errors, say, start, runner } = await setup(context);
  const prompt = "/skill:brainstorming " + brainstorm;
  await say(prompt);
  await start(prompt);
  const file = brainstormingSkill.filePath;
  const upstream = await readFile(file, "utf8");
  const suffix = `\n</skill>\n\n${brainstorm}`;
  const block = `<skill name="brainstorming" location="${file}">\n${upstream}${suffix}`;
  const messages = [{ role: "user", content: [{ type: "text", text: block }], timestamp: Date.now() }];
  const projected = await runner.emitContext(messages);
  const loaded = projected[0].content[0].text;
  assert.ok(loaded.endsWith(suffix));
  assert.equal(messages[0].content[0].text, block);
  const input = { path: path.relative(cwd, file) };
  const read = await sdk.createReadTool(cwd).execute("read-skill", input, undefined, undefined);
  const reread = await runner.emitToolResult({
    type: "tool_result", toolName: "read", toolCallId: "read-skill", input, ...read, isError: false,
  });
  for (const text of [loaded, reread?.content[0].text]) {
    assert.match(text, /save_design.*draft.*before asking for approval/i);
    assert.match(text, /^- constraints\n- the acceptance criteria, copied verbatim from the input\n/m);
    assert.match(text, /what's left to the builder/);
    assert.doesNotMatch(text, /they pick in the conversation|gate goes with it/i);
  }
  assert.equal(await readFile(file, "utf8"), upstream);
  assert.deepEqual(errors, []);
});

test("while planning with no new plan, refusals name the writing-plans skill and do not end the turn", async (context) => {
  const { errors, say, start, call } = await setup(context);
  await say(planning);
  await start(planning);
  const refused = await call("edit", editModel);
  assert.equal(refused?.block, true);
  assert.ok(refused.reason.includes(writingPlans), refused.reason);
  assert.match(refused.reason, /only the user's approval unlocks/i);
  assert.equal(refused.terminate, undefined);
  assert.match(refused.reason, /save_plan/);
  assert.equal((await call("write", { path: "docs/superpowers/plans/phase-4.md", content: "# Plan\n" }))?.block, true);
  assert.equal((await call("read", { path: "models.py" }))?.block, undefined);
  assert.deepEqual(errors, []);
});

test("a saved plan stays editable for self-review while implementation remains locked", async (context) => {
  const { cwd, errors, say, start, call } = await setup(context);
  await writeFile(path.join(cwd, "docs/superpowers/plans/old.md"), "# Earlier phase\n");
  await say(planning);
  await start(planning);
  await writeFile(path.join(cwd, "docs/superpowers/plans/phase-4.md"), "# Plan\n");
  for (const [toolName, input] of [["edit", editModel], ["bash", { command: "uv run --frozen python -m pytest tests/test_board.py -v" }]]) {
    const refused = await call(toolName, input);
    assert.equal(refused?.block, true);
    assert.equal(refused.terminate, undefined);
    assert.match(refused.reason, /docs\/superpowers\/plans\/phase-4\.md/);
    assert.match(refused.reason, /stop for approval/);
  }
  assert.equal((await call("edit", { ...editModel, path: "docs/superpowers/plans/phase-4.md" }))?.block, true);
  assert.equal((await call("save_plan", { path: "docs/superpowers/plans/phase-4.md" }))?.block, undefined);
  assert.equal((await call("read", { path: "models.py" }))?.block, undefined);
  assert.deepEqual(errors, []);
});

test("planning exposes read-only tools and save_plan without a shell", async (context) => {
  const { errors, say, start, call, activeTools } = await setup(context);
  await say(planning);
  await start(planning);
  assert.deepEqual(activeTools(), ["read", "ls", "find", "grep", "save_plan"]);
  assert.equal((await call("find", { path: "docs", pattern: "*.md" }))?.block, undefined);
  assert.equal((await call("bash", { command: "date" }))?.block, true);
  assert.equal((await call("save_design", { path: "docs/superpowers/specs/phase-4.md" }))?.block, true);
  assert.deepEqual(errors, []);
});

const settingsPath = new URL("../../.pi/settings.json", import.meta.url);
const allExtensions = JSON.parse(await readFile(settingsPath, "utf8")).extensions
  .map((entry) => fileURLToPath(new URL(entry, settingsPath)));
const { today } = await import(pathToFileURL(extension).href);

// Every project extension, in settings order, so chained tool_result handlers run as in Pi.
async function setupAll(context) {
  const cwd = await mkdtemp(path.join(tmpdir(), "pi-phase4-dates-"));
  context.after(() => rm(cwd, { recursive: true, force: true }));
  for (const kind of ["plans", "specs"]) await mkdir(path.join(cwd, "docs/superpowers", kind), { recursive: true });
  await withConfig(cwd);
  const loaded = await sdk.discoverAndLoadExtensions(allExtensions, cwd, cwd);
  assert.deepEqual(loaded.errors, []);
  const session = sdk.SessionManager.inMemory(cwd);
  loaded.runtime.appendEntry = (customType, data) => session.appendCustomEntry(customType, data);
  bindActiveTools(loaded.runtime);
  const runner = new sdk.ExtensionRunner(loaded.extensions, loaded.runtime, cwd, session, undefined);
  const errors = [];
  runner.onError((error) => errors.push(error));
  const say = (text) => runner.emitInput(text, undefined, "rpc");
  const start = (prompt) => runner.emitBeforeAgentStart({ messageType: "user", prompt }, { cwd, skills });
  async function run(toolName, input) {
    const decision = await runner.emitToolCall({ type: "tool_call", toolCallId: toolName, toolName, input });
    assert.equal(decision?.block, undefined);
    const tool = runner.getToolDefinition(toolName);
    const result = await tool.execute(toolName, input, undefined, undefined, runner.createToolContext(toolName, undefined));
    return runner.emitToolResult({ type: "tool_result", toolCallId: toolName, toolName, input, ...result, isError: false });
  }
  return { cwd, errors, say, start, run };
}

const exists = (file) => access(file).then(() => true, () => false);
const texts = (result) => result.content.map((item) => item.text ?? "");

test("the project skill is attached once when planning starts", async (context) => {
  const { cwd, errors, say, start } = await setupAll(context);
  const skillPath = ".pi/skills/fastapi-testing/SKILL.md";
  const skill = await readFile(path.join(repo, skillPath), "utf8");
  await mkdir(path.dirname(path.join(cwd, skillPath)), { recursive: true });
  await writeFile(path.join(cwd, skillPath), skill);
  const dated = (result) => result.messages.filter((m) => String(m.content).includes(today()));
  await say(brainstorm);
  const first = dated(await start(brainstorm));
  assert.equal(first.length, 1);
  assert.ok(first[0].content.includes(`docs/superpowers/specs/${today()}-`), first[0].content);
  // Naming the plans folder while brainstorming led Pi to write a plan too (4 of 4 runs on 2026-11-25).
  assert.doesNotMatch(first[0].content, /plans/);
  assert.equal(dated(await start("Skip the questions.")).length, 0);
  assert.ok(!first[0].content.includes(skill.trim()));
  const planningPrompt = "/skill:writing-plans " + planning;
  await say(planningPrompt);
  const second = dated(await start(planningPrompt));
  assert.equal(second.length, 1);
  assert.ok(second[0].content.includes(`docs/superpowers/plans/${today()}-`), second[0].content);
  assert.doesNotMatch(second[0].content, /specs/);
  assert.ok(second[0].content.includes(skill.trim()), "send the skill contents with the planning note");
  assert.equal(dated(await start("Continue.")).length, 0);
  await writeFile(path.join(cwd, "docs/superpowers/plans/workshop.md"), "# Plan\n\n### Task 1: Model\n");
  await say("/skill:executing-plans " + APPROVAL);
  const execution = await start("/skill:executing-plans " + APPROVAL);
  assert.equal(planMessages(execution).length, 1);
  assert.ok(execution.messages.every((message) => !String(message.content).includes(skill.trim())));
  assert.deepEqual(errors, []);
});

test("a missing or unreadable planning skill warns with its path and allows planning", async (context) => {
  const { cwd, errors, say, start, run } = await setupAll(context);
  const skill = ".pi/skills/fastapi-testing/SKILL.md";
  await say(planning);
  const missing = await start(planning);
  assert.match(missing.messages[0].content, /Warning:.*\.pi\/skills\/fastapi-testing\/SKILL\.md.*missing/);

  await mkdir(path.join(cwd, skill), { recursive: true });
  await say(planning);
  const unreadable = await start(planning);
  assert.match(unreadable.messages[0].content, /Warning:.*\.pi\/skills\/fastapi-testing\/SKILL\.md.*could not be read/);
  const plan = "docs/superpowers/plans/workshop.md";
  await run("save_plan", { path: plan, content: "# Plan\n" });
  assert.equal(await readFile(path.join(cwd, plan), "utf8"), "# Plan\n");
  assert.deepEqual(errors, []);
});

const APPROVAL = "The plan looks good. Proceed with native execution.";

test("save_plan runs existing plan checks and asks Pi to stop for approval", async (context) => {
  const { cwd, errors, say, start, run } = await setupAll(context);
  await say(planning);
  await start(planning);
  const plan = "docs/superpowers/plans/workshop.md";
  const content = ["# Plan", "", "### 1: Route", "", "~~~bash", "pytest tests/test_board.py", "~~~", "",
    "~~~python", "def test_placeholder():", "    pass", "~~~", "",
    "~~~python", "def test_broken():", "    assert (", "~~~", "", "### 2. Board", ""].join("\n");
  const saved = texts(await run("save_plan", { path: plan, content })).join("\n");
  assert.match(saved, /Saved plan to docs\/superpowers\/plans\/workshop\.md\. .*stop for approval/);
  assert.doesNotMatch(saved, /reread|`read`/i);
  assert.match(saved, /^Fix these in the plan with `save_plan`/);
  assert.match(saved, /`test_placeholder` in docs\/superpowers\/plans\/workshop\.md:\d+ contains only/);
  assert.match(saved, /`test_broken` in docs\/superpowers\/plans\/workshop\.md:\d+ does not parse/);
  const onDisk = await readFile(path.join(cwd, plan), "utf8");
  assert.match(onDisk, /^### Task 1: Route/m);
  assert.match(onDisk, /uv run --frozen python -m pytest tests\/test_board\.py/);
  for (const invalid of ["models.py", "docs/superpowers/specs/plan.md", "docs/superpowers/plans/../specs/plan.md"]) {
    await assert.rejects(() => run("save_plan", { path: invalid, content }), /docs\/superpowers\/plans\//);
  }
  assert.deepEqual(errors, []);
});

test("writing-plans saves with save_plan and stops for approval on skill load and reread", async (context) => {
  const { cwd, errors, say, start, runner } = await setup(context);
  const prompt = "/skill:writing-plans " + planning;
  await say(prompt);
  await start(prompt);
  const upstream = await readFile(writingPlans, "utf8");
  const suffix = "\n</skill>\n\n" + planning;
  const block = '<skill name="writing-plans" location="' + writingPlans + '">\n' + upstream + suffix;
  const messages = [{ role: "user", content: [{ type: "text", text: block }], timestamp: Date.now() }];
  const loaded = (await runner.emitContext(messages))[0].content[0].text;
  assert.ok(loaded.endsWith(suffix));
  assert.equal(messages[0].content[0].text, block);
  const input = { path: path.relative(cwd, writingPlans) };
  const read = await sdk.createReadTool(cwd).execute("read-skill", input, undefined, undefined);
  const reread = await runner.emitToolResult({
    type: "tool_result", toolName: "read", toolCallId: "read-skill", input, ...read, isError: false,
  });
  for (const text of [loaded, reread?.content[0].text]) {
    assert.match(text, /save_plan/);
    assert.match(text, /stop for approval/);
    assert.doesNotMatch(text, /next action/);
    assert.match(text, /## Self-Review/);
    assert.match(text, /Spec coverage/);
    assert.doesNotMatch(text, /Which execution approach would you prefer/);
  }
  assert.equal(await readFile(writingPlans, "utf8"), upstream);
  assert.deepEqual(errors, []);
});

const scripts = path.join(executingSkill.baseDir, "scripts");
const twoTasks = "# Plan\n\n### Task 1: Model\n\n- [ ] step\n\n### Task 2: Routes\n\n- [ ] step\n";
const planMessages = (result) => result.messages.filter((m) => m.customType === "plan-note");

test("the executing-plans approval prompt unlocks execution and brings one plan note", async (context) => {
  const { cwd, errors, say, start, call } = await setup(context);
  const { planNote, planTasks } = await import(pathToFileURL(extension).href);
  await say(planning);
  await start(planning);
  const plan = "docs/superpowers/plans/2026-11-25-p.md";
  await writeFile(path.join(cwd, plan), twoTasks);
  await say("/skill:executing-plans " + APPROVAL);
  assert.equal((await call("edit", editModel))?.block, undefined);
  const notes = planMessages(await start("/skill:executing-plans " + APPROVAL));
  assert.equal(notes.length, 1);
  assert.equal(notes[0].content, planNote(plan, planTasks(twoTasks), { started: {}, recorded: [] }, scripts, [], NOTE_CONTEXT));
  assert.equal(planMessages(await start("Continue.")).length, 0);
  assert.deepEqual(errors, []);
});

test("a repair prompt that leaves the saved plan unchanged keeps it approvable", async (context) => {
  const { cwd, errors, say, start, call } = await setup(context);
  await say(planning);
  await start(planning);
  const plan = "docs/superpowers/plans/2026-11-27-p.md";
  await writeFile(path.join(cwd, plan), twoTasks);
  const repair = "/skill:writing-plans Reread the saved Phase 4 plan against the roadmap. Edit only the plan and stop for approval.";
  await say(repair);
  await start(repair);
  assert.equal((await call("edit", editModel))?.block, true);
  await say("/skill:executing-plans " + APPROVAL);
  assert.equal((await call("edit", editModel))?.block, undefined);
  assert.deepEqual(errors, []);
});

const stubPlan = "# Plan\n\n### Task 1: Route\n\n```python\ndef test_route():\n    pass\n```\n";
const repairPrompt = "In the saved Phase 4 plan, move the board text test to the template task. Save it and stop for approval.";
const settle = (runner, outcome = "completed") => runner.emitBoundary({ type: "agent_before_settle", outcome },
  async () => ({ contextEntries: [], contextMessages: [], llmMessages: [], pendingMessages: [], canContinue: true }));
const commit = (session, entries) => {
  for (const entry of entries) {
    if (entry.type === "custom") session.appendCustomEntry(entry.customType, entry.data);
  }
};

test("a repair prompt gets no second guidance note", async (context) => {
  const { cwd, errors, say, start } = await setup(context);
  await say(planning);
  const first = await start(planning);
  assert.match(first.messages.map((m) => m.content).join("\n"), /^Today is .*\n\n.*Planning skill/s);
  const plan = "docs/superpowers/plans/2026-11-27-p.md";
  await writeFile(path.join(cwd, plan), stubPlan);
  await say(repairPrompt);
  assert.equal((await start(repairPrompt))?.messages?.length ?? 0, 0);
  assert.deepEqual(errors, []);
});

test("skills from earlier stages keep their adapted text in later requests", async (context) => {
  const { errors, say, start, runner } = await setup(context);
  const file = brainstormingSkill.filePath;
  const upstream = await readFile(file, "utf8");
  const block = `<skill name="brainstorming" location="${file}">\n${upstream}\n</skill>\n\n${brainstorm}`;
  const messages = [{ role: "user", content: [{ type: "text", text: block }], timestamp: Date.now() }];
  await say("/skill:brainstorming " + brainstorm);
  await start("/skill:brainstorming " + brainstorm);
  const design = (await runner.emitContext(messages))[0].content[0].text;
  await say(planning);
  await start(planning);
  const later = (await runner.emitContext(messages))[0].content[0].text;
  assert.equal(later, design);
  assert.ok(later.length < block.length / 2, `${later.length} of ${block.length}`);
  assert.deepEqual(errors, []);
});

test("with findings left at the end of planning, Pi continues once with them, then the presenter is told", async (context) => {
  const { cwd, session, errors, say, start, call, runner } = await setup(context);
  const notes = [];
  runner.setUIContext({ notify: (message, level) => notes.push({ message, level }) });
  await say(planning);
  await start(planning);
  assert.equal((await settle(runner)).continue, false);
  const plan = "docs/superpowers/plans/2026-11-27-p.md";
  await writeFile(path.join(cwd, plan), stubPlan);
  assert.equal((await settle(runner, "aborted")).continue, false);
  const nudge = await settle(runner);
  assert.equal(nudge.continue, true);
  const message = nudge.entries.find((entry) => entry.type === "custom_message");
  assert.equal(message.customType, "plan-check");
  assert.match(message.content, /`test_route` in .*contains only `pass`/);
  commit(session, nudge.entries);
  const again = await settle(runner);
  assert.equal(again.continue, false);
  assert.match(notes.at(-1)?.message ?? "", /`test_route`/);
  // A repair prompt keeps the stage's single continuation spent.
  await say(repairPrompt);
  await start(repairPrompt);
  assert.equal((await settle(runner)).continue, false);
  await writeFile(path.join(cwd, plan), twoTasks);
  notes.length = 0;
  assert.equal((await settle(runner)).continue, false);
  assert.deepEqual(notes, []);
  await say("/skill:executing-plans " + APPROVAL);
  assert.equal((await call("edit", editModel))?.block, undefined);
  assert.deepEqual(errors, []);
});

test("with two plans saved while planning, the note names the newest", async (context) => {
  const { cwd, errors, say, start } = await setup(context);
  await say(planning);
  await start(planning);
  const older = path.join(cwd, "docs/superpowers/plans/2026-11-25-a.md");
  const newer = path.join(cwd, "docs/superpowers/plans/2026-11-25-b.md");
  await writeFile(older, twoTasks);
  await writeFile(newer, twoTasks);
  await utimes(older, new Date(2026, 10, 25, 9), new Date(2026, 10, 25, 9));
  await utimes(newer, new Date(2026, 10, 25, 10), new Date(2026, 10, 25, 10));
  await say(APPROVAL);
  const [note] = planMessages(await start(APPROVAL));
  assert.match(note.content, /2026-11-25-b\.md/);
  assert.doesNotMatch(note.content, /2026-11-25-a\.md/);
  assert.deepEqual(errors, []);
});

const FINISH = "Use Superpowers to finish Phase 4. Keep the current branch as-is and mark Phase 4 done in specs/roadmap.md.";
const plan = "docs/superpowers/plans/2026-11-25-p.md";
const taskStart = (n) => `${scripts}/task-start ${plan} ${n}`;
const taskDone = (n) => `${scripts}/task-done ${plan} ${n} abc1234 -- uv run --frozen python -m pytest tests/test_models.py`;
const ledgerLine = (n) => `ledger: Task ${n}: complete (commits abc1234..def5678, tests: pytest → 1 passed)`;

async function approvedRun(context, { withGit = false } = {}) {
  const run = await setup(context);
  if (withGit) gitInit(run.cwd);
  await run.say(planning);
  await run.start(planning);
  await writeFile(path.join(run.cwd, plan), twoTasks);
  await run.say("/skill:executing-plans " + APPROVAL);
  await run.start("/skill:executing-plans " + APPROVAL);
  const { planNote, planTasks } = await import(pathToFileURL(extension).href);
  run.note = (progress) => planNote(plan, planTasks(twoTasks), progress, scripts, [], NOTE_CONTEXT);
  return run;
}

test("execution projects the pinned skill's human-review handoff on load and reread", async (context) => {
  const { cwd, errors, runner } = await approvedRun(context);
  const file = executingSkill.filePath;
  const upstream = await readFile(file, "utf8");
  const directive = "Use superpowers:finishing-a-development-branch";
  assert.equal(upstream.split(directive).length - 1, 3, "review the projection when the pinned skill changes");
  const suffix = `\n</skill>\n\n${APPROVAL}`;
  const block = `<skill name="executing-plans" location="${file}">\n${upstream}${suffix}`;
  const messages = [{ role: "user", content: [{ type: "text", text: block }], timestamp: Date.now() }];
  const projected = await runner.emitContext(messages);
  const loaded = projected[0].content[0].text;
  assert.ok(loaded.endsWith(suffix));
  assert.match(loaded, /## Final Review/);
  assert.match(loaded, /Report the final review and stop for human verification/);
  assert.doesNotMatch(loaded, /finishing-a-development-branch/);
  // 2026-11-28: a PyCharm session quoted the skill's Final Review section as its reason to look for
  // code-reviewer.md; the skill also describes a fix pass, and findings are now reported, not fixed.
  assert.match(loaded, /`save_review`/);
  assert.doesNotMatch(loaded, /code-reviewer\.md|fix pass|## Finish/);
  assert.equal(messages[0].content[0].text, block);

  const input = { path: path.relative(cwd, file) };
  const read = await sdk.createReadTool(cwd).execute("read-skill", input, undefined, undefined);
  const reread = await runner.emitToolResult({
    type: "tool_result", toolName: "read", toolCallId: "read-skill", input, ...read, isError: false,
  });
  const rereadText = reread.content.map((part) => part.text).join("\n");
  assert.match(rereadText, /## Final Review/);
  assert.match(rereadText, /Report the final review and stop for human verification/);
  assert.doesNotMatch(rereadText, /finishing-a-development-branch/);
  assert.match(rereadText, /`save_review`/);
  assert.doesNotMatch(rereadText, /code-reviewer\.md|fix pass|## Finish/);
  assert.equal(await readFile(file, "utf8"), upstream);
  assert.deepEqual(errors, []);
});

test("after a compaction mid-task, Pi is told to continue that task", async (context) => {
  const { errors, result, compact, sent, note } = await approvedRun(context);
  await result(taskStart(1), "brief: /w/task-1-brief.md\nbase: abc1234");
  await compact();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].options.deliverAs, "steer");
  assert.equal(sent[0].options.triggerTurn, undefined);
  assert.equal(sent[0].message.customType, "plan-note");
  assert.equal(sent[0].message.content, note({ started: { 1: { brief: "/w/task-1-brief.md", base: "abc1234" } }, recorded: [] }));
  assert.deepEqual(errors, []);
});

test("a task-start result ends with that task's task-done command, nothing left to fill in", async (context) => {
  const { errors, result } = await approvedRun(context);
  const started = await result(taskStart(2), "brief: /w/task-2-brief.md\nbase: abc1234def5678abc1234def5678abc1234def567");
  const text = started.content.map((part) => part.text).join("\n");
  assert.match(text, /^brief: \/w\/task-2-brief\.md$/m);
  assert.ok(text.endsWith(`Finish Task 2 with \`${scripts}/task-done ${plan} 2 abc1234 -- uv run --frozen python -m pytest tests\`.`), text);
  assert.equal(await result(taskStart(1), "usage: task-start PLAN_FILE TASK_NUMBER"), undefined);
  assert.deepEqual(errors, []);
});

test("a task call with the plan path in quotes is tracked like any other", async (context) => {
  // 2026-11-28: one run of 16 quoted the plan path in every call. Nothing was tracked, so no task-done command was
  // given, 8 task-done calls failed (139 seconds), and the one unquoted call was answered with "Next: Task 1".
  const { errors, result } = await approvedRun(context);
  const started = await result(`${scripts}/task-start "${plan}" 1`, "brief: /w/task-1-brief.md\nbase: abc1234def5678");
  assert.match(started.content.at(-1).text, /^Finish Task 1 with /);
  const recorded = await result(`${scripts}/task-done '${plan}' 1 "abc1234" -- uv run --frozen python -m pytest tests`, ledgerLine(1));
  assert.ok(recorded.content.at(-1).text.startsWith("Next: Task 2."), recorded.content.at(-1).text);
  assert.deepEqual(errors, []);
});

test("a recorded task's result gives the next task's task-start command", async (context) => {
  const { errors, result } = await approvedRun(context);
  const recorded = await result(taskDone(1), "1 passed\n" + ledgerLine(1));
  const text = recorded.content.map((part) => part.text).join("\n");
  assert.match(text, /^ledger: Task 1: complete/m);
  assert.ok(text.endsWith(`Next: Task 2. Start it with \`${scripts}/task-start ${plan} 2\`.`), text);
  // 2026-11-27: one run started Tasks 2 to 4 before finishing Task 2; a started task gets its finish command.
  const other = await approvedRun(context);
  await other.result(taskStart(2), "brief: /w/task-2-brief.md\nbase: abc1234");
  const ahead = (await other.result(taskDone(1), ledgerLine(1))).content.map((part) => part.text).join("\n");
  assert.match(ahead, /Next: Continue Task 2 from its brief \/w\/task-2-brief\.md/);
  assert.ok(ahead.includes(`${scripts}/task-done ${plan} 2 abc1234 -- uv run --frozen python -m pytest tests`), ahead);
  assert.deepEqual([...errors, ...other.errors], []);
});

test("an empty find for a file in the Superpowers package gets its real path", async (context) => {
  const { cwd, errors, runner } = await approvedRun(context);
  const find = (pattern, text = "No files found matching pattern") => runner.emitToolResult({ type: "tool_result",
    toolCallId: "f", toolName: "find", input: { pattern, path: "." }, content: [{ type: "text", text }], isError: false });
  const where = (file) => { const rel = path.relative(cwd, file); return rel.startsWith("..") ? file : rel; };
  // Pi's find skips git-ignored folders, and the project's Superpowers package is installed in one: on
  // 2026-11-27, 26 such searches in 3 of 7 runs came back empty and led to 30-second searches of the disk.
  const script = (await find("task-done")).content.map((part) => part.text).join("\n");
  assert.match(script, /^No files found matching pattern/);
  assert.ok(script.includes(where(path.join(scripts, "task-done"))), script);
  assert.match(script, /skips git-ignored folders/);
  const reviewer = (await find("**/code-reviewer.md")).content.map((part) => part.text).join("\n");
  assert.ok(reviewer.includes(where(path.join(path.dirname(path.dirname(scripts)), "requesting-code-review/code-reviewer.md"))), reviewer);
  const nested = (await find("references/final-review.md")).content.map((part) => part.text).join("\n");
  assert.match(nested, /subagent-driven-development\/references\/final-review\.md/);
  const bare = (await find("scripts")).content.at(-1).text;
  assert.ok(bare.includes(`It is at \`${where(scripts)}\``), bare);
  // A search that found something, a name the package does not have, and a wildcard name are left alone.
  assert.equal(await find("task-done", "scripts/task-done"), undefined);
  assert.equal(await find("test_resolve.py"), undefined);
  assert.equal(await find("*.md"), undefined);
  assert.deepEqual(errors, []);
});

test("failed task-start and task-done calls record nothing", async (context) => {
  const { errors, result, compact, sent, note } = await approvedRun(context);
  await result(taskStart(1), "brief: /w/task-1-brief.md\nbase: abc1234", true);
  await result(taskStart(1), "usage: task-start PLAN_FILE TASK_NUMBER");
  await result(taskDone(1), "task-done: test command exited 1; Task 1 NOT recorded", true);
  await compact();
  assert.equal(sent[0].message.content, note({ started: {}, recorded: [] }));
  assert.deepEqual(errors, []);
});

test("recorded tasks survive the ledger being deleted", async (context) => {
  const { cwd, errors, result, compact, sent, note } = await approvedRun(context);
  const ledger = path.join(cwd, ".superpowers/sdd/2026-11-25-p");
  await mkdir(ledger, { recursive: true });
  await writeFile(path.join(ledger, "progress.md"), `# SDD ledger — plan: ${plan}\nTask 1: complete (x)\n`);
  await result(taskDone(1), "1 passed\n" + ledgerLine(1));
  await rm(path.join(cwd, ".superpowers"), { recursive: true });
  await compact();
  assert.equal(sent[0].message.content, note({ started: {}, recorded: [1] }));
  assert.deepEqual(errors, []);
});

test("no note once every task is recorded, from results or the ledger", async (context) => {
  const { cwd, errors, result, compact, sent } = await approvedRun(context);
  await result(taskDone(1), ledgerLine(1));
  const ledger = path.join(cwd, ".superpowers/sdd/2026-11-25-p");
  await mkdir(ledger, { recursive: true });
  await writeFile(path.join(ledger, "progress.md"), `# SDD ledger — plan: ${plan}\nTask 2: complete (x)\n`);
  await compact();
  assert.equal(sent.length, 0);
  assert.deepEqual(errors, []);
});

test("no note after the finish prompt or before approval", async (context) => {
  const early = await setup(context);
  await early.say(planning);
  await early.compact();
  assert.equal(early.sent.length, 0);
  const { say, compact, sent, call, errors } = await approvedRun(context);
  await say(FINISH);
  await compact();
  assert.equal(sent.length, 0);
  assert.equal((await call("edit", editModel))?.block, undefined);
  assert.deepEqual(errors, [...early.errors]);
});

test("progress is kept in the session, not in memory", async (context) => {
  const first = await approvedRun(context);
  await first.result(taskStart(2), "brief: /w/task-2-brief.md\nbase: abc1234");
  await first.result(taskDone(1), ledgerLine(1));
  const second = await setup(context, { cwd: first.cwd, session: first.session });
  await second.start("Continue.");
  await second.compact();
  assert.equal(second.sent[0].message.content,
    first.note({ started: { 2: { brief: "/w/task-2-brief.md", base: "abc1234" } }, recorded: [1] }));
  assert.deepEqual([...first.errors, ...second.errors], []);
});

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
function gitInit(cwd) {
  git(cwd, "init", "-q");
  git(cwd, "-c", "user.email=t@localhost", "-c", "user.name=T", "commit", "-q", "--allow-empty", "-m", "seed");
}

test("a compaction after the run ended waits for the next prompt", async (context) => {
  const { errors, result, compact, sent, emit } = await approvedRun(context);
  await result(taskStart(1), "brief: /w/task-1-brief.md\nbase: abc1234");
  await emit({ type: "agent_end", messages: [] });
  await compact();
  assert.equal(sent.at(-1).options.deliverAs, "nextTurn");
  await emit({ type: "agent_start" });
  await compact();
  assert.equal(sent.at(-1).options.deliverAs, "steer");
  assert.deepEqual(errors, []);
});

test("the note after a compaction lists commits made since approval", async (context) => {
  const run = await setup(context);
  gitInit(run.cwd);
  await run.say(planning);
  await run.start(planning);
  await writeFile(path.join(run.cwd, plan), twoTasks);
  await run.say(APPROVAL);
  await run.start(APPROVAL);
  git(run.cwd, "-c", "user.email=t@localhost", "-c", "user.name=T", "commit", "-q", "--allow-empty", "-m", "feat: model status");
  await run.compact();
  assert.match(run.sent[0].message.content, /Commits since approval: [0-9a-f]+ feat: model status/);
  assert.deepEqual(run.errors, []);
});

test("the approval note skips a newer plan file that has no tasks", async (context) => {
  const { cwd, errors, say, start } = await setup(context);
  await say(planning);
  await start(planning);
  const real = path.join(cwd, "docs/superpowers/plans/2026-11-25-plan.md");
  const notes = path.join(cwd, "docs/superpowers/plans/2026-11-25-review.md");
  await writeFile(real, twoTasks);
  await writeFile(notes, "# Review notes\n\nLooks fine.\n");
  await utimes(real, new Date(2026, 10, 25, 9), new Date(2026, 10, 25, 9));
  await utimes(notes, new Date(2026, 10, 25, 10), new Date(2026, 10, 25, 10));
  await say(APPROVAL);
  const [note] = planMessages(await start(APPROVAL));
  assert.match(note.content, /2026-11-25-plan\.md/);
  assert.deepEqual(errors, []);
});

test("a ledger left before approval does not count as progress", async (context) => {
  const run = await setup(context);
  await run.say(planning);
  await run.start(planning);
  await writeFile(path.join(run.cwd, plan), twoTasks);
  const ledger = path.join(run.cwd, ".superpowers/sdd/2026-11-25-p");
  await mkdir(ledger, { recursive: true });
  await writeFile(path.join(ledger, "progress.md"), `# SDD ledger — plan: ${plan}\nTask 1: complete (rehearsal)\n`);
  await run.say(APPROVAL);
  await run.start(APPROVAL);
  await run.compact();
  assert.match(run.sent[0].message.content, /Recorded: none yet/);
  assert.match(run.sent[0].message.content, /Next: Task 1\b/);
  assert.deepEqual(run.errors, []);
});

const compactEvent = (cwd, { branchEntries = [], firstKeptEntryId = "keep-1" } = {}) => ({
  type: "session_before_compact", reason: "threshold", willRetry: false, branchEntries, signal: new AbortController().signal,
  preparation: { firstKeptEntryId, messagesToSummarize: [], turnPrefixMessages: [], isSplitTurn: false,
    tokensBefore: 44000, fileOps: { read: new Set(["models.py"]), written: new Set(["tests/test_phase4.py"]),
      edited: new Set(["app.py"]) }, settings: {} },
});

test("during execution the guard writes the compaction summary itself, with no model call", async (context) => {
  const { cwd, errors, result, emit } = await approvedRun(context);
  gitInit(cwd);
  await result(taskStart(1), "brief: /w/task-1-brief.md\nbase: abc1234");
  const out = await emit(compactEvent(cwd));
  assert.equal(out?.compaction?.firstKeptEntryId, "keep-1");
  assert.equal(out.compaction.tokensBefore, 44000);
  const summary = out.compaction.summary;
  assert.match(summary, /written by the Phase 4 plan guard/);
  assert.ok(summary.includes(plan), summary);
  assert.match(summary, /Continue Task 1 from its brief \/w\/task-1-brief\.md/);
  assert.match(summary, /Uncommitted changes:/);
  assert.match(summary, /Files read: models\.py/);
  assert.match(summary, /Files changed: app\.py, tests\/test_phase4\.py/);
  assert.deepEqual(errors, []);
});

test("before approval, compaction is left to Pi", async (context) => {
  const { say, start, emit, errors, cwd } = await setup(context);
  await say(planning);
  await start(planning);
  assert.equal((await emit(compactEvent(cwd)))?.compaction, undefined);
  assert.deepEqual(errors, []);
});

test("after approval, planning-stage tool results leave the request but keep their place", async (context) => {
  const run = await setup(context);
  await run.say(planning);
  await run.start(planning);
  await writeFile(path.join(run.cwd, plan), twoTasks);
  const before = Date.now() - 1000;
  const planningCall = { role: "assistant", content: [{ type: "toolCall", id: "p1", name: "read", arguments: { path: "x" } }],
    api: "openai-completions", provider: "lmstudio", model: "m", usage: {}, stopReason: "toolUse", timestamp: before };
  const planningResult = { role: "toolResult", toolCallId: "p1", toolName: "read",
    content: [{ type: "text", text: "x".repeat(5000) }], isError: false, timestamp: before };
  await run.say("/skill:executing-plans " + APPROVAL);
  await run.start("/skill:executing-plans " + APPROVAL);
  const later = { ...planningResult, toolCallId: "e1", timestamp: Date.now() + 1000 };
  const loaded = await sdk.discoverAndLoadExtensions([extension], run.cwd, run.cwd);
  const runner = new sdk.ExtensionRunner(loaded.extensions, loaded.runtime, run.cwd, run.session, undefined);
  const out = await runner.emitContext([planningCall, planningResult, later]);
  assert.equal(out.length, 3);
  assert.equal(out[1].toolCallId, "p1");
  assert.match(out[1].content[0].text, /planning-stage result omitted/);
  assert.equal(out[2].content[0].text, "x".repeat(5000));
  assert.deepEqual(run.errors, []);
});

test("after approval, earlier stages' skill text and saved drafts leave the request", async (context) => {
  const run = await setup(context);
  await run.say(planning);
  await run.start(planning);
  await writeFile(path.join(run.cwd, plan), twoTasks);
  const before = Date.now() - 1000;
  const ask = "The Phase 4 design looks good. Proceed with planning.";
  const skillText = (name, file, body, prompt) => ({ role: "user", timestamp: before,
    content: [{ type: "text", text: `<skill name="${name}" location="${file}">\n${body}\n</skill>\n\n${prompt}` }] });
  const assistant = (name, args, timestamp) => ({ role: "assistant", content: [{ type: "toolCall", id: name, name, arguments: args }],
    api: "openai-completions", provider: "lmstudio", model: "m", usage: {}, stopReason: "toolUse", timestamp });
  const planSkill = skillText("writing-plans", writingPlans, "w".repeat(9000), ask);
  const saved = assistant("save_plan", { path: plan, content: "# Plan\n" + "p".repeat(8000) }, before);
  // Before approval the planning request is whole.
  const drafting = await run.runner.emitContext([planSkill, saved]);
  assert.equal((drafting ?? [planSkill, saved])[1].content[0].arguments.content.length, 8007);
  await run.say("/skill:executing-plans " + APPROVAL);
  await run.start("/skill:executing-plans " + APPROVAL);
  const after = Date.now() + 1000;
  const executing = { ...skillText("executing-plans", executingSkill.filePath, "e".repeat(9000), APPROVAL), timestamp: after };
  const edit = assistant("write", { path: "app.py", content: "a".repeat(8000) }, after);
  const loaded = await sdk.discoverAndLoadExtensions([extension], run.cwd, run.cwd);
  const runner = new sdk.ExtensionRunner(loaded.extensions, loaded.runtime, run.cwd, run.session, undefined);
  const out = await runner.emitContext([planSkill, saved, executing, edit]);
  assert.equal(out.length, 4);
  // 2026-11-27: these were about 5,500 tokens of the 17,000 an execution started with, and in 5 of 11 full
  // runs the final review crossed the compaction threshold by less than that.
  const text = out[0].content[0].text;
  assert.ok(text.startsWith(`<skill name="writing-plans" location="${writingPlans}">\n`), text.slice(0, 120));
  assert.match(text, /skill text omitted after the plan was approved/);
  assert.doesNotMatch(text, /wwww/);
  assert.ok(text.endsWith(`\n</skill>\n\n${ask}`), "the user's own words stay");
  assert.deepEqual(out[1].content[0].arguments, { path: plan, content: "[omitted after the plan was approved]" });
  assert.equal(out[1].content[0].id, "save_plan");
  assert.match(out[2].content[0].text, /eeee/, "the skill being executed stays");
  assert.equal(out[3].content[0].arguments.content.length, 8000, "execution-stage calls stay");
  assert.equal(planSkill.content[0].text.length > 9000, true, "the session's own messages are untouched");
  assert.equal(saved.content[0].arguments.content.length, 8007);
  assert.deepEqual(run.errors, []);
});

test("after approval, the last saved design stays in the request", async (context) => {
  const run = await setup(context);
  await run.say(planning);
  await run.start(planning);
  await writeFile(path.join(run.cwd, plan), twoTasks);
  const before = Date.now() - 1000;
  const call = (id, name, content) => ({ role: "assistant", timestamp: before, api: "openai-completions", provider: "lmstudio",
    model: "m", usage: {}, stopReason: "toolUse",
    content: [{ type: "toolCall", id, name, arguments: { path: `docs/superpowers/${id}.md`, content } }] });
  const firstDraft = call("specs/first", "save_design", "# Design\n" + "old ".repeat(700));
  const design = call("specs/final", "save_design", "# Design\nThe button says Save all.\n" + "d".repeat(2800));
  const saved = call("plans/plan", "save_plan", "# Plan\n" + "p".repeat(8000));
  await run.say("/skill:executing-plans " + APPROVAL);
  await run.start("/skill:executing-plans " + APPROVAL);
  const loaded = await sdk.discoverAndLoadExtensions([extension], run.cwd, run.cwd);
  const runner = new sdk.ExtensionRunner(loaded.extensions, loaded.runtime, run.cwd, run.session, undefined);
  const out = await runner.emitContext([firstDraft, design, saved]);
  // 2026-11-28: with every draft stubbed, 3 of 16 full runs built a button with a shorter label than the roadmap's.
  // Each plan had left the label out, and no execution request carried the design. In the 11 runs before, the
  // saved design was still in the request and all 11 got the label right.
  assert.equal(out[0].content[0].arguments.content, "[omitted after the plan was approved]", "an earlier draft goes");
  assert.match(out[1].content[0].arguments.content, /The button says Save all\./, "the design that was approved stays");
  assert.equal(out[2].content[0].arguments.content, "[omitted after the plan was approved]", "the plan comes back in task briefs");
  assert.deepEqual(run.errors, []);
});

test("completion names implementation files that are not committed yet", async (context) => {
  await fakeUv(context, 0);
  const { cwd, errors, result } = await approvedRun(context, { withGit: true });
  await writeFile(path.join(cwd, "app.py"), "app = 1\n");
  await mkdir(path.join(cwd, "tests"), { recursive: true });
  await writeFile(path.join(cwd, "tests/test_resolve.py"), "def test_x():\n    assert True\n");
  await result(taskDone(1), ledgerLine(1));
  const text = (await result(taskDone(2), ledgerLine(2))).content[1].text;
  // 2026-11-27: 3 of 6 runs with the finish check ended with route code or a test file uncommitted, so the
  // finish prompt did not mark the phase done.
  assert.match(text, /Not committed yet: app\.py, tests\/test_resolve\.py\./);
  assert.ok(text.includes("`git add app.py tests/test_resolve.py`"), text);
  assert.match(text, /will not mark the phase done/);
  // 2026-11-28: Mellum follows the last command it is given. One run of 25 saw the commit sentence, ran
  // review-package instead, and the phase was not marked done.
  assert.ok(text.trimEnd().endsWith("Next: commit them with `git add app.py tests/test_resolve.py` and then `git commit`."), text);
  assert.doesNotMatch(text, /review-package/, "the review command waits for the commit");
  assert.deepEqual(errors, []);
});

async function fakeUv(context, exitCode) {
  const bin = await mkdtemp(path.join(tmpdir(), "pi-fake-uv-"));
  context.after(() => rm(bin, { recursive: true, force: true }));
  await writeFile(path.join(bin, "uv"), `#!/bin/sh\necho "fake suite"\nexit ${exitCode}\n`, { mode: 0o755 });
  const saved = process.env.PATH;
  process.env.PATH = `${bin}:${saved}`;
  context.after(() => { process.env.PATH = saved; });
}

test("completion reports a green suite and gives Pi repo-relative final review paths", async (context) => {
  await fakeUv(context, 0);
  const { cwd, errors, result, call, emit, start } = await approvedRun(context, { withGit: true });
  const packageDir = ".pi/git/github.com/obra/superpowers";
  await mkdir(path.dirname(path.join(cwd, packageDir)), { recursive: true });
  await symlink(path.resolve(process.env.SUPERPOWERS_DIR), path.join(cwd, packageDir));
  const skillRoot = path.join(cwd, packageDir, "skills");
  const baseDir = path.join(skillRoot, "executing-plans");
  await start(APPROVAL, [{ ...executingSkill, baseDir, filePath: path.join(baseDir, "SKILL.md") }]);
  const base = git(cwd, "rev-parse", "HEAD");
  git(cwd, "-c", "user.email=t@localhost", "-c", "user.name=T", "commit", "-q", "--allow-empty", "-m", "implementation");
  await result(taskDone(1), ledgerLine(1));
  assert.equal((await call("read", { path: "app.py" }))?.block, undefined, "one task left: keep working");
  const completed = await result(taskDone(2), ledgerLine(2));
  assert.equal(completed?.content[0].text, ledgerLine(2));
  assert.match(completed.content[1].text, /Every task in the plan is recorded and the full test suite passes/);
  assert.doesNotMatch(completed.content[1].text, /Not committed yet/);
  const compacted = await emit(compactEvent(cwd));
  const script = path.join(skillRoot, "subagent-driven-development/scripts/review-package");
  const review = `'${script}' '${plan}' ${base} HEAD`;
  for (const text of [completed.content[1].text, compacted.compaction.summary]) {
    // 2026-11-28: the hand-off used to name code-reviewer.md, a template for a reviewer subagent. In a PyCharm
    // session Mellum read it seven times and the diff five, and never wrote a review.
    assert.ok(text.includes(`Next: the final review. Run \`${review}\` from the project root.`), text);
    assert.doesNotMatch(text, /code-reviewer\.md|finishing-a-development-branch/);
  }
  assert.ok(completed.content[1].text.endsWith("from the project root."), completed.content[1].text);
  const command = completed.content[1].text.match(/Run `([^`]+)`/)?.[1];
  assert.equal(command, review);
  const existing = path.join(cwd, ".superpowers/sdd/2026-11-25-p");
  await mkdir(existing, { recursive: true });
  await writeFile(path.join(existing, "plan-path"), "docs/other/2026-11-25-p.md\n");
  const output = execFileSync("bash", ["-c", command], { cwd, encoding: "utf8" });
  assert.match(output, /wrote .*: 1 commit\(s\)/);
  const packageResult = await result(command, output);
  const diff = `.superpowers/sdd/2026-11-25-p-plans/review-${git(cwd, "rev-parse", "--short", base)}..${git(cwd, "rev-parse", "--short", "HEAD")}.diff`;
  assert.ok(packageResult?.content[0].text.trimEnd().endsWith(`Next: \`read\` \`${diff}\`.`), packageResult?.content[0].text ?? output);
  assert.match(await readFile(path.join(cwd, diff), "utf8"), /# Review package:/);
  assert.equal(await result(taskDone(2), ledgerLine(2)), undefined, "duplicate completion adds no reminder");
  assert.equal(await call("read", { path: "tests/test_phase4.py" }), undefined);
  assert.equal(await call("bash", { command: "uv run --frozen python -m pytest tests" }), undefined);
  assert.equal(await call("bash", { command: "git status" }), undefined);
  assert.deepEqual(errors, []);
});

// An approved run at the start of the final review: git, the package under .pi/git as Pi installs it, an
// implementation commit, both tasks recorded and the review package really built. These tests do not run the
// real task-done, so the ledger it would have written is created here.
async function reviewRun(context, { suite = 0, change } = {}) {
  await fakeUv(context, suite);
  const run = await approvedRun(context, { withGit: true });
  const packageDir = ".pi/git/github.com/obra/superpowers";
  await mkdir(path.dirname(path.join(run.cwd, packageDir)), { recursive: true });
  await symlink(path.resolve(process.env.SUPERPOWERS_DIR), path.join(run.cwd, packageDir));
  const baseDir = path.join(run.cwd, packageDir, "skills/executing-plans");
  await run.start(APPROVAL, [{ ...executingSkill, baseDir, filePath: path.join(baseDir, "SKILL.md") }]);
  run.base = git(run.cwd, "rev-parse", "HEAD");
  if (change) await change(run);
  else git(run.cwd, "-c", "user.email=t@localhost", "-c", "user.name=T", "commit", "-q", "--allow-empty", "-m", "implementation");
  await run.result(taskDone(1), ledgerLine(1));
  run.completed = await run.result(taskDone(2), ledgerLine(2));
  // With a failing suite the last task's result gives no hand-off; the compaction summary still has the command.
  run.command = (run.completed?.content[1].text ?? (await run.emit(compactEvent(run.cwd))).compaction.summary)
    .match(/Run `([^`]+)`/)[1];
  run.packaged = await run.result(run.command, execFileSync("bash", ["-c", run.command], { cwd: run.cwd, encoding: "utf8" }));
  run.diff = run.packaged.content[0].text.match(/wrote (\S+\.diff):/)[1];
  await writeFile(path.join(run.cwd, path.dirname(run.diff), "progress.md"), `# SDD ledger — plan: ${plan}\n`);
  return run;
}
// `seen` is the next model request, which carries the read's result to the model. Pi runs every tool call of one
// assistant message before that, so a read and save_review can arrive as one batch.
const readResult = async (run, input, text, { id = "r1", isError = false, seen = true } = {}) => {
  const out = await run.runner.emitToolResult({
    type: "tool_result", toolCallId: id, toolName: "read", input, content: [{ type: "text", text }], isError });
  if (seen) await run.runner.emitContext([]);
  return out;
};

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

test("execution offers only the project's tools; a personal package's tools come back after the finish", async (context) => {
  // 2026-11-28: a PyCharm session carried two documentation-lookup tools from a personal Pi package in every
  // execution request. The 20 headless runs that measured this setup never had them.
  const first = await setup(context);
  const run = await setup(context, { cwd: first.cwd, session: first.session, activeTools: [...normalTools, "query-docs"] });
  await run.say(planning);
  await run.start(planning);
  await writeFile(path.join(run.cwd, plan), twoTasks);
  await run.say("/skill:executing-plans " + APPROVAL);
  await run.start("/skill:executing-plans " + APPROVAL);
  assert.deepEqual(run.activeTools(), [...normalTools, "save_review"]);
  await run.start("Continue.");
  assert.deepEqual(run.activeTools(), [...normalTools, "save_review"], "stable across turns");
  await run.say(FINISH);
  await run.start(FINISH);
  assert.deepEqual([...run.activeTools()].sort(), [...normalTools, "query-docs"].sort());
  assert.deepEqual([...first.errors, ...run.errors], []);
});

test("without a tool list in the project config, execution keeps every active tool", async (context) => {
  const first = await setup(context);
  const config = JSON.parse(await readFile(path.join(first.cwd, ".pi/project.json"), "utf8"));
  delete config.tools;
  await writeFile(path.join(first.cwd, ".pi/project.json"), JSON.stringify(config));
  const run = await setup(context, { cwd: first.cwd, session: first.session, activeTools: [...normalTools, "query-docs"] });
  await run.say(planning);
  await run.start(planning);
  await writeFile(path.join(run.cwd, plan), twoTasks);
  await run.say("/skill:executing-plans " + APPROVAL);
  await run.start("/skill:executing-plans " + APPROVAL);
  assert.deepEqual(run.activeTools(), [...normalTools, "query-docs", "save_review"]);
  assert.deepEqual([...first.errors, ...run.errors], []);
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

test("after a saved review the compaction summary carries it with the instruction to report and stop", async (context) => {
  const run = await reviewRun(context);
  await readResult(run, { path: run.diff }, "whole diff");
  await saveReview(run);
  const first = await summaryOf(run);
  assert.match(first, /Final review: ready with fixes at [0-9a-f]{7}\n/);
  assert.match(first, /Report this review to the user as it stands and stop for human verification\./);
  assert.deepEqual(run.errors, []);
});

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
  const later = await summaryOf(run);
  assert.match(later, /The final review is recorded \(`ready with fixes` at `[0-9a-f]{7}`\)\. Carry on with the user's latest request\./);
  assert.doesNotMatch(later, /stop for human verification/);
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

// Final review findings, 2026-11-28.
test("a review the last task's result did not open is opened by the package, and can be saved", async (context) => {
  // The suite failed at the last task-done, so no hand-off was given and nothing marked the review open. The
  // package was then recorded nowhere, and save_review asked for the package again without end.
  const run = await reviewRun(context, { suite: 1 });
  assert.equal(run.completed, undefined, "no hand-off with a failing suite");
  assert.ok(run.packaged.content[0].text.trimEnd().endsWith(`Next: \`read\` \`${run.diff}\`.`), run.packaged.content[0].text);
  const read = await readResult(run, { path: run.diff }, "whole diff");
  assert.match(read.content.at(-1).text, /^Next: call `save_review`\./);
  assert.match((await saveReview(run)).content[0].text, /^Final review: ready with fixes at /);
  assert.deepEqual(run.errors, []);
});

test("a package built before the last task is recorded is not the review's", async (context) => {
  const run = await approvedRun(context, { withGit: true });
  await run.result(taskDone(1), ledgerLine(1));
  const early = await run.result("'/s/review-package' 'p.md' abc HEAD", `wrote ${run.cwd}/.superpowers/sdd/p/review-a..b.diff: 1 commit(s), 10 bytes`);
  assert.ok(early.content[0].text.endsWith("Use `read` with the repo-relative path `.superpowers/sdd/p/review-a..b.diff`."), early.content[0].text);
  assert.deepEqual(run.errors, []);
});

test("the verdict must be a word of the reply: `ready` inside `already` does not report the review", async (context) => {
  const run = await reviewRun(context);
  await readResult(run, { path: run.diff }, "whole diff");
  await saveReview(run, { ...review, verdict: "ready", findings: [] });
  await ended(run, "I have already committed the docs.");
  assert.equal(reviewNotes(await run.start("Anything else?")).length, 1);
  await ended(run, "The review's verdict was: ready.");
  assert.deepEqual(reviewNotes(await run.start("Thanks.")), []);
  assert.deepEqual(run.errors, []);
});

test("a later review needs the diff in the request too", async (context) => {
  const run = await savedRun(context);
  const dropped = { branchEntries: [readEntry("e1", "r1"), readEntry("keep-1", "other")], firstKeptEntryId: "keep-1" };
  await run.emit(compactEvent(run.cwd, dropped));
  await assert.rejects(() => saveReview(run, { ...review, verdict: "not ready" }), /Next: `read` `/);
  assert.deepEqual(run.errors, []);
});

// Second review findings, 2026-11-28.
test("a package that ends behind HEAD does not count for HEAD", async (context) => {
  const run = await reviewRun(context);
  git(run.cwd, "-c", "user.email=t@localhost", "-c", "user.name=T", "commit", "-q", "--allow-empty", "-m", "newest");
  const behind = run.command.replace(/ HEAD$/, " HEAD~1");
  const packaged = await run.result(behind, execFileSync("bash", ["-c", behind], { cwd: run.cwd, encoding: "utf8" }));
  // The newest commit is not in that package: the next step is the package for HEAD, not a read.
  assert.ok(packaged.content[0].text.trimEnd().endsWith(`Run \`${run.command}\` from the project root.`), packaged.content[0].text);
  const diff = packaged.content[0].text.match(/wrote (\S+\.diff):/)[1];
  await readResult(run, { path: diff }, "whole diff");
  await assert.rejects(() => saveReview(run), /Next: the final review\. Run `/);
  assert.deepEqual(run.errors, []);
});

test("a read and save_review in one batch: the verdict waits until the model has seen the diff", async (context) => {
  const run = await reviewRun(context);
  await readResult(run, { path: run.diff }, "whole diff", { seen: false });
  await assert.rejects(() => saveReview(run), /The diff's read has not reached you yet\. Look at its result first\. Next: call `save_review`\./);
  await run.runner.emitContext([]);
  assert.match((await saveReview(run)).content[0].text, /^Final review:/);
  assert.deepEqual(run.errors, []);
});

test("a diff with a line too long for read gets no verdict, and Pi is told to say so", async (context) => {
  const run = await reviewRun(context);
  await readResult(run, { path: run.diff }, "x\n\n[Showing lines 1-11 of 40 (50.0KB limit). Use offset=12 to continue.]");
  const notice = `[Line 12 is 52.0KB, exceeds 50.0KB limit. Use bash: sed -n '12p' ${run.diff} | head -c 51200]`;
  const stuck = await readResult(run, { path: run.diff, offset: 12 }, notice, { id: "r2" });
  assert.ok(stuck.content.at(-1).text.startsWith(`Line 12 of \`${run.diff}\` is too long for \`read\``), stuck.content.at(-1).text);
  await assert.rejects(() => saveReview(run), /no verdict can be saved\. Tell the user and stop for human verification\.$/);
  assert.deepEqual(run.errors, []);
});

test("with the approved plan gone, save_review says so and accepts nothing", async (context) => {
  const run = await reviewRun(context);
  await readResult(run, { path: run.diff }, "whole diff");
  await rm(path.join(run.cwd, plan));
  await assert.rejects(() => saveReview(run), new RegExp(`The approved plan ${plan.replaceAll(".", "\\.")} is missing`));
  assert.deepEqual(run.errors, []);
});

test("with nothing committed since approval there is no diff, and the hand-off says what to do", async (context) => {
  await fakeUv(context, 0);
  const run = await approvedRun(context, { withGit: true });
  await run.result(taskDone(1), ledgerLine(1));
  const text = (await run.result(taskDone(2), ledgerLine(2))).content.at(-1).text;
  assert.match(text, /Nothing has been committed since the plan was approved, so there is no diff to review\./);
  assert.ok(text.endsWith("If there are none, tell the user and stop for human verification."), text);
  await assert.rejects(() => saveReview(run), /Nothing has been committed since the plan was approved/);
  assert.deepEqual(run.errors, []);
});

test("a reply that states another verdict does not report the saved one", async (context) => {
  const run = await reviewRun(context);
  await readResult(run, { path: run.diff }, "whole diff");
  await saveReview(run, { ...review, verdict: "ready", findings: [] });
  await ended(run, "The verdict is not ready.");
  assert.equal(reviewNotes(await run.start("Anything else?")).length, 1);
  assert.deepEqual(run.errors, []);
});

// 2026-11-28, a PyCharm session: a task's commit swept in the staged deletion of two documents (1,017 lines), the
// review diff came to 70KB where 5KB is usual, one read could not hold it, and each compaction dropped what had
// been read. The review went round until it was stopped.
test("the review reads a diff of the project's implementation files only", async (context) => {
  const run = await reviewRun(context, { change: async ({ cwd }) => {
    await mkdir(path.join(cwd, "docs"), { recursive: true });
    await writeFile(path.join(cwd, "docs/notes.md"), "a long document\n".repeat(400));
    await writeFile(path.join(cwd, "app.py"), "app = 1\n");
    git(cwd, "add", "docs/notes.md", "app.py");
    git(cwd, "-c", "user.email=t@localhost", "-c", "user.name=T", "commit", "-q", "-m", "implementation");
  } });
  const said = run.packaged.content[0].text;
  // The result names only the file to read. With the package named first, 1 of 4 runs read that one instead.
  const scoped = run.diff;
  assert.match(scoped, /\.implementation\.diff$/);
  assert.match(said, new RegExp(`^wrote ${scoped.replaceAll(".", "\\.")}: 1 commit\\(s\\), \\d+ bytes$`, "m"));
  assert.equal(said.split(".diff").length - 1, 2, "no other diff is named");
  assert.ok(said.trimEnd().endsWith(`Next: \`read\` \`${scoped}\`.`), said);
  const body = await readFile(path.join(run.cwd, scoped), "utf8");
  assert.match(body, /^# Review package: \S+\.\.HEAD\n/);
  assert.match(body, /\+app = 1/);
  assert.doesNotMatch(body, /a long document|notes\.md/);
  assert.match(body, /## Commits\n[0-9a-f]+ implementation\n/);
  assert.ok(body.length < 1500, "the documents are not in it");
  const whole = await readFile(path.join(run.cwd, scoped.replace(".implementation.diff", ".diff")), "utf8");
  assert.match(whole, /a long document/, "the package itself is untouched");
  await readResult(run, { path: scoped }, body);
  assert.match((await saveReview(run)).content[0].text, /^Final review: ready with fixes at /);
  assert.deepEqual(run.errors, []);
});

test("a diff that cannot stay in the request ends the review with no verdict", async (context) => {
  const run = await reviewRun(context);
  const dropped = (id) => ({ branchEntries: [readEntry("e1", id), readEntry("keep-1", "other")], firstKeptEntryId: "keep-1" });
  // One read could not hold it, and a compaction then drops that read: it will not fit.
  await readResult(run, { path: run.diff }, "x\n\n[Showing lines 1-858 of 1211 (50.0KB limit). Use offset=859 to continue.]");
  const summary = await summaryOf(run, dropped("r1"));
  const stop = `\`${run.diff}\` is too large to stay in the request, so it cannot be reviewed here and no verdict can be saved. Tell the user and stop for human verification.`;
  assert.ok(summary.includes(stop), summary);
  assert.doesNotMatch(summary, /Next: `read`/);
  await assert.rejects(() => saveReview(run), /too large to stay in the request/);
  const reread = await readResult(run, { path: run.diff }, "whole diff", { id: "r2" });
  assert.ok(reread.content.at(-1).text.includes("too large to stay in the request"), "reading it again changes nothing");
  // A new package starts over.
  await run.result(run.command, execFileSync("bash", ["-c", run.command], { cwd: run.cwd, encoding: "utf8" }));
  assert.ok((await summaryOf(run)).includes(`Next: \`read\` \`${run.diff}\`.`));
  assert.deepEqual(run.errors, []);
});

test("a diff that fitted in one read gets one more read after a compaction, then the same stop", async (context) => {
  const run = await reviewRun(context);
  const dropped = (id) => ({ branchEntries: [readEntry("e1", id), readEntry("keep-1", "other")], firstKeptEntryId: "keep-1" });
  await readResult(run, { path: run.diff }, "whole diff");
  assert.ok((await summaryOf(run, dropped("r1"))).includes(`Next: \`read\` \`${run.diff}\`.`));
  await readResult(run, { path: run.diff }, "whole diff", { id: "r2" });
  assert.match(await summaryOf(run, dropped("r2")), /too large to stay in the request/);
  assert.deepEqual(run.errors, []);
});

test("with every task recorded but a failing suite, Pi keeps working", async (context) => {
  await fakeUv(context, 1);
  const { errors, result, call } = await approvedRun(context);
  await result(taskDone(1), ledgerLine(1));
  await result(taskDone(2), ledgerLine(2));
  assert.equal((await call("edit", { path: "app.py", edits: [] }))?.block, undefined);
  assert.deepEqual(errors, []);
});

test("the phase comes from the prompt: a Phase 5 design turn is guarded and named as Phase 5", async (context) => {
  const { errors, say, start, call } = await setup(context);
  const five = "Use Superpowers to brainstorm Phase 5 in specs/roadmap.md and save the design under docs/superpowers/specs/.";
  await say(five);
  await start(five);
  const refused = await call("edit", editModel);
  assert.equal(refused?.block, true);
  assert.match(refused.reason, /Phase 5 approval guard/);
  assert.doesNotMatch(refused.reason, /Phase 4/);
  assert.deepEqual(errors, []);
});

test("a reworded planning prompt still starts the planning stage", async (context) => {
  const { errors, say, start, call } = await setup(context);
  await say(brainstorm);
  await start(brainstorm);
  const reworded = "The Phase 4 design looks good. Please proceed with planning.";
  await say(reworded);
  await start(reworded);
  const refused = await call("edit", editModel);
  assert.match(refused.reason, /only writes the plan/);
  assert.deepEqual(errors, []);
});

test("without a project config the guard does nothing", async (context) => {
  const { errors, say, start, call } = await setup(context, { noConfig: true });
  await say(brainstorm);
  await start(brainstorm);
  assert.equal((await call("edit", editModel))?.block, undefined);
  assert.deepEqual(errors, []);
});
