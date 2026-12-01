// scripts/patch-dependencies.ts corre en cada npm ci (también en el release): un parche que no se aplica
// tiene que fallar fuerte, nunca pasar como «ya aplicado».
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parsePatchName, patchDependencies } from "../scripts/patch-dependencies.ts";
import { tempDir } from "./helpers/io.ts";

const PATCH = "diff --git a/index.js b/index.js\n--- a/index.js\n+++ b/index.js\n@@ -1 +1 @@\n-module.exports = 1;\n+module.exports = 2;\n";

/** Un proyecto con node_modules/toy@1.0.0 y su parche. `root` puede quedar dentro de otro repo git. */
async function project(t: TestContext, options: { outerRepo?: boolean; installed?: string; patch?: string } = {}) {
	const base = await tempDir(t);
	if (options.outerRepo) execFileSync("git", ["init", "-q", base]);
	const root = join(base, "proyecto"), toy = join(root, "node_modules", "toy");
	await mkdir(toy, { recursive: true }); await mkdir(join(root, "patches"));
	await writeFile(join(toy, "package.json"), JSON.stringify({ name: "toy", version: options.installed ?? "1.0.0" }));
	await writeFile(join(toy, "index.js"), "module.exports = 1;\n");
	await writeFile(join(root, "patches", "toy@1.0.0.patch"), options.patch ?? PATCH);
	return { root, content: () => readFile(join(toy, "index.js"), "utf8") };
}

test("parches: aplica una vez y la segunda corrida no hace nada", async (t) => {
	const p = await project(t);
	assert.deepEqual(patchDependencies(p.root), ["toy@1.0.0.patch"]);
	assert.equal(await p.content(), "module.exports = 2;\n");
	assert.deepEqual(patchDependencies(p.root), [], "ya aplicado: no lo reaplica");
	assert.equal(await p.content(), "module.exports = 2;\n");
});

test("parches: dentro de otro repo git, sin ser su raíz, igual aplica y no lo toma como ya aplicado", async (t) => {
	const p = await project(t, { outerRepo: true });
	assert.deepEqual(patchDependencies(p.root), ["toy@1.0.0.patch"]);
	assert.equal(await p.content(), "module.exports = 2;\n", "el bridge no queda sin parche con exit 0");
});

test("parches: otra versión instalada falla y pide revisar el parche", async (t) => {
	const p = await project(t, { installed: "1.0.1" });
	assert.throws(() => patchDependencies(p.root), /está instalado toy@1\.0\.1\. Revisá si el parche sigue haciendo falta/);
	assert.equal(await p.content(), "module.exports = 1;\n");
});

test("parches: si no aplica, falla con el motivo de git", async (t) => {
	const p = await project(t, { patch: PATCH.replace("-module.exports = 1;", "-module.exports = 3;") });
	assert.throws(() => patchDependencies(p.root), (error: Error) => /no aplica sobre toy@1\.0\.0\n.*index\.js/s.test(error.message));
	assert.equal(await p.content(), "module.exports = 1;\n");
});

test("parches: nombres con y sin scope", () => {
	assert.deepEqual(parsePatchName("pi-claude-bridge@0.13.0.patch"), { name: "pi-claude-bridge", version: "0.13.0" });
	assert.deepEqual(parsePatchName("@a+b@1.0.0-beta.1.patch"), { name: "@a/b", version: "1.0.0-beta.1" });
	assert.throws(() => parsePatchName("sin-version.patch"), /nombre inválido/);
});
