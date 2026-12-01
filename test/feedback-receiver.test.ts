import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { feedbackGateway } from "../src/feedback/gateway.ts";
import { feedbackReceiver, type FeedbackReceiverPorts } from "../src/feedback/receiver.ts";

const origin = "https://feedback.example";
const path = "/v1/feedback";
const issue = "https://github.com/chichex/omi-code/issues/42";
const mediaType = "text/plain; charset=utf-8";
const signal = new AbortController().signal;
const post = (body: NonNullable<RequestInit["body"]> = "commands", url = origin + path, type = mediaType, cancel?: AbortSignal) =>
	new Request(url, { method: "POST", headers: { "content-type": type }, body, signal: cancel, duplex: "half" } as RequestInit);

test("the client and receiver use a fixed template and canonical public capability after admission", async () => {
	for (const [category, area, triage] of [
		["commands", "Command execution", /runner timeouts, exit status/],
		["editing", "File editing", /edit conflicts and write errors/],
		["search", "Workspace search", /search tools cannot complete/],
	] as const) {
		const calls: string[] = [];
		let published: Parameters<NonNullable<FeedbackReceiverPorts["createPublicIssue"]>> | undefined;
		const receive = feedbackReceiver({
			async reserve(input) { calls.push(input); return true; },
			async createPublicIssue(...args) { calls.push("create"); published = args; return issue; },
		});
		const gateway = feedbackGateway(origin, async (input, init) => receive(new Request(input, init)))!;
		assert.equal(await gateway.publish(category, signal), issue);
		assert.deepEqual(calls, [category, "create"]);
		assert.ok(published);
		const [target, report] = published;
		assert.deepEqual(target, { id: "R_kgDOVklDQA", name: "chichex/omi-code", visibility: "PUBLIC" });
		assert.equal(report.title, `[Automatic feedback] ${area} failures`);
		assert.match(report.body, triage);
		assert.match(report.body, /No session or workspace content was attached/);
	}
});

test("rejects invalid requests before touching the quota or publisher", async () => {
	const forbidden = async () => assert.fail("invalid request reached a service port");
	const receive = feedbackReceiver({ reserve: forbidden, createPublicIssue: forbidden });
	const encoder = new TextEncoder();
	const oversized = new ReadableStream<Uint8Array>({ start(controller) {
		controller.enqueue(encoder.encode("commands"));
		controller.enqueue(encoder.encode("x".repeat(64)));
		controller.close();
	} });
	const cases = [
		[new Request(origin + path), 405], [post("commands", origin + path + "?repo=other"), 404],
		[post("commands", "http://feedback.example" + path), 404], [post("commands", origin + "/v2/feedback"), 404],
		[post('{"repo":"other","category":"commands"}', origin + path, "application/json"), 415],
		[post("commands\n"), 400], [post("\uFEFFcommands"), 400], [post(new Uint8Array([0xff])), 400],
		[post("__proto__"), 400], [post(""), 400], [post(oversized), 413],
	] as const;
	for (const [request, status] of cases) assert.equal((await receive(request)).status, status, request.url);
});

test("missing or denied admission and missing publication capability cannot create a report", async () => {
	const calls: string[] = [];
	const reserve = async () => { calls.push("reserve"); return true; };
	const createPublicIssue = async () => { calls.push("create"); return issue; };
	for (const ports of [{}, { reserve }, { createPublicIssue }]) {
		assert.equal((await feedbackReceiver(ports)(post())).status, 503);
		assert.deepEqual(calls, []);
	}
	const unavailable = await feedbackReceiver({ reserve: async () => { throw new Error("private storage error"); }, createPublicIssue })(post());
	assert.equal(unavailable.status, 503);
	assert.equal(await unavailable.text(), "");
	const denied = await feedbackReceiver({ reserve: async () => false, createPublicIssue })(post());
	assert.equal(denied.status, 429);
	assert.equal(await denied.text(), "");
	assert.deepEqual(calls, []);
});

test("concurrent attempts share one reservation; a lost response never retries or restores it", async () => {
	let reserved = false, writes = 0;
	const receive = feedbackReceiver({
		async reserve() { if (reserved) return false; reserved = true; return true; },
		async createPublicIssue() { writes++; throw new Error("response lost with private details"); },
	});
	const responses = await Promise.all([receive(post()), receive(post("editing"))]);
	assert.deepEqual(responses.map(response => response.status).sort(), [429, 502]);
	for (const response of responses) assert.equal(await response.text(), "");
	assert.equal((await receive(post())).status, 429);
	assert.equal(writes, 1);
});

test("enforces its deadline even if an admission or publication port remains pending", async t => {
	let deadline: AbortController;
	t.mock.method(AbortSignal, "timeout", (ms: number) => {
		assert.equal(ms, 8000);
		return deadline.signal;
	});
	for (const port of ["admission", "publication"]) {
		deadline = new AbortController();
		let started!: () => void;
		const entered = new Promise<void>(resolve => { started = resolve; });
		const stall = () => { started(); return new Promise<never>(() => {}); };
		let writes = 0;
		const receive = feedbackReceiver({
			reserve: async () => port === "admission" ? stall() : true,
			createPublicIssue: async () => { writes++; return stall(); },
		});
		const pending = receive(post());
		await entered;
		deadline.abort();
		const result = await Promise.race([pending.then(response => response.status), setImmediate("did not time out")]);
		assert.equal(result, port === "admission" ? 503 : 502);
		assert.equal(writes, port === "admission" ? 0 : 1);
	}
});

test("checks cancellation after reserving and rejects an invalid receipt without retry", async () => {
	const control = new AbortController();
	let writes = 0;
	const receive = feedbackReceiver({ reserve: async () => { control.abort(); return true; },
		createPublicIssue: async () => { writes++; return issue; } });
	assert.equal((await receive(post("commands", origin + path, mediaType, control.signal))).status, 503);
	assert.equal(writes, 0);
	const unexpected = feedbackReceiver({ reserve: async () => true,
		createPublicIssue: async () => { writes++; return "https://github.com/other/repo/issues/42"; } });
	assert.equal((await unexpected(post())).status, 502);
	assert.equal(writes, 1);
});
