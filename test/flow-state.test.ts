import assert from "node:assert/strict";
import { mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FlowStateConflictError, flowStatePath, isLocalIso, readFlowState, updateFlowState, type FlowState } from "../src/flow/state.ts";
import { tempDir } from "./helpers/io.ts";

// #133: el estado de cada flujo vive en un archivo local con lock y revisión.
const initial = (commonDir: string): FlowState => ({
	version: 1, id: "id-1", revision: 0, repo: "test/repo", issue: { number: 42, title: "Arreglar", body: "Cuerpo", url: "https://github.com/test/repo/issues/42" },
	base: { commit: "a".repeat(40) }, configFile: null, mainRoot: "/repo", commonDir, worktree: "/repo-worktrees/omi-42", branch: "omi/42-arreglar", prepared: false,
	status: "running", step: "disambiguation", stage: "pending", attempts: 0, baseline: [], gates: [], indications: [], skipped: [], createdAt: "t", updatedAt: "t",
});

test("flow_state: crea, lee y avanza la revisión de a una; otra revisión no pisa", async (t) => {
	const commonDir = join(await realpath(await tempDir(t)), ".git"); await mkdir(commonDir);
	assert.equal(await readFlowState(commonDir, 42), undefined);
	const created = await updateFlowState(commonDir, 42, undefined, () => initial(commonDir));
	assert.equal(created.revision, 0);
	assert.deepEqual(await readFlowState(commonDir, 42), created);
	const next = await updateFlowState(commonDir, 42, 0, (s) => ({ ...s!, revision: 1, step: "implementation" }));
	assert.equal(next.step, "implementation");
	await assert.rejects(updateFlowState(commonDir, 42, 0, (s) => ({ ...s!, revision: 1 })), FlowStateConflictError, "una revisión vieja no pisa");
	await assert.rejects(updateFlowState(commonDir, 42, undefined, () => initial(commonDir)), FlowStateConflictError, "no se crea dos veces");
	await assert.rejects(updateFlowState(commonDir, 42, 1, (s) => ({ ...s!, revision: 3 })), /avanza de a una/);
	await assert.rejects(updateFlowState(commonDir, 42, 1, (s) => ({ ...s!, revision: 2, id: "otro" })), /identidad/);
	assert.match(flowStatePath(commonDir, 42), /\/omi\/flow\/42\.json$/);
});

test("flow_state: un lock de un proceso muerto de este host se retira; uno vivo, no", async (t) => {
	const commonDir = join(await realpath(await tempDir(t)), ".git"); await mkdir(commonDir);
	await updateFlowState(commonDir, 42, undefined, () => initial(commonDir));
	const lock = `${flowStatePath(commonDir, 42)}.lock`;
	await writeFile(lock, JSON.stringify({ pid: 2147483646, hostname: hostname() }));
	await updateFlowState(commonDir, 42, 0, (s) => ({ ...s!, revision: 1 }));
	await writeFile(lock, JSON.stringify({ pid: process.pid, hostname: hostname() }));
	await assert.rejects(updateFlowState(commonDir, 42, 1, (s) => ({ ...s!, revision: 2 })), /bloqueado por otro proceso/);
	assert.ok(await readFile(lock, "utf8"), "el lock vivo sigue ahí");
});

test("flow_state (#180): una ronda de plan sin `readAt` (de antes) se lee igual; con `readAt` válido sobrevive a guardar y leer; uno con otra forma o de más largo se rechaza", async (t) => {
	const commonDir = join(await realpath(await tempDir(t)), ".git"); await mkdir(commonDir);
	const version = { number: 1, steps: [{ files: ["a.ts"], text: "x" }], tests: [{ files: ["a.test.ts"], text: "y" }], decisions: [] };
	const withRound = (extra: Record<string, unknown>, revision: number): FlowState => ({ ...initial(commonDir), revision, plan: { versions: [version], rounds: [{ number: 1, version: 1, stage: "done", findings: [], missing: [], ...extra }] } } as unknown as FlowState);
	// Un estado guardado antes de este campo sigue siendo legible.
	await updateFlowState(commonDir, 42, undefined, () => withRound({}, 0));
	assert.equal((await readFlowState(commonDir, 42))!.plan!.rounds[0]!.readAt, undefined);
	// Con la hora de lectura (local y con su desfase), se guarda y se vuelve a leer tal cual.
	await updateFlowState(commonDir, 42, 0, () => withRound({ readAt: "2026-12-13T19:30:05-03:00" }, 1));
	assert.equal((await readFlowState(commonDir, 42))!.plan!.rounds[0]!.readAt, "2026-12-13T19:30:05-03:00");
	// También con los rangos de cada parte y una fecha que existe: una forma válida con valores imposibles (mes 99, 24 h, un 30 de febrero, un desfase de 15 h) no pasa.
	for (const ok of ["2026-12-13T19:30:05Z", "2028-02-29T00:00:00+05:30", "2026-12-31T23:59:59-14:00"]) { assert.equal(isLocalIso(ok), true, ok); }
	for (const bad of ["ayer a la tarde", "2026-12-13 19:30", "2026-12-13T19:30:00-03:00 y algo más", "<!-- omi-flow:round:1 -->", `2026-12-13T19:30:00-03:00${"0".repeat(40)}`,
		"2026-99-99T99:99:99+99:99", "2026-13-01T10:00:00Z", "2026-02-30T10:00:00-03:00", "2027-02-29T10:00:00Z", "2026-04-31T10:00:00Z", "2026-12-13T24:00:00Z", "2026-12-13T19:60:00Z", "2026-12-13T19:30:60Z", "2026-12-13T19:30:00+15:00", "2026-12-13T19:30:00-03:60"]) {
		assert.equal(isLocalIso(bad), false, bad);
		await assert.rejects(updateFlowState(commonDir, 42, 1, () => withRound({ readAt: bad }, 2)), /inválido/, bad);
	}
	assert.equal((await readFlowState(commonDir, 42))!.revision, 1, "lo inválido no se guardó");
});

test("flow_state: no sigue symlinks ni acepta un estado inválido", async (t) => {
	const home = await realpath(await tempDir(t)); const commonDir = join(home, ".git");
	await mkdir(join(home, "elsewhere"), { recursive: true }); await mkdir(commonDir); await symlink(join(home, "elsewhere"), join(commonDir, "omi"));
	await assert.rejects(updateFlowState(commonDir, 42, undefined, () => initial(commonDir)), /inseguro/);
	const other = join(home, "other", ".git"); await mkdir(join(other, "omi", "flow"), { recursive: true });
	await writeFile(join(other, "omi", "flow", "42.json"), JSON.stringify({ ...initial(other), status: "whatever" }));
	await assert.rejects(readFlowState(other, 42), /inválido/);
});
