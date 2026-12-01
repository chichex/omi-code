import assert from "node:assert/strict";
import { test } from "node:test";
import type { Runner } from "../src/core/exec.ts";
import { feedbackGitHub } from "../src/feedback/github.ts";
import { feedbackReport } from "../src/feedback/signal.ts";

const account = { id: "U_test", login: "example-user" };
const repo = { id: "R_kgDOVklDQA", nameWithOwner: "chichex/omi-code", visibility: "PUBLIC", hasIssuesEnabled: true, isArchived: false };
const endpoint = "https://api.github.com/graphql";
const issue = "https://github.com/chichex/omi-code/issues/123";
const token = "ghp_0123456789abcdefghijklmnopqrstuvwxyz";
const blank = new AbortController().signal;
const packet = (viewer: unknown = account, repository: unknown = repo) => Response.json({ data: { viewer, repository } });
const created = () => Response.json({ data: { createIssue: { issue: { url: issue } } } });

function fixture(...responses: Array<() => Response>) {
	const calls: Request[] = [];
	const runner: Runner = { async run(cmd, args, options) {
		assert.equal(cmd, "gh");
		assert.deepEqual(args, ["auth", "token", "--hostname", "github.com"]);
		assert.equal(options?.cwd, "/omi/agent");
		assert.equal(options.env?.GH_PROMPT_DISABLED, "1");
		return { code: 0, stdout: `${token}\n`, stderr: "" };
	} };
	const github = feedbackGitHub("/omi/agent", { runner, fetch: async (input, init) => {
		const request = new Request(input, init);
		assert.equal(request.url, endpoint);
		assert.equal(request.redirect, "error");
		assert.equal(request.headers.get("authorization"), `Bearer ${token}`);
		calls.push(request);
		const respond = responses.shift(); assert.ok(respond, "unexpected GitHub call");
		return respond();
	} });
	return { github, calls };
}

test("uses the same github.com credential to verify the public canonical destination and write by fixed ID", async () => {
	const { github, calls } = fixture(packet, packet, created);
	const allowed = await github.inspect(blank);
	assert.deepEqual(allowed, account);
	assert.equal(await github.publish("commands", allowed, blank), issue);
	assert.equal(calls.length, 3);
	const read = await calls[1]!.json() as { query: string };
	assert.match(read.query, /repository\(owner: "chichex", name: "omi-code"\)/);
	const write = await calls[2]!.json() as { query: string; variables: unknown };
	assert.match(write.query, /mutation.*createIssue/s);
	assert.deepEqual(write.variables, { input: { repositoryId: repo.id, ...feedbackReport("commands") } });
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
	const mismatched = fixture(packet, () => Response.json({ data: { createIssue: { issue: { url: "https://github.com/other/repo/issues/1" } } } }));
	await assert.rejects(mismatched.github.publish("search", account, blank));
	assert.equal(mismatched.calls.length, 2);
});
