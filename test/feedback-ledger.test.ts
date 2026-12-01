import assert from "node:assert/strict";
import { lstat, mkdtemp, readFile, rm, unlink, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { reserveFeedbackAttempt } from "../src/feedback/ledger.ts";

const day = 86_400_000;
const now = 10 * day;
async function fixture(t: TestContext) {
	const dir = await mkdtemp(join(tmpdir(), "omi-feedback-"));
	t.after(async () => { await rm(dir, { force: true, recursive: true }); });
	return { dir, ledger: join(dir, "feedback", "attempts.json") };
}

test("reserves only closed categories and times; deduplication and quota survive another caller", async t => {
	const { dir, ledger } = await fixture(t);
	assert.equal(await reserveFeedbackAttempt(dir, "commands", now), true);
	assert.deepEqual(JSON.parse(await readFile(ledger, "utf8")), { commands: now });
	assert.equal((await lstat(ledger)).mode & 0o777, 0o600);
	assert.equal(await reserveFeedbackAttempt(dir, "editing", now + day - 1), false);
	assert.equal(await reserveFeedbackAttempt(dir, "editing", now + day), true);
	assert.equal(await reserveFeedbackAttempt(dir, "commands", now + 7 * day - 1), false);
	assert.equal(await reserveFeedbackAttempt(dir, "commands", now + 7 * day), true);
	assert.equal(await reserveFeedbackAttempt(dir, "search", now + 6 * day), false, "clock regressed");
	assert.equal(await reserveFeedbackAttempt(dir, "search", now + 8 * day, AbortSignal.abort()), false);
});

test("parallel sessions cannot both reserve an attempt", async t => {
	const { dir } = await fixture(t);
	const attempts = await Promise.all([reserveFeedbackAttempt(dir, "editing", now), reserveFeedbackAttempt(dir, "search", now)]);
	assert.deepEqual(attempts.sort(), [false, true]);
});

test("corrupt, oversized, symlinked or locked stores fail closed without modifying the target", async t => {
	const { dir, ledger } = await fixture(t);
	assert.equal(await reserveFeedbackAttempt(dir, "commands", now), true);
	for (const invalid of ["{", "{}".padEnd(4097), '{"commands":0,"who":"me"}', '{"commands":"0"}']) {
		await writeFile(ledger, invalid);
		assert.equal(await reserveFeedbackAttempt(dir, "editing", now + day), false);
		assert.equal(await readFile(ledger, "utf8"), invalid);
	}
	await unlink(ledger);
	const outside = join(dir, "outside");
	await writeFile(outside, "{}", { mode: 0o600 });
	await symlink(outside, ledger);
	assert.equal(await reserveFeedbackAttempt(dir, "editing", now + day), false);
	assert.equal(await readFile(outside, "utf8"), "{}");
	await unlink(ledger);
	await writeFile(join(dir, "feedback", "attempts.lock"), "", { flag: "wx", mode: 0o600 });
	assert.equal(await reserveFeedbackAttempt(dir, "editing", now + day), false);
});
