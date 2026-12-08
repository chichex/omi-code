// #115: `omi init --development` y la elección de módulo de `omi init` se borraron: init vuelve a ser sólo el vínculo
// con OMI, sin Pi, la TUI ni la KB. #133: tampoco manda a /omi-foundations, que ya no se carga.
import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { saveCredentials } from "../src/auth/credentials.ts";
import { USAGE } from "../src/cli/commands.ts";
import { initCommand } from "../src/cli/commands/init.ts";
import { credentialsPath } from "../src/core/paths.ts";
import { tempDir, testIo } from "./helpers/io.ts";
import { serviceView, startMockOmi } from "./helpers/mock-omi.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Grafo estático de imports desde init.ts: no arrastra Pi, la TUI ni el lifecycle/KB.
async function staticGraph(entry: string): Promise<string[]> {
	const seen = new Set<string>(), pending = [entry];
	while (pending.length) {
		const file = pending.pop()!; if (seen.has(file)) continue; seen.add(file);
		const source = await readFile(file, "utf8");
		for (const match of source.matchAll(/^\s*(?:import|export)\s+(?!type\b)[^;]*?from\s+"([^"]+)"/gm)) { const spec = match[1]!; if (spec.startsWith(".")) pending.push(resolve(dirname(file), spec)); else seen.add(spec); }
	}
	return [...seen];
}

test("init: --development ya no existe y dice qué hace init; los módulos del host de desarrollo se borraron", async (t) => {
	const io = testIo({ homeDir: await tempDir(t), cwd: await tempDir(t), interactive: true, answers: ["2"] });
	await assert.rejects(initCommand(["--development"], io), /omi init --development` ya no existe/);
	await assert.rejects(initCommand(["--development", "--check", "--json"], io), (error: unknown) => error instanceof Error && "hint" in error && /sólo vincula el proyecto/.test(String(error.hint)) && !/omi-foundations/.test(String(error.hint)));
	assert.deepEqual(io.prompts, [], "no pregunta nada");
	for (const gone of ["src/cli/init-development.ts", "src/cli/development-host.ts", "src/cli/question-prompt.ts"]) await assert.rejects(stat(join(root, gone)), { code: "ENOENT" }, gone);
	assert.doesNotMatch(USAGE.init!, /--development|elige el módulo|omi-foundations/);
	const graph = await staticGraph(join(root, "src/cli/commands/init.ts"));
	assert.deepEqual(graph.filter((m) => /@earendil-works|\/src\/tui\/|lifecycle-|kb-client/.test(m)), [], "init no importa Pi, la TUI ni la KB");
});

test("init: bare en una terminal ya no elige módulo: pregunta directo por el vínculo", async (t) => {
	const home = await tempDir(t), repo = await tempDir(t), omi = await startMockOmi(t); omi.sessions.set("prs_test", "active");
	await saveCredentials(credentialsPath(home), { apiUrl: omi.url, token: "prs_test", expiresAt: "2026-11-12T00:00:00Z", user: { id: "usr_ada", name: "Ada", email: "ada@omi.test" }, defaultOrganizationSlug: "acme" });
	const project = { id: "prj_tienda", name: "tienda", slug: "tienda", services: new Map() }; project.services.set("api", serviceView(project, "api", 8080, "stage", "acme")); omi.projects.set("tienda", project);
	const tty = testIo({ homeDir: home, cwd: repo, interactive: true, answers: ["tienda", "api"] });
	assert.equal(await initCommand(["--json"], tty), 0, tty.errors());
	assert.deepEqual(tty.prompts.map((prompt) => prompt.replace(/ \[.*$/, "")), ["slug del proyecto", "nombre del service"], "sin «¿Qué configurar?»");
	assert.doesNotMatch(tty.output(), /Vínculo con OMI|Desarrollo: Review/);
	const bare = testIo({ homeDir: home, cwd: repo });
	await assert.rejects(initCommand([], bare), /falta slug del proyecto/); assert.deepEqual(bare.prompts, []);
});
