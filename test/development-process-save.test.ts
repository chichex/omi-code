// #115: un solo Guardar de /omi-foundations escribe todo (el bloque de Foundations, el del lifecycle y lo local) y abrir
// o cancelar no escribe nada. También, que los comandos borrados ya no existen. Git temporal, KB en memoria, sin red.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test, type TestContext } from "node:test";
import { agentDir } from "../src/core/paths.ts";
import { addAllowedPrefix, commandAllowDir, readAllowedPrefixes } from "../src/harness/command-allow-store.ts";
import { parseFoundations, renderFoundationsBlock, STRICT_POLICY, type FoundationsBlock } from "../src/harness/foundations.ts";
import { foundationsDir, readTrust } from "../src/harness/foundations-trust.ts";
import { lifecycleHash, parseLifecycleConfig, renderLifecycleBlock } from "../src/harness/lifecycle-config.ts";
import { lifecycleTrustDir, readLifecycleTrust } from "../src/harness/lifecycle-trust.ts";
import { processConfig, readPreset } from "../src/harness/process-config.ts";
import { modelProfileStore } from "../src/tui/development-profile-store.ts";
import { developmentFixture } from "./helpers/development.ts";
import { inDetail, isSummary, quick } from "./helpers/foundations-guide.ts";
import { acceptLifecycleConfig, lifecycleConfig } from "./helpers/lifecycle.ts";
import { memoryKb } from "./helpers/mock-kb.ts";
import { optionKey } from "./helpers/process-flow.ts";
import { KEYS } from "./helpers/questions.ts";

const REPO = "test/repo";
const FOUNDATIONS: FoundationsBlock = { version: 2, repo: REPO, confirmar: ["git push *"], politica: { ...STRICT_POLICY } };
const LIFECYCLE = lifecycleConfig(REPO, (block) => { block.ship = { status: "not-applicable", targets: [] }; });

/** Un repo configurado: Foundations y lifecycle en la KB y aceptados, dos comandos permitidos y un perfil. */
async function configured(t: TestContext) {
	const kb = memoryKb({ products: ["repo"] });
	const f = await developmentFixture(t, { kb });
	execFileSync("git", ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"], { cwd: f.checkout.root });
	const key = await acceptLifecycleConfig(kb, f.home, f.checkout.root, LIFECYCLE);
	kb.perillas("repo", `# Perillas de repo\n\nTexto humano.\n\n${renderFoundationsBlock(FOUNDATIONS)}\n\n${renderLifecycleBlock(LIFECYCLE)}\n`);
	for (const prefix of ["git log", "npm test"]) await addAllowedPrefix(commandAllowDir(f.home), key, prefix);
	const profiles = modelProfileStore(agentDir(f.home));
	await profiles.saveCatalog({ version: 1, defaultProfile: null, profiles: [{ name: "Rápido", models: {} }] });
	const local = async () => ({ foundations: await readTrust(foundationsDir(f.home), key), lifecycle: await readLifecycleTrust(lifecycleTrustDir(f.home), key), allowed: await readAllowedPrefixes(commandAllowDir(f.home), key), catalog: await profiles.readCatalog() });
	return Object.assign(f, { kb, key, profiles, local, saves: () => kb.calls.filter((call) => call.tool === "guardar").length });
}
/** Autonomía (arranque automático), Comandos (quita «git log *»), Land (riesgo alto) y Modelos (Rápido por defecto). */
const everything = (summary?: (screen: string) => readonly string[]) => inDetail({
	Autonomía: (screen) => /¿Cómo avanza el arranque\?/.test(screen) ? [optionKey(screen, /^Automático/), ...Array(4).fill(KEYS.enter)] : Array(4).fill(KEYS.enter),
	Comandos: (screen) => /¿Cuáles querés quitar\?/.test(screen) ? [optionKey(screen, /^git log \*/), KEYS.enter] : ["1", "2", KEYS.enter],
	Land: (screen) => [optionKey(screen, /^Riesgo alto$/), KEYS.enter, KEYS.enter],
	Modelos: (screen) => [optionKey(screen, /^Rápido$/)],
}, summary);

test("process_save: un solo Guardar escribe el bloque de Foundations, el del lifecycle y lo local, y acepta las dos revisiones", async (t) => {
	const f = await configured(t);
	f.uiControl.foundations = everything(); await f.run("omi-foundations");
	const summary = (f.foundationsScreens.map((screens) => screens[0] ?? "").find(isSummary) ?? "").replace(/\s+/g, " ");
	for (const line of ["Autonomía · Arranque: Con tu sí → Automático", "Land · riesgo: Sólo riesgo bajo → Riesgo alto", "Comandos · ya no preguntan: quitar «git log *»", "Modelos · por defecto: ningún perfil → Rápido"]) assert.ok(summary.includes(line), `${line}\n${summary}`);
	assert.equal(f.saves(), 1, "una sola escritura en la KB");
	const stored = f.kb.documents.at(-1)!;
	assert.ok(stored.cuerpo.startsWith("# Perillas de repo\n\nTexto humano.\n"), "lo ajeno conserva sus bytes");
	const foundations = parseFoundations(stored.cuerpo, REPO), lifecycle = parseLifecycleConfig(stored.cuerpo, REPO);
	assert.ok(foundations.status === "valid" && lifecycle.status === "valid");
	assert.equal(foundations.block.politica.arranque, "auto"); assert.equal(lifecycle.block.land.maxRisk, "high");
	const local = await f.local();
	assert.equal(local.foundations?.accepted?.docId, stored.id, "Foundations aceptado con el documento guardado");
	assert.ok(local.lifecycle.kind === "valid"); assert.equal(local.lifecycle.record.accepted?.docId, stored.id); assert.equal(local.lifecycle.record.accepted?.blockHash, lifecycleHash(lifecycle.block));
	assert.deepEqual(local.allowed, ["npm test"]); assert.equal(local.catalog.defaultProfile, "Rápido");
	assert.match(f.messages.at(-1) ?? "", /Guardado: 4 cambios en la KB, aceptados en esta máquina\. No se ejecutó ningún comando, workflow, merge ni deploy/);
});

test("process_save: camino rápido f → Todo automático → Guardar, sin otras preguntas, deja todo en automático en la KB", async (t) => {
	const f = await configured(t);
	f.uiControl.foundations = quick(/^Todo automático/); await f.run("omi-foundations");
	assert.equal(f.foundationsScreens.length, 2, "el camino y el resumen: nada más"); assert.equal(f.saves(), 1);
	const stored = f.kb.documents.at(-1)!.cuerpo, foundations = parseFoundations(stored, REPO), lifecycle = parseLifecycleConfig(stored, REPO);
	assert.ok(foundations.status === "valid" && lifecycle.status === "valid");
	assert.deepEqual(foundations.block.politica, { arranque: "auto", receta: "auto", push_pr: "auto" });
	assert.deepEqual(foundations.block.reglas, { dudas: "decidir", rendirse: "seguir", incierta: "repetir" }); assert.equal(foundations.block.confirmar_apagado, true);
	assert.deepEqual(foundations.block.confirmar, ["git push *"], "las reglas quedan guardadas, apagadas");
	assert.deepEqual(lifecycle.block.continuity, { entry: "auto", review: "auto", fix: "auto", land: "auto", ship: "auto" });
	assert.equal(lifecycle.block.land.mode, "auto"); assert.equal(lifecycle.block.land.maxRisk, "high-despite-warnings");
	assert.deepEqual(lifecycle.block.review.provider, LIFECYCLE.review.provider, "no toca quién revisa");
	assert.deepEqual((await f.local()).allowed, ["git log", "npm test"], "no toca lo local");
});

test("process_save: camino rápido «De punta a punta» guarda dudas por fase y rendirse salvo security, y se relee como ese preset", async (t) => {
	const f = await configured(t);
	f.uiControl.foundations = quick(/^De punta a punta/); await f.run("omi-foundations");
	assert.equal(f.foundationsScreens.length, 2, "el camino y el resumen: nada más"); assert.equal(f.saves(), 1);
	const stored = f.kb.documents.at(-1)!.cuerpo, foundations = parseFoundations(stored, REPO), lifecycle = parseLifecycleConfig(stored, REPO);
	assert.ok(foundations.status === "valid" && lifecycle.status === "valid");
	assert.deepEqual(foundations.block.reglas, { dudas: "decidir_tras_receta", rendirse: "seguir_salvo_security", incierta: "repetir" });
	assert.deepEqual(foundations.block.politica, { arranque: "auto", receta: "auto", push_pr: "auto" });
	assert.equal((await f.local()).foundations?.accepted?.block.reglas?.dudas, "decidir_tras_receta", "la aceptación local lleva el valor nuevo");
	assert.equal(readPreset(processConfig(REPO, foundations.block, lifecycle.block)), "end-to-end");
	// Al volver a abrir /omi-foundations, el camino vigente va primero.
	f.uiControl.foundations = () => [KEYS.esc]; await f.run("omi-foundations");
	assert.match(f.foundationsScreens.at(-1)?.[0] ?? "", /1\. De punta a punta \(actual\)/);
});

test("process_save: abrir, recorrer y salir con Esc o «No guardar» no escribe la KB, las aceptaciones ni lo local", async (t) => {
	const f = await configured(t); const before = await f.local(), reads = f.kb.calls.length;
	for (const summary of [[KEYS.esc], ["3"]]) {
		f.uiControl.foundations = everything(() => summary); await f.run("omi-foundations");
		assert.equal(f.saves(), 0); assert.deepEqual(await f.local(), before);
	}
	assert.ok(f.kb.calls.slice(reads).every((call) => call.tool !== "guardar"), "sólo lecturas");
	assert.ok(f.messages.some((message) => /Configuración cancelada: no se guardó nada/.test(message)));
	assert.match(f.messages.at(-1) ?? "", /^No se guardó nada/);
});

test("process_save: si el lifecycle cambia en la KB mientras se edita, Guardar no escribe nada", async (t) => {
	const f = await configured(t); const before = await f.local();
	const other = lifecycleConfig(REPO, (block) => { block.ship = { status: "manual", targets: [] }; });
	f.uiControl.foundations = everything(() => { f.kb.perillas("repo", `${renderFoundationsBlock(FOUNDATIONS)}\n\n${renderLifecycleBlock(other)}\n`); return ["1"]; });
	await f.run("omi-foundations");
	assert.equal(f.saves(), 0); assert.ok(f.messages.some((message) => /cambió en la KB mientras la editabas/.test(message)));
	assert.deepEqual(await f.local(), before, "tampoco escribe lo local");
});

test("process_save: los comandos borrados ya no existen: /omi-setup, /omi-permitidos, /omi-work profiles y /omi-work foundations", async (t) => {
	const f = await developmentFixture(t);
	for (const name of ["omi-setup", "omi-permitidos"]) assert.throws(() => f.run(name), /Comando no registrado/, name);
	for (const verb of ["profiles", "foundations"]) {
		await f.command(verb);
		assert.match(f.messages.at(-1) ?? "", /^Uso: \/omi-work /, verb); assert.doesNotMatch(f.messages.at(-1) ?? "", /\bprofiles\b|\| foundations\b/);
	}
	assert.match(f.messages.at(-1) ?? "", /configurar: \/omi-foundations/);
	f.uiControl.foundations = () => [KEYS.esc]; await f.run("omi-foundations");
	assert.equal(f.foundationsScreens.length, 1, "/omi-foundations es el único comando");
});
