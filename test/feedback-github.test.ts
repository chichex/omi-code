import assert from "node:assert/strict";
import { test } from "node:test";
import type { Runner } from "../src/core/exec.ts";
import { feedbackGitHub } from "../src/feedback/github.ts";
import { feedbackReport } from "../src/feedback/signal.ts";

const account = { id: "U_test", login: "example-user" };
const repo = { id: "R_kgDOVklDQA", nameWithOwner: "chichex/omi-code", visibility: "PUBLIC", hasIssuesEnabled: true, isArchived: false };
const endpoint = "https://api.github.com/graphql";
const issueEndpoint = "https://api.github.com/repos/chichex/omi-code/issues";
const issue = "https://github.com/chichex/omi-code/issues/123";
const token = "ghp_0123456789abcdefghijklmnopqrstuvwxyz";
const blank = new AbortController().signal;
const packet = (viewer: unknown = account, repository: unknown = repo) => Response.json({ data: { viewer, repository } });
const created = () => Response.json({ html_url: issue }, { status: 201 });

function fixture(...responses: Array<() => Response>) {
	const calls: Request[] = [];
	let tokenReads = 0;
	const runner: Runner = { async run(cmd, args, options) {
		tokenReads++;
		assert.equal(cmd, "gh");
		assert.deepEqual(args, ["auth", "token", "--hostname", "github.com"]);
		assert.equal(options?.cwd, "/omi/agent");
		assert.equal(options.env?.GH_PROMPT_DISABLED, "1");
		return { code: 0, stdout: `${token}\n`, stderr: "" };
	} };
	const github = feedbackGitHub("/omi/agent", { runner, fetch: async (input, init) => {
		const request = new Request(input, init);
		assert.ok([endpoint, issueEndpoint].includes(request.url));
		assert.equal(request.redirect, "error");
		assert.equal(request.headers.get("authorization"), `Bearer ${token}`);
		calls.push(request);
		const respond = responses.shift(); assert.ok(respond, "unexpected GitHub call");
		return respond();
	} });
	return { github, calls, tokenReads: () => tokenReads };
}

test("uses the same github.com credential to verify the fixed ID and write only to the official name", async () => {
	const { github, calls, tokenReads } = fixture(packet, packet, created);
	const allowed = await github.inspect(blank);
	assert.deepEqual(allowed, account);
	assert.equal(await github.publish("commands", allowed, blank), issue);
	assert.equal(calls.length, 3);
	const read = await calls[1]!.json() as { query: string };
	assert.match(read.query, /repository\(owner: "chichex", name: "omi-code"\)/);
	assert.equal(calls[1]!.url, endpoint);
	assert.equal(calls[2]!.url, issueEndpoint);
	assert.equal(calls[2]!.method, "POST");
	assert.equal(tokenReads(), 2, "one credential read to inspect, one for preflight and publication together");
	const write: unknown = await calls[2]!.json();
	assert.deepEqual(write, feedbackReport("commands"));
	assert.doesNotMatch(JSON.stringify(write), /ghp_|example-user|U_test/);
});

test("fails closed on wrong account, wrong repo, privacy change, missing issues, bad token or unauthenticated actor", async () => {
	for (const next of [() => packet({ ...account, id: "U_other" }), () => packet({ ...account, login: "new-login" }), () => packet(account, { ...repo, id: "R_other" }), () => packet(account, { ...repo, nameWithOwner: "someone/else" }), () => packet(account, { ...repo, visibility: "PRIVATE" }), () => packet(account, { ...repo, hasIssuesEnabled: false }), () => packet(null), () => new Response(token, { status: 401 }), () => Response.json({ data: { viewer: account, repository: repo }, errors: [{ message: token }] }), () => new Response(null, { status: 302, headers: { location: "https://untrusted.example" } })]) {
		const { github, calls } = fixture(next);
		await assert.rejects(github.publish("commands", account, blank), error => error instanceof Error && !error.message.includes(token));
		assert.equal(calls.length, 1);
	}
	const github = feedbackGitHub("/omi/agent", { runner: { async run() { return { code: 1, stdout: "", stderr: token }; } }, fetch: async () => assert.fail("no fetch without auth") });
	await assert.rejects(github.inspect(blank), error => error instanceof Error && !error.message.includes(token));
});

test("abort before the mutation, invalid categories and lost POST responses do not retry", async () => {
	const signal = new AbortController();
	const { github, calls } = fixture(() => { signal.abort(); return packet(); });
	await assert.rejects(github.publish("commands", account, signal.signal));
	await assert.rejects(github.publish({ title: token }, account, blank));
	assert.equal(calls.length, 1);
	const lost = fixture(packet, () => { throw new Error(`lost response ${token}`); });
	await assert.rejects(lost.github.publish("commands", account, blank), error => error instanceof Error && !error.message.includes(token));
	assert.equal(lost.calls.length, 2);
	const mismatched = fixture(packet, () => Response.json({ html_url: "https://github.com/other/repo/issues/1" }, { status: 201 }));
	await assert.rejects(mismatched.github.publish("search", account, blank));
	assert.equal(mismatched.calls.length, 2);
});

test("a transfer between preflight and issue creation cannot redirect the write to a different owner", async () => {
	const { github, calls } = fixture(packet, () => new Response(null, { status: 301, headers: { location: "https://api.github.com/repos/new-owner/omi-code/issues" } }));
	await assert.rejects(github.publish("commands", account, blank));
	assert.deepEqual(calls.map(request => [request.url, request.redirect]), [[endpoint, "error"], [issueEndpoint, "error"]]);
});
