import assert from "node:assert/strict";
import { test } from "node:test";
import { CI_POLICY, listed, waitForCi, type CiPolicy } from "../src/flow/ci-wait.ts";
import { mergePull, readPull, type Check } from "../src/flow/github.ts";
import { fakeRunner } from "./helpers/runner.ts";

// #137: la espera del CI del step merge y lo que lee y manda a GitHub. Sin red: reloj y `gh` falsos.
function clock(overrides: Partial<CiPolicy> = {}): CiPolicy & { slept: number[] } {
	let now = 0;
	const slept: number[] = [];
	return { ...CI_POLICY, now: () => now, sleep: async (ms) => { slept.push(ms); now += ms; }, ...overrides, slept };
}
const ports = <T extends { checks: Check[] }>(reads: (() => T)[], signal = new AbortController().signal) => {
	let i = 0;
	return { signal, read: async () => reads[Math.min(i++, reads.length - 1)]!(), stop: () => false, progress: () => {} };
};
const pull = (...checks: Check[]) => ({ checks });
const boom = () => { throw new Error("GitHub devolvió algo que no es JSON"); };

test("ci_wait: una respuesta inválida de a ratos no corta la espera; más de dos seguidas, sí", async () => {
	const green = () => pull({ name: "tests", state: "passed" });
	const pending = () => pull({ name: "tests", state: "pending" });
	const flaky = await waitForCi(clock(), ports([pending, boom, boom, pending, boom, green]));
	assert.equal(flaky.outcome, "passed");
	await assert.rejects(waitForCi(clock(), ports([pending, boom, boom, boom, green])), /GitHub devolvió algo que no es JSON/);
});

test("ci_wait: un check en rojo corta enseguida aunque haya otros en curso; el plazo vencido devuelve lo pendiente", async () => {
	const policy = clock();
	const red = await waitForCi(policy, ports([() => pull({ name: "a", state: "failed" }, { name: "b", state: "pending" })]));
	assert.deepEqual([red.outcome, red.names, policy.slept.length], ["failed", ["a"], 0]);
	const short = clock({ limitMs: 60_000, pollMs: 20_000 });
	const expired = await waitForCi(short, ports([() => pull({ name: "a", state: "pending" }, { name: "b", state: "passed" })]));
	assert.deepEqual([expired.outcome, expired.names], ["expired", ["a"]]);
	assert.deepEqual(short.slept, [20_000, 20_000, 20_000], "mira cada 20 s hasta el plazo");
});

test("ci_wait: sin ningún check durante un minuto, el PR no tiene CI; un stop corta la espera", async () => {
	const none = await waitForCi(clock(), ports([() => pull()]));
	assert.equal(none.outcome, "none");
	const stopped = await waitForCi(clock(), { ...ports([() => pull({ name: "a", state: "pending" })]), stop: () => true });
	assert.equal(stopped.outcome, "stopped");
});

test("ci_wait: cancelar no es una lectura fallida: corta en el acto", async () => {
	const controller = new AbortController();
	const read = () => { controller.abort(); throw new Error("cortado"); };
	await assert.rejects(waitForCi(clock(), ports([read], controller.signal)), /abort/i);
});

test("ci_wait: listed nombra hasta cuatro checks entre backticks y resume el resto", () => {
	assert.equal(listed(["a"]), "`a`");
	assert.equal(listed(["a", "b`c"]), "`a` y `b'c`");
	assert.equal(listed(["a", "b", "c", "d", "e", "f"]), "`a`, `b`, `c`, `d` y 2 más");
});

const view = (extra: Record<string, unknown> = {}) => ({
	number: 7, url: "https://github.com/test/repo/pull/7", state: "OPEN", isDraft: false, headRefName: "omi/42-x", headRefOid: "a".repeat(40),
	isCrossRepository: false, mergeCommit: null, mergedAt: null, statusCheckRollup: [], ...extra,
});
const read = (value: unknown) => readPull({ runner: fakeRunner(() => ({ stdout: JSON.stringify(value) })) }, "/", "test/repo", 7, "omi/42-x");

test("flow_github: readPull clasifica los checks del HEAD; de uno que se volvió a correr vale la corrida más nueva", async () => {
	const pr = await read(view({ statusCheckRollup: [
		{ __typename: "CheckRun", name: "tests", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE", startedAt: "2026-12-09T10:00:00Z" },
		{ __typename: "CheckRun", name: "tests", workflowName: "CI", status: "IN_PROGRESS", conclusion: "", startedAt: "2026-12-09T11:00:00Z" },
		{ __typename: "CheckRun", name: "docs", workflowName: "CI", status: "COMPLETED", conclusion: "SKIPPED", startedAt: "2026-12-09T10:00:00Z" },
		{ __typename: "CheckRun", name: "lint\x1b[2J", workflowName: "", status: "COMPLETED", conclusion: "CANCELLED", startedAt: "2026-12-09T10:00:00Z" },
		{ __typename: "StatusContext", context: "deploy/preview", state: "ERROR", startedAt: "2026-12-09T10:00:00Z" },
		{ __typename: "StatusContext", context: "sonar", state: "EXPECTED", startedAt: "2026-12-09T10:00:00Z" },
	] }));
	assert.deepEqual(pr.checks, [
		{ name: "CI / tests", state: "pending" }, { name: "CI / docs", state: "passed" }, { name: "lint[2J", state: "failed" },
		{ name: "deploy/preview", state: "failed" }, { name: "sonar", state: "pending" },
	]);
});

test("flow_github: readPull trae el commit del merge y rechaza un PR de otra rama, de un fork o con datos inválidos", async () => {
	const merged = await read(view({ state: "MERGED", mergeCommit: { oid: "b".repeat(40) }, mergedAt: "2026-12-09T12:00:00Z" }));
	assert.equal(merged.mergeCommit, "b".repeat(40)); assert.equal(merged.mergedAt, "2026-12-09T12:00:00Z");
	await assert.rejects(read(view({ headRefName: "otra" })), /ya no es el de la rama/);
	await assert.rejects(read(view({ isCrossRepository: true })), /ya no es el de la rama/);
	await assert.rejects(read(view({ mergeCommit: { oid: "main" } })), /Commit de merge inválido/);
	await assert.rejects(read(view({ statusCheckRollup: [{ __typename: "Otro" }] })), /Check de GitHub inválido/);
	await assert.rejects(read(view({ statusCheckRollup: [{ __typename: "StatusContext", context: "x", state: "RARO" }] })), /estado desconocido/);
});

test("flow_github: el merge es un PUT atado al SHA y al método, sin admin; un parámetro raro no sale", async () => {
	const runner = fakeRunner();
	await mergePull({ runner }, "/", "test/repo", 7, "c".repeat(40), "squash");
	assert.deepEqual(runner.commands[0]!.args, ["api", "repos/test/repo/pulls/7/merge", "--method", "PUT", "--hostname", "github.com", "-f", `sha=${"c".repeat(40)}`, "-f", "merge_method=squash"]);
	await assert.rejects(mergePull({ runner }, "/", "test/repo", 7, "HEAD", "squash"), /Merge inválido/);
	await assert.rejects(mergePull({ runner }, "/", "test/repo", 7, "c".repeat(40), "admin" as never), /Merge inválido/);
	assert.equal(runner.commands.length, 1);
	const refused = fakeRunner(() => ({ code: 1, stderr: "gh: Pull Request is not mergeable (HTTP 405)" }));
	await assert.rejects(mergePull({ runner: refused }, "/", "test/repo", 7, "c".repeat(40), "merge"), /not mergeable \(HTTP 405\)/);
});
