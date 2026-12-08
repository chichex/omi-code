import assert from "node:assert/strict";
import { mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FlowStateConflictError, flowStatePath, readFlowState, updateFlowState, type FlowState } from "../src/flow/state.ts";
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

test("flow_state: no sigue symlinks ni acepta un estado inválido", async (t) => {
	const home = await realpath(await tempDir(t)); const commonDir = join(home, ".git");
	await mkdir(join(home, "elsewhere"), { recursive: true }); await mkdir(commonDir); await symlink(join(home, "elsewhere"), join(commonDir, "omi"));
	await assert.rejects(updateFlowState(commonDir, 42, undefined, () => initial(commonDir)), /inseguro/);
	const other = join(home, "other", ".git"); await mkdir(join(other, "omi", "flow"), { recursive: true });
	await writeFile(join(other, "omi", "flow", "42.json"), JSON.stringify({ ...initial(other), status: "whatever" }));
	await assert.rejects(readFlowState(other, 42), /inválido/);
});
