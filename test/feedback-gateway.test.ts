import assert from "node:assert/strict";
import { test } from "node:test";
import { feedbackGateway, officialFeedbackGateway } from "../src/feedback/gateway.ts";

const origin = "https://feedback.example";
const url = "https://github.com/chichex/omi-code/issues/123";
const signal = new AbortController().signal;
const receipt = (body = url) => new Response(body, { status: 201, headers: { "content-type": "text/plain; charset=utf-8" } });

test("sends only the category to the pinned HTTPS endpoint, without credentials or redirects", async () => {
	let calls = 0;
	const gateway = feedbackGateway(origin, async (input, init) => {
		calls++;
		const request = new Request(input, init);
		assert.equal(request.url, `${origin}/v1/feedback`);
		assert.equal(request.method, "POST");
		assert.equal(request.credentials, "omit");
		assert.equal(request.redirect, "error");
		assert.deepEqual([...request.headers], [["content-type", "text/plain; charset=utf-8"]]);
		assert.equal(await request.text(), "editing");
		return receipt();
	})!;
	assert.equal(await gateway.publish("editing", signal), url);
	assert.equal(calls, 1);
});

test("production has no origin; unusable origins and arbitrary input never go out", async () => {
	assert.equal(officialFeedbackGateway(), undefined);
	const send = async () => assert.fail("unexpected fetch");
	for (const target of [undefined, "http://feedback.example", `${origin}/path`, `${origin}?`, "https://user@feedback.example"]) {
		assert.equal(feedbackGateway(target, send), undefined);
	}
	const gateway = feedbackGateway(origin, send)!;
	for (const input of [undefined, "commands\n/home/ana/private.ts", { category: "commands" }, "__proto__"]) {
		await assert.rejects(gateway.publish(input, signal), /No se pudo confirmar/);
	}
});

test("rejects unexpected status, redirects, wrong issue URLs and oversized or malformed receipts without retry", async () => {
	const replies = [
		() => new Response(null, { status: 307, headers: { location: "https://other.example/v1/feedback" } }),
		() => new Response(url, { status: 200 }),
		() => new Response(JSON.stringify({ url }), { status: 201, headers: { "content-type": "application/json" } }),
		() => receipt("https://github.com/other/repo/issues/123"), () => receipt(`${url}\n`), () => receipt(`${url}?other=x`),
		() => receipt("x".repeat(129)),
		() => { throw new Error("private failure details"); },
	];
	for (const reply of replies) {
		let calls = 0;
		const gateway = feedbackGateway(origin, async () => { calls++; return reply(); })!;
		await assert.rejects(gateway.publish("commands", signal), { message: "No se pudo confirmar la publicación del feedback." });
		assert.equal(calls, 1);
	}
});

test("passes its own deadline to the transport and never retries when it expires", async t => {
	const clock = new AbortController();
	t.mock.method(AbortSignal, "timeout", (ms: number) => { assert.equal(ms, 8000); return clock.signal; });
	let calls = 0;
	const gateway = feedbackGateway(origin, async (_input, init) => {
		calls++;
		const transportSignal = init?.signal;
		assert.ok(transportSignal && !transportSignal.aborted);
		return new Promise<Response>((_resolve, reject) => {
			transportSignal.addEventListener("abort", () => reject(transportSignal.reason), { once: true });
		});
	})!;
	const result = assert.rejects(gateway.publish("commands", signal), /No se pudo confirmar/);
	clock.abort();
	await result;
	assert.equal(calls, 1);
});

test("honors cancellation before sending and discards a receipt that arrives after cancellation", async () => {
	const control = new AbortController();
	let calls = 0;
	const gateway = feedbackGateway(origin, async (_input, init) => {
		calls++;
		control.abort();
		assert.equal(init?.signal?.aborted, true);
		return receipt();
	})!;
	await assert.rejects(gateway.publish("commands", control.signal));
	await assert.rejects(gateway.publish("commands", control.signal));
	assert.equal(calls, 1);
});
