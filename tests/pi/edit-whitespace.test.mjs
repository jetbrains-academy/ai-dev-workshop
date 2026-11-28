import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import extension, { fileText } from "../../pi-extensions/edit-whitespace.ts";

// The file as it is, and the old text Mellum sent 16 times in a row on 2026-11-28: one blank line where the file
// has two. In 61 full runs that week, 49 of 191 failed edits differed from the file only in whitespace, 30 of
// them in one run that lost 190 seconds to the same edit.
const FILE = "from itertools import count\n\n\n@dataclass\nclass Item:\n    name: str\n    id: int = field(init=False)\n\n\nitems: list[Item] = [\n    Item(\"a\"),\n]\n";
const SENT = "    id: int = field(init=False)\n\nitems: list[Item] = [";
const REAL = "    id: int = field(init=False)\n\n\nitems: list[Item] = [";

test("old text that differs only in whitespace is replaced by the file's own text", () => {
  assert.equal(fileText(FILE, SENT), REAL);
  assert.equal(fileText(FILE, "class Item:\n  name: str\n  id: int = field(init=False)"),
    "class Item:\n    name: str\n    id: int = field(init=False)", "indentation inside the text");
  assert.equal(fileText(FILE, "class Item:\r\n    name: str"), "class Item:\n    name: str", "line endings");
});

test("old text that is already in the file, or is not there at all, is left alone", () => {
  assert.equal(fileText(FILE, REAL), undefined);
  assert.equal(fileText(FILE, "class Thing:\n    name: str"), undefined);
  assert.equal(fileText(FILE, "  \n "), undefined, "nothing but whitespace");
  assert.equal(fileText(FILE, "id:int = field(init=False)"), undefined, "a missing space is not a whitespace difference");
});

test("old text that fits in more than one place is left alone", () => {
  const twice = "a = 1\n\n\nb = 2\n" + "x\n" + "a = 1\n\nb = 2\n";
  assert.equal(fileText(twice + "a = 1\n \nb = 2\n", "a = 1\nb = 2"), undefined);
});

test("whitespace at the ends of the old text has to be in the file as sent", () => {
  // The new text was written to follow the same ends, so guessing them would add or drop a line.
  assert.equal(fileText(FILE, "class Item:\n  name: str\n"), "class Item:\n    name: str\n");
  assert.equal(fileText(FILE, "\n\nclass Item:\n  name: str"), undefined, "the file has no blank line before the class");
  assert.equal(fileText(FILE, "        name: str\n  id: int"), undefined, "the first line's indentation is an end too");
});

async function project(context) {
  const cwd = await mkdtemp(path.join(tmpdir(), "pi-edit-whitespace-"));
  context.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(path.join(cwd, "models.py"), FILE);
  const handlers = new Map();
  extension({ on: (name, handler) => handlers.set(name, handler) });
  return { cwd, call: handlers.get("tool_call"), result: handlers.get("tool_result") };
}

test("an edit call is repaired in place before it runs, and its result says so", async (context) => {
  const { cwd, call, result } = await project(context);
  const input = { path: "models.py", edits: [{ oldText: SENT, newText: "    id: int = field(init=False)\n    done: bool = False\n\nitems: list[Item] = [" },
    { oldText: "from itertools import count", newText: "from itertools import count, chain" }] };
  assert.equal(await call({ type: "tool_call", toolName: "edit", toolCallId: "e1", input }, { cwd }), undefined, "nothing is blocked");
  assert.equal(input.edits[0].oldText, REAL);
  assert.equal(input.edits[1].oldText, "from itertools import count", "an exact match is untouched");
  const done = await result({ type: "tool_result", toolName: "edit", toolCallId: "e1", input, isError: false,
    content: [{ type: "text", text: "Successfully replaced 2 block(s) in models.py." }] }, { cwd });
  assert.deepEqual(done.content.map((part) => part.text), ["Successfully replaced 2 block(s) in models.py.",
    "The old text of 1 edit differed from models.py only in whitespace; the file's own text was used."]);
  assert.equal(await result({ type: "tool_result", toolName: "edit", toolCallId: "e1", input, isError: false, content: [] }, { cwd }),
    undefined, "said once");
  assert.equal(await readFile(path.join(cwd, "models.py"), "utf8"), FILE, "the extension itself writes nothing");
});

test("other tools, missing files, absolute paths inside the project and odd input", async (context) => {
  const { cwd, call, result } = await project(context);
  const absolute = { path: path.join(cwd, "models.py"), edits: [{ oldText: SENT, newText: "x" }] };
  await call({ type: "tool_call", toolName: "edit", toolCallId: "e2", input: absolute }, { cwd });
  assert.equal(absolute.edits[0].oldText, REAL);
  for (const input of [{ path: "missing.py", edits: [{ oldText: SENT, newText: "x" }] }, { path: "models.py" },
    { path: "models.py", edits: "not a list" }, { path: 7, edits: [] }, { path: "models.py", edits: [{ oldText: 3 }, null] }]) {
    const before = JSON.stringify(input);
    assert.equal(await call({ type: "tool_call", toolName: "edit", toolCallId: "e3", input }, { cwd }), undefined);
    assert.equal(JSON.stringify(input), before);
  }
  const write = { path: "models.py", content: SENT };
  await call({ type: "tool_call", toolName: "write", toolCallId: "e4", input: write }, { cwd });
  assert.equal(write.content, SENT);
  assert.equal(await result({ type: "tool_result", toolName: "edit", toolCallId: "e3", input: {}, isError: true, content: [] }, { cwd }), undefined);
});

const needsPi = { skip: !process.env.PI_PACKAGE_DIR && "set PI_PACKAGE_DIR as shown in pi-extension.md" };
test("Pi's own edit tool then applies the repaired call", needsPi, async (context) => {
  const { pathToFileURL } = await import("node:url");
  const sdk = await import(pathToFileURL(path.join(process.env.PI_PACKAGE_DIR, "dist/index.js")).href);
  const { cwd, call } = await project(context);
  const input = { path: "models.py", edits: [{ oldText: SENT, newText: "    id: int = field(init=False)\n    done: bool = False\n\n\nitems: list[Item] = [" }] };
  await assert.rejects(() => sdk.createEditTool(cwd).execute("raw", structuredClone(input), undefined, undefined), /Could not find/);
  await call({ type: "tool_call", toolName: "edit", toolCallId: "e9", input }, { cwd });
  await sdk.createEditTool(cwd).execute("fixed", input, undefined, undefined);
  assert.equal(await readFile(path.join(cwd, "models.py"), "utf8"), FILE.replace("    id: int = field(init=False)\n", "    id: int = field(init=False)\n    done: bool = False\n"));
});
