import assert from "node:assert/strict";
import { test } from "node:test";
import { CI_POLICY, listed, summarizeCi, waitForCi, type CiPolicy } from "../src/flow/ci-wait.ts";
import { mergePull, readPull, rerunFailed, type Check } from "../src/flow/github.ts";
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
const job = (name: string, state: Check["state"], key = name): Check => ({ key, name, state, url: "", startedAt: "" });
const boom = () => { throw new Error("GitHub devolvió algo que no es JSON"); };

test("ci_wait: una respuesta inválida de a ratos no corta la espera; más de dos seguidas, sí", async () => {
	const green = () => pull(job("tests", "passed"));
	const pending = () => pull(job("tests", "pending"));
	const flaky = await waitForCi(clock(), ports([pending, boom, boom, pending, boom, green]));
	assert.equal(flaky.outcome, "passed");
	await assert.rejects(waitForCi(clock(), ports([pending, boom, boom, boom, green])), /GitHub devolvió algo que no es JSON/);
});

test("ci_wait (#198): si una lectura inválida llega al vencer, conserva sólo los pendientes de la última lectura válida", async () => {
	const policy = clock({ limitMs: 20_000 });
	const result = await waitForCi(policy, ports([() => pull(job("tests", "pending"), job("lint", "passed")), boom, () => assert.fail("no debe volver a leer")]));
	assert.deepEqual([result.outcome, result.names], ["expired", ["tests"]]);
});

test("ci_wait: un check en rojo corta enseguida aunque haya otros en curso; el plazo vencido devuelve lo pendiente", async () => {
	const policy = clock();
	const red = await waitForCi(policy, ports([() => pull(job("a", "failed"), job("b", "pending"))]));
	assert.deepEqual([red.outcome, red.names, policy.slept.length], ["failed", ["a"], 0]);
	const short = clock({ limitMs: 60_000, pollMs: 20_000 });
	const expired = await waitForCi(short, ports([() => pull(job("a", "pending"), job("b", "passed"))]));
	assert.deepEqual([expired.outcome, expired.names], ["expired", ["a"]]);
	assert.deepEqual(short.slept, [20_000, 20_000, 20_000], "mira cada 20 s hasta el plazo");
});

test("ci_wait: sin ningún check durante un minuto, el PR no tiene CI; un stop corta la espera", async () => {
	const policy = clock(), none = await waitForCi(policy, ports([() => pull()]));
	assert.equal(none.outcome, "none");
	assert.deepEqual(policy.slept, [20_000, 20_000, 20_000]);
	const missing = await waitForCi(clock({ limitMs: 80_000 }), ports([() => pull(job("a", "pending")), () => pull()]));
	assert.equal(missing.outcome, "expired", "un rollup que se vacía no prueba que el PR no tiene CI");
	const stopped = await waitForCi(clock(), { ...ports([() => pull(job("a", "pending"))]), stop: () => true });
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

test("ci_wait: resume los checks, con rojo antes que pendiente y sin verde para un rollup vacío", () => {
	const a = job("a", "passed"), b = job("b", "pending");
	assert.equal(summarizeCi([]), "GitHub todavía no informó ningún check de CI.");
	assert.equal(summarizeCi([a, a]), "CI en verde (2 checks).");
	assert.equal(summarizeCi([a, a, b, b]), "CI en curso: 2 de 4 checks terminaron.");
	assert.equal(summarizeCi([b, job("t`ests", "failed")]), "CI en rojo: falló `t'ests`.");
});

const old = { ...job("CI / tests", "failed", "CI\0tests"), url: "https://github.com/test/repo/actions/runs/42/job/11", startedAt: "2026-12-09T10:00:00Z", actions: { runId: 42 } };
const green = { ...old, state: "passed", startedAt: "2026-12-09T10:01:00Z" } as const;

test("ci_wait (#198): un rollup parcial no confirma los checks vistos ni habilita el rerun", async () => {
	const lint = job("lint", "passed");
	for (const state of ["failed", "passed"] as const) {
		const first = () => pull({ ...old, state }, { ...lint, state: "pending" });
		const options = { rerun: async () => assert.fail("no se reintenta un rollup incompleto") };
		const result = await waitForCi(clock({ limitMs: 60_000 }), { ...ports([first, () => pull(lint)]), ...options });
		assert.deepEqual([result.outcome, result.names], ["expired", [old.name]]);
		const complete = await waitForCi(clock(), { ...ports([first, () => pull(lint), () => pull(lint, { ...old, state: "passed" })]), ...options });
		assert.equal(complete.outcome, "passed");
	}
});

test("ci_wait (#198): un verde leído en el vencimiento o después no habilita merge sin rerun", async () => {
	for (const end of [59_999, 60_000, 60_001]) {
		let now = 0;
		const policy = clock({ now: () => now, sleep: async (ms) => { now += ms; }, limitMs: 60_000 });
		const result = await waitForCi(policy, ports([() => pull({ ...old, state: "pending" }), () => {
			assert.ok(now < 60_000);
			now = end;
			return pull({ ...old, state: "passed" });
		}]));
		assert.equal(result.outcome, end < 60_000 ? "passed" : "late");
	}
});

test("ci_wait (#198.6): tras el rerun, exige una observación nueva con inicio, incluso si la vieja aparece verde", async () => {
	const lint = job("lint", "passed"), current = (check: Check) => () => pull(check, lint), first = current(old);
	const otherUrl = old.url.replace("/11", "/12");
	for (const next of [first, () => pull(lint), current({ ...old, state: "passed" }),
		current({ ...green, url: otherUrl, startedAt: "" }), current({ ...green, key: "\0CI / tests" })]) {
		const policy = clock({ limitMs: 60_000 });
		const runs: number[][] = [];
		const result = await waitForCi(policy, { ...ports([first, next]), rerun: async (ids) => { runs.push([...ids]); } });
		assert.deepEqual([result.outcome, result.names, runs], ["expired", [old.name], [[42]]]);
		assert.deepEqual(policy.slept, [20_000, 20_000, 20_000]);
	}
	for (const next of [green, { ...old, url: otherUrl, state: "passed" } as const, { ...old, url: "", state: "passed" } as const]) {
		const result = await waitForCi(clock(), { ...ports([first, current({ ...old, state: "passed" }), current(next)]), rerun: async () => {} });
		assert.equal(result.outcome, "passed");
	}
});

test("ci_wait: espera a que termine el resto del CI y agrupa los fallos por run", async () => {
	const policy = clock(), other = { ...old, key: "CI\0lint", name: "CI / lint", url: old.url.replace("/11", "/12") }, third = {
		...old, key: "CI\0package", name: "CI / package", url: old.url.replace("/42/job/11", "/43/job/13"), actions: { runId: 43 },
	}, runs: number[][] = [];
	const result = await waitForCi(policy, {
		...ports([() => pull(old, { ...other, state: "pending" }, third), () => pull(old, other, third),
			() => pull(green, { ...other, state: "passed", startedAt: green.startedAt }, { ...third, state: "passed", startedAt: green.startedAt })]),
		rerun: async (ids) => { runs.push([...ids]); assert.deepEqual(policy.slept, [20_000]); },
	});
	assert.equal(result.outcome, "passed");
	assert.deepEqual(runs, [[42, 43]]);
});

test("ci_wait: no cuenta el verde del reintento si llega después del plazo", async () => {
	let now = 0;
	const result = await waitForCi(clock({ now: () => now, limitMs: 60_000 }), {
		...ports([() => pull(old), () => { now = 60_001; return pull(green); }]),
		rerun: async () => { now = 59_000; },
	});
	assert.deepEqual([result.outcome, result.names], ["late", []]);
});

test("ci_wait: espera el resto del CI aunque el primer rojo sea externo, si puede haber una ronda", async () => {
	const policy = clock(), external = job("externo", "failed");
	const result = await waitForCi(policy, {
		...ports([() => pull(external, { ...old, state: "pending" }), () => pull({ ...external, state: "passed" }, { ...old, state: "passed" })]),
		rerun: async () => assert.fail("no quedaron fallos que reintentar"),
	});
	assert.equal(result.outcome, "passed");
	assert.deepEqual(policy.slept, [20_000]);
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
	assert.deepEqual(pr.checks.map(({ key, name, state }) => [key, name, state]), [
		["CI\0tests", "CI / tests", "pending"], ["CI\0docs", "CI / docs", "passed"], ["\0lint\x1b[2J", "lint[2J", "failed"],
		["\0deploy/preview", "deploy/preview", "failed"], ["\0sonar", "sonar", "pending"],
	]);
});

test("flow_github (#198): latest no deja que el verde anterior tape un check encolado sin inicio", async () => {
	const job = { __typename: "CheckRun", name: "tests", workflowName: "CI" };
	for (const start of ["", undefined, "0001-01-01T00:00:00Z"]) {
		const rows = [{ ...job, status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-09T10:00:00Z" }, { ...job, status: "QUEUED", startedAt: start }];
		for (const statusCheckRollup of [rows, [...rows].reverse()]) {
			assert.deepEqual((await read(view({ statusCheckRollup }))).checks.map((row) => row.state), ["pending"]);
		}
	}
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

test("flow_github: sólo un CheckRun con workflow y URL de job del mismo repo trae el run; sólo CONFLICTING bloquea", async () => {
	const url = "https://github.com/test/repo/actions/runs/101/job/200", check = { __typename: "CheckRun", status: "COMPLETED", conclusion: "FAILURE", workflowName: "CI" };
	const pr = await read(view({ mergeable: "CONFLICTING", statusCheckRollup: [
		{ ...check, name: "tests", detailsUrl: url },
		{ ...check, name: "sin workflow", workflowName: "", detailsUrl: url },
		{ ...check, name: "otro repo", detailsUrl: url.replace("test/repo", "test/other") },
		{ ...check, name: "sin job", detailsUrl: url.replace("/job/200", "") },
		{ ...check, name: "run inválido", detailsUrl: url.replace("/101/", "/9007199254740992/") },
		{ __typename: "StatusContext", context: "externo", state: "ERROR", detailsUrl: url },
	] }));
	assert.equal(pr.conflicting, true);
	assert.deepEqual(pr.checks.map((row) => row.actions?.runId), [101, undefined, undefined, undefined, undefined, undefined]);
	assert.equal((await read(view({ mergeable: "UNKNOWN" }))).conflicting, false);
	assert.equal((await read(view())).conflicting, false);
});

test("flow_github: rerun --failed es una escritura sin reenvío automático", async () => {
	const runner = fakeRunner(() => ({ code: 1, stderr: "HTTP 503" }));
	await assert.rejects(rerunFailed({ runner }, "/", "test/repo", 101), /HTTP 503/);
	await assert.rejects(rerunFailed({ runner }, "/", "test/repo", 0), /Número de run inválido/);
	assert.deepEqual(runner.commands.map((cmd) => cmd.args), [["run", "rerun", "101", "--failed", "--repo", "test/repo"]]);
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
