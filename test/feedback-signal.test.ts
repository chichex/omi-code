import assert from "node:assert/strict";
import { test } from "node:test";
import { isFeedbackCategory } from "../src/feedback/protocol.ts";
import { FeedbackDetector } from "../src/feedback/signal.ts";
import { feedbackReport } from "../src/feedback/template.ts";

const human = (text: string) => ({ source: "interactive", text });
const fail = (toolName: string) => ({ toolName, isError: true, durationMs: 5 });

test("recognizes explicit OMI complaints, not routine, mixed or quoted content", () => {
	const detector = new FeedbackDetector();
	assert.equal(detector.input(human("OMI sigue fallando al ejecutar comandos!"), 0), "commands");
	assert.equal(detector.input(human("OMI Code keeps failing to edit files."), 0), "editing");
	assert.equal(detector.input(human("Omi sigue fallando al buscar archivos."), 0), "search");
	for (const text of ["probá de nuevo", "todo mal", "el proyecto no compila", "¿OMI sigue fallando al ejecutar comandos?", '"OMI sigue fallando al ejecutar comandos"', "OMI sigue fallando al ejecutar comandos\n/home/ana/private.txt", "OMI sigue fallando al ejecutar comandos; token=ghp_example", "show an example: OMI Code keeps failing to edit files", "OMI sigue fallando al ejecutar comandos https://example.com", "`OMI sigue fallando al ejecutar comandos`", "    OMI sigue fallando al ejecutar comandos", "OMI sigue fallando al ejecutar comandos\u202e", "OMI no sigue fallando al ejecutar comandos"]) {
		assert.equal(detector.input(human(text), 0), undefined, text);
	}
	const complaint = human("OMI sigue fallando al ejecutar comandos");
	assert.equal(detector.input({ ...complaint, source: "extension" }, 0), undefined);
	assert.equal(detector.input({ ...complaint, source: "rpc" }, 0), undefined);
	assert.equal(detector.input({ ...complaint, streamingBehavior: "steer" }, 0), undefined);
	assert.equal(detector.input({ ...complaint, images: [{}] }, 0), undefined);
});

test("a clear rejection requires recent repeated, actually executed failures of one category", () => {
	const detector = new FeedbackDetector();
	const reject = human("Esto sigue fallando!");
	detector.tool(fail("edit"), 10);
	assert.equal(detector.input(reject, 11), undefined);
	detector.tool({ ...fail("edit"), parentToolCallId: "nested" }, 12);
	detector.tool({ toolName: "edit", isError: true }, 13);
	assert.equal(detector.input(reject, 14), undefined);
	detector.tool(fail("write"), 15);
	assert.equal(detector.input(human("probá de nuevo"), 16), undefined);
	assert.equal(detector.input(reject, 17), "editing");
	assert.equal(detector.input(reject, 18), undefined, "candidate consumes its evidence");
	detector.tool(fail("bash"), 19);
	detector.tool(fail("grep"), 20);
	assert.equal(detector.input(reject, 21), undefined);
	detector.tool(fail("find"), 22);
	detector.tool({ ...fail("grep"), isError: false }, 23);
	assert.equal(detector.input(reject, 24), undefined);
	detector.finishTurn();
	detector.tool(fail("grep"), 25);
	detector.tool(fail("find"), 26);
	assert.equal(detector.input(reject, 300_027), undefined, "expires old evidence");
	detector.finishTurn();
	detector.tool(fail("bash"), 300_028);
	detector.tool(fail("bash"), 300_029);
	assert.equal(detector.input({ source: "extension", text: "test" }, 300_030), undefined);
	assert.equal(detector.input(reject, 300_031), undefined, "non-human input drops the evidence");
});

test("mixed failure categories are ambiguous regardless of completion order or intervening success", () => {
	for (const tools of [["edit", "write", "grep", "find"], ["find", "grep", "write", "edit"]]) {
		const detector = new FeedbackDetector();
		detector.tool(fail(tools[0]!), 1);
		detector.tool(fail(tools[1]!), 2);
		detector.tool({ ...fail("ls"), isError: false }, 3);
		detector.tool(fail(tools[2]!), 4);
		detector.tool(fail(tools[3]!), 5);
		detector.finishTurn();
		assert.equal(detector.input(human("Esto sigue fallando"), 6), undefined);
		detector.tool(fail("edit"), 7);
		detector.tool(fail("write"), 8);
		detector.finishTurn();
		assert.equal(detector.input(human("Otra vez falló"), 9), "editing", "only the mixed turn is discarded");
	}
});

test("an intervening turn with no matching tool activity invalidates old failures", () => {
	const detector = new FeedbackDetector();
	detector.tool(fail("write"), 10);
	detector.tool(fail("edit"), 11);
	detector.finishTurn();
	assert.equal(detector.input(human("Contame sobre TypeScript"), 12), undefined);
	detector.finishTurn();
	assert.equal(detector.input(human("Otra vez falló"), 13), undefined);
});

test("builds actionable issues from a closed set, never from tool or chat content", () => {
	const detector = new FeedbackDetector();
	const raw = { input: "cat /home/ana/.env", result: "let secret = 'ghp_example'; ana@example.com" };
	const observed = { ...fail("bash"), ...raw };
	detector.tool(observed, 2);
	detector.tool(observed, 3);
	const category = detector.input(human("This still keeps failing!"), 4);
	assert.ok(category === "commands");
	const report = feedbackReport(category);
	assert.equal(report.title, "[Automatic feedback] Command execution failures");
	assert.match(report.body, /timeout|exit status/i);
	assert.doesNotMatch(JSON.stringify(report), /ana|example|private|still keeps failing/);
	assert.equal(isFeedbackCategory("/home/ana/.env"), false);
	assert.equal(isFeedbackCategory("__proto__"), false);
	assert.equal(isFeedbackCategory({ category: "commands", body: "untrusted" }), false);
});
