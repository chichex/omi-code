import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lstat, mkdtemp, readFile, realpath, rm, unlink, writeFile, symlink } from "node:fs/promises";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { reserveFeedbackAttempt } from "../src/feedback/ledger.ts";

const day = 86_400_000;
const now = 10 * day;
async function fixture(t: TestContext) {
	const dir = await mkdtemp(join(await realpath(tmpdir()), "omi-feedback-"));
	t.after(async () => { await rm(dir, { force: true, recursive: true }); });
	return { dir, ledger: join(dir, "feedback", "attempts.json") };
}

test("reserves only closed categories and times; deduplication and quota survive another caller", async t => {
	const { dir, ledger } = await fixture(t);
	assert.equal(await reserveFeedbackAttempt(dir, "commands", now), "reserved");
	assert.deepEqual(JSON.parse(await readFile(ledger, "utf8")), { commands: now });
	assert.equal((await lstat(ledger)).mode & 0o777, 0o600);
	assert.equal(await reserveFeedbackAttempt(dir, "editing", now + day - 1), "limited");
	assert.equal(await reserveFeedbackAttempt(dir, "editing", now + day), "reserved");
	assert.equal(await reserveFeedbackAttempt(dir, "commands", now + 7 * day - 1), "limited");
	assert.equal(await reserveFeedbackAttempt(dir, "commands", now + 7 * day), "reserved");
	assert.equal(await reserveFeedbackAttempt(dir, "search", now + 6 * day), "unavailable", "clock regressed");
	assert.equal(await reserveFeedbackAttempt(dir, "search", now + 8 * day, AbortSignal.abort()), "skipped");
});

test("parallel processes cannot both reserve; a later process reads persisted quota after the lock is gone", async t => {
	const { dir, ledger } = await fixture(t);
	const moduleUrl = new URL("../src/feedback/ledger.ts", import.meta.url).href;
	const code = `import { reserveFeedbackAttempt } from ${JSON.stringify(moduleUrl)}; console.log(await reserveFeedbackAttempt(process.argv[1], process.argv[2], Number(process.argv[3])));`;
	const run = promisify(execFile);
	const reserve = async (category: string, at: number) => (await run(process.execPath, ["--input-type=module", "-e", code, dir, category, String(at)])).stdout.trim();
	const attempts = await Promise.all([reserve("editing", now), reserve("search", now)]);
	assert.equal(attempts.filter(result => result === "reserved").length, 1);
	assert.ok(attempts.some(result => result === "limited" || result === "unavailable"));
	const winner = attempts[0] === "reserved" ? "editing" : "search";
	await assert.rejects(lstat(join(dir, "feedback", "attempts.lock")), { code: "ENOENT" });
	assert.deepEqual(JSON.parse(await readFile(ledger, "utf8")), { [winner]: now });
	assert.equal(await reserve("commands", now + day - 1), "limited");
	assert.equal(await reserve(winner, now + 7 * day - 1), "limited");
	assert.equal(await reserve(winner, now + 7 * day), "reserved");
});

test("a symlinked agent directory is rejected before any lock or ledger is created", async t => {
	const { dir, ledger } = await fixture(t);
	const other = await fixture(t);
	const linked = join(other.dir, "agent-link");
	await symlink(dir, linked, "dir");
	assert.equal(await reserveFeedbackAttempt(linked, "commands", now), "unavailable");
	await assert.rejects(lstat(ledger), { code: "ENOENT" });
});

test("corrupt, oversized, symlinked or locked stores fail closed without modifying the target", async t => {
	const { dir, ledger } = await fixture(t);
	assert.equal(await reserveFeedbackAttempt(dir, "commands", now), "reserved");
	for (const invalid of ["{", "{}".padEnd(4097), '{"commands":0,"who":"me"}', '{"commands":"0"}']) {
		await writeFile(ledger, invalid);
		assert.equal(await reserveFeedbackAttempt(dir, "editing", now + day), "unavailable");
		assert.equal(await readFile(ledger, "utf8"), invalid);
	}
	await unlink(ledger);
	const outside = join(dir, "outside");
	await writeFile(outside, "{}", { mode: 0o600 });
	await symlink(outside, ledger);
	assert.equal(await reserveFeedbackAttempt(dir, "editing", now + day), "unavailable");
	assert.equal(await readFile(outside, "utf8"), "{}");
	await unlink(ledger);
	const lock = join(dir, "feedback", "attempts.lock");
	await writeFile(lock, "", { flag: "wx", mode: 0o600 });
	assert.equal(await reserveFeedbackAttempt(dir, "editing", now + day), "unavailable");
	assert.ok((await lstat(lock)).isFile());
	await assert.rejects(lstat(ledger), { code: "ENOENT" });
});
