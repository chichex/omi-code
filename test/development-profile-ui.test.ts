import assert from "node:assert/strict";
import { test } from "node:test";
import { agentDir } from "../src/core/paths.ts";
import { modelProfileStore } from "../src/tui/development-profile-store.ts";
import { developmentFixture } from "./helpers/development.ts";
import { inDetail } from "./helpers/foundations-guide.ts";
import { optionKey } from "./helpers/process-flow.ts";
import { KEYS, typed } from "./helpers/questions.ts";

type Step = [RegExp, (screen: string) => readonly string[]];
const pick = (label: RegExp) => (screen: string) => [optionKey(screen, label)];
const write = (text: string) => (screen: string) => [optionKey(screen, /^Escribir otra respuesta/), ...typed(text), KEYS.enter];
const keep: (screen: string) => readonly string[] = () => [KEYS.enter];
const stages = (models: Partial<Record<string, RegExp>> = {}): Step[] => ["Clasificar", "Explorar", "Planificar", "Implementar", "Verificar", "Review local"].map((stage): Step => [new RegExp(`¿Qué modelo usa en ${stage}`), models[stage] ? pick(models[stage]!) : keep]);
/** Modelos de /omi-foundations, pantalla por pantalla: cada paso dice qué pregunta espera y qué tecla aprieta. */
function models(steps: Step[]) {
	return inDetail({ Modelos: (screen) => {
		const step = steps.shift(); assert.ok(step, `pantalla de más:\n${screen}`);
		assert.match(screen, step[0]); return step[1](screen);
	} });
}

// #115: /omi-work profiles se borró; los perfiles son el bloque 7 de /omi-foundations y sólo Guardar los escribe.
test("Modelos de /omi-foundations: crea perfiles, elige el predeterminado y uno para el próximo trabajo, sin KB y sin cambiar el chat", async t => {
	const f = await developmentFixture(t);
	const store = modelProfileStore(agentDir(f.home));
	const chat = f.context.model;
	const available = ["uno", "dos"].map(provider => ({ provider, id: "same/model", api: "openai-completions" }));
	Reflect.set(f.context.modelRegistry, "getAvailable", () => available);
	const run = async (steps: Step[]) => { f.uiControl.foundations = models(steps); await f.run("omi-foundations"); assert.deepEqual(steps.map(([pattern]) => String(pattern)), [], `se recorrieron todas las pantallas:\n${f.foundationsScreens.map(screens => screens.at(-1)).join("\n---\n")}`); };
	await run([
		[/¿Qué perfil de modelos usa por defecto\?/, pick(/^Editar perfiles/)],
		[/¿Qué hacés con los perfiles\?/, pick(/^Crear perfil/)], [/¿Cómo se llama el perfil\?/, write("Rápido")], ...stages(),
		[/¿Qué hacés con los perfiles\?/, pick(/^Crear perfil/)], [/¿Cómo se llama el perfil\?/, write("Cuidadoso")], ...stages({ Verificar: /^dos\/same\/model$/, "Review local": /^uno\/same\/model$/ }),
		[/¿Qué hacés con los perfiles\?/, pick(/^Listo/)], [/¿Qué perfil de modelos usa por defecto\?/, pick(/^Rápido$/)],
	]);
	assert.ok(f.messages.some(message => /Sin KB \(KB no disponible\): sólo se editan los modelos/.test(message)), "sin KB avisa qué se edita");
	assert.equal(f.foundationsScreens.some(screens => /¿Cómo querés configurar OMI/.test(screens[0] ?? "")), false, "sin KB no hay caminos rápidos");
	assert.deepEqual(await store.readCatalog(), { version: 1, defaultProfile: "Rápido", profiles: [
		{ name: "Rápido", models: {} }, { name: "Cuidadoso", models: { verify: { provider: "dos", id: "same/model" }, reviewLocal: { provider: "uno", id: "same/model" } } },
	] });
	await run([[/¿Qué perfil de modelos usa por defecto\?/, pick(/^Editar perfiles/)], [/¿Qué hacés con los perfiles\?/, pick(/^Usar uno sólo en el próximo trabajo/)],
		[/¿Qué perfil usa sólo el próximo trabajo/, pick(/^Cuidadoso$/)], [/¿Qué hacés con los perfiles\?/, pick(/^Listo/)], [/¿Qué perfil de modelos usa por defecto\?/, keep]]);
	await f.command("status"); assert.match(f.messages.at(-1) ?? "", /Próximo trabajo: Cuidadoso · \/omi-foundations/);
	// Esc no escribe: ni el catálogo ni la elección del próximo trabajo.
	f.uiControl.foundations = models([[/¿Qué perfil de modelos usa por defecto\?/, () => [KEYS.esc]]]); await f.run("omi-foundations");
	await f.command("status"); assert.match(f.messages.at(-1) ?? "", /Próximo trabajo: Cuidadoso/);
	await run([[/¿Qué perfil de modelos usa por defecto\?/, pick(/^Editar perfiles/)], [/¿Qué hacés con los perfiles\?/, pick(/^Eliminar Rápido/)],
		[/¿Qué hacés con los perfiles\?/, pick(/^Usar uno sólo en el próximo trabajo/)], [/¿Qué perfil usa sólo el próximo trabajo/, pick(/^El predeterminado/)],
		[/¿Qué hacés con los perfiles\?/, pick(/^Listo/)], [/¿Qué perfil de modelos usa por defecto\?/, keep]]);
	assert.ok(f.foundationsScreens.some(screens => /Modelos · perfil Rápido: eliminado/.test(screens[0] ?? "")), "el resumen dice lo que cambió");
	assert.deepEqual(await store.readCatalog(), { version: 1, defaultProfile: null, profiles: [{ name: "Cuidadoso", models: { verify: { provider: "dos", id: "same/model" }, reviewLocal: { provider: "uno", id: "same/model" } } }] });
	await f.command("status"); assert.doesNotMatch(f.messages.at(-1) ?? "", /Próximo trabajo/);
	assert.equal(f.context.model, chat);
});

test("status y progreso muestran modelo efectivo base en trabajos legados y asignado al retomar", async t => {
	const f = await developmentFixture(t); await f.start();
	await f.command("status"); assert.match(f.messages.at(-1) ?? "", /Modelo base: mock\/mock/);
	const state = await f.state();
	await modelProfileStore(agentDir(f.home)).pinSelection({ commonDir: f.checkout.commonDir, issue: state.source.number, url: state.source.url }, { name: "Fijo", models: { explore: { provider: "two", id: "target" } } });
	const find = f.context.modelRegistry.find;
	const base = f.context.model;
	Reflect.set(f.context.modelRegistry, "find", (provider: string, id: string) => provider === "two" ? { provider, id } : provider === base?.provider && id === base.id ? base : find(provider, id));
	await f.attach();
	await f.command("status"); assert.match(f.messages.at(-1) ?? "", /Perfil Fijo · Explorar: two\/target/);
	assert.match(JSON.stringify(f.progress.at(-1)), /Perfil Fijo · Explorar: two\/target/);
	Reflect.set(f.context.modelRegistry, "hasConfiguredAuth", (m: { provider: string }) => m.provider !== "two");
	await f.command("status"); assert.match(f.messages.at(-1) ?? "", /Explorar · two\/target.*autenticación/);
	Reflect.set(f.context.modelRegistry, "hasConfiguredAuth", (m: { provider: string }) => m.provider !== "mock");
	await f.explore();
	await f.command("status"); assert.match(f.messages.at(-1) ?? "", /Planificar.*mock\/mock.*autenticado/);
	assert.match(JSON.stringify(f.progress.at(-1)), /Planificar.*mock\/mock.*autenticado/);
});

test("sin asignación del loop, status no muestra un modelo base sin autenticación como disponible", async t => {
	const f = await developmentFixture(t); await f.start();
	const state = await f.state();
	await modelProfileStore(agentDir(f.home)).pinSelection({ commonDir: f.checkout.commonDir, issue: state.source.number, url: state.source.url }, { name: "Sólo clasifica", models: { classify: { provider: "two", id: "target" } } });
	await f.attach();
	await f.command("status"); assert.match(f.messages.at(-1) ?? "", /Sólo clasifica · Modelo base: mock\/mock/);
	Reflect.set(f.context.modelRegistry, "hasConfiguredAuth", (m: { provider: string }) => m.provider !== "mock");
	await f.command("status"); assert.match(f.messages.at(-1) ?? "", /Sólo clasifica · Modelo base: no disponible/);
});
