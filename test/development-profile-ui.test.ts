import assert from "node:assert/strict";
import { test } from "node:test";
import { agentDir } from "../src/core/paths.ts";
import { modelProfileStore } from "../src/tui/development-profile-store.ts";
import { developmentFixture } from "./helpers/development.ts";

test("/omi-work profiles administra varios perfiles, predeterminado y elección temporal sin cambiar el chat", async t => {
	const f = await developmentFixture(t);
	const store = modelProfileStore(agentDir(f.home));
	const chat = f.context.model;
	const models = ["uno", "dos"].map(provider => ({ provider, id: "same/model", api: "openai-completions" }));
	Reflect.set(f.context.modelRegistry, "getAvailable", () => models);
	const choose = async (...answers: RegExp[]) => {
		f.uiControl.select = (_title, choices) => {
			const next = answers.shift();
			if (!next) return undefined;
			const match = choices.find(label => next.test(label));
			assert.ok(match, `${next} no aparece en ${choices.join(", ")}`);
			return match;
		};
		await f.command("profiles");
		assert.deepEqual(answers, []);
	};
	f.context.ui.input = async () => "Rápido";
	await choose(/^Crear perfil/);
	f.context.ui.input = async () => "Cuidadoso";
	await choose(/^Crear perfil/);
	await choose(/^Editar perfil/, /Cuidadoso/, /^Verificar \(incluye lentes locales\)/, /^dos\/same\/model$/);
	await choose(/^Editar perfil/, /Cuidadoso/, /^Review local post-PR/, /^uno\/same\/model$/);
	await choose(/^Cambiar predeterminado/, /^Rápido$/);
	assert.deepEqual(await store.readCatalog(), { version: 1, defaultProfile: "Rápido", profiles: [
		{ name: "Rápido", models: {} }, { name: "Cuidadoso", models: { verify: { provider: "dos", id: "same/model" }, reviewLocal: { provider: "uno", id: "same/model" } } },
	] });
	await choose(/^Elegir para el próximo/, /^Cuidadoso$/);
	await f.command("status"); assert.match(f.messages.at(-1) ?? "", /Próximo trabajo: Cuidadoso/);
	await choose(/^Cancelar elección/);
	await f.command("status"); assert.doesNotMatch(f.messages.at(-1) ?? "", /Próximo trabajo: Cuidadoso/);
	await choose(/^Cambiar predeterminado/, /^Ningún perfil$/);
	await choose(/^Eliminar perfil/, /Rápido/);
	assert.equal((await store.readCatalog()).defaultProfile, null);
	assert.deepEqual((await store.readCatalog()).profiles.map(p => p.name), ["Cuidadoso"]);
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
