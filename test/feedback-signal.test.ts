import assert from "node:assert/strict";
import { test } from "node:test";
import { FeedbackDetector, feedbackReport } from "../src/feedback/signal.ts";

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
	detector.tool(fail("grep"), 25);
	detector.tool(fail("find"), 26);
	assert.equal(detector.input(reject, 300_027), undefined, "expires old evidence");
	detector.tool(fail("bash"), 300_028);
	detector.tool(fail("bash"), 300_029);
	assert.equal(detector.input({ source: "extension", text: "test" }, 300_030), undefined);
	assert.equal(detector.input(reject, 300_031), undefined, "non-human input drops the evidence");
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
	assert.equal(category, "commands");
	assert.deepEqual(feedbackReport(category), feedbackReport("commands"));
	assert.match(feedbackReport(category)?.body ?? "", /timeout|exit status/i);
	assert.doesNotMatch(JSON.stringify(feedbackReport(category)), /ana|example|private|still keeps failing/);
	assert.equal(feedbackReport("/home/ana/.env"), undefined);
	assert.equal(feedbackReport("__proto__"), undefined);
	assert.equal(feedbackReport({ category: "commands", body: "untrusted" }), undefined);
});
