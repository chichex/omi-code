import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_PROFILES, addProfile, profileNameProblem, removeProfile, renameProfile, setCell, setDefaultProfile } from "../src/harness/model-profile-draft.ts";
import { parseProfileCatalog, type ProfileCatalog } from "../src/harness/model-profiles.ts";

const empty: ProfileCatalog = { version: 1, defaultProfile: null, profiles: [] };
const sonnet = { provider: "anthropic", id: "claude-sonnet-5-5", thinking: "medium" as const };
const haiku = { provider: "anthropic", id: "claude-haiku-5-5" };

test("borrador de perfiles: el primero queda predeterminado y los siguientes no lo desplazan", () => {
	const one = addProfile(empty, "  Rápido  ");
	assert.deepEqual(one, { version: 1, defaultProfile: "Rápido", profiles: [{ name: "Rápido", models: {} }] });
	assert.equal(addProfile(one, "Cuidadoso").defaultProfile, "Rápido");
	assert.deepEqual(empty, { version: 1, defaultProfile: null, profiles: [] }, "no muta el catálogo recibido");
	assert.equal(MAX_PROFILES, 64, "el tope de la tabla es el del formato");
	assert.throws(() => parseProfileCatalog({ version: 1, defaultProfile: null, profiles: Array.from({ length: MAX_PROFILES + 1 }, (_, i) => ({ name: `P${i}`, models: {} })) }));
});

test("borrador de perfiles: asignar y vaciar celdas, con el orquestador como fila propia", () => {
	const base = addProfile(empty, "Rápido");
	const filled = setCell(setCell(base, "Rápido", "orchestrator", sonnet), "Rápido", "classify", haiku);
	assert.deepEqual(filled.profiles[0], { name: "Rápido", orchestrator: sonnet, models: { classify: haiku } });
	assert.deepEqual(parseProfileCatalog(filled), filled, "lo que arma el borrador es un catálogo válido");
	const cleared = setCell(setCell(filled, "Rápido", "orchestrator", undefined), "Rápido", "classify", undefined);
	assert.deepEqual(cleared.profiles[0], { name: "Rápido", models: {} }, "vaciar no deja claves colgando");
	assert.deepEqual(filled.profiles[0]!.models, { classify: haiku }, "vaciar no muta el borrador anterior");
	assert.deepEqual(setCell(filled, "No existe", "plan", haiku), filled, "un perfil que no está no cambia nada");
});

test("borrador de perfiles: renombrar arrastra el predeterminado y eliminar lo deja en ninguno", () => {
	const two = setCell(addProfile(addProfile(empty, "Rápido"), "Cuidadoso"), "Rápido", "plan", haiku);
	const renamed = renameProfile(two, "Rápido", " Veloz ");
	assert.deepEqual(renamed.profiles.map((profile) => profile.name), ["Veloz", "Cuidadoso"], "conserva el orden de las columnas");
	assert.equal(renamed.defaultProfile, "Veloz"); assert.deepEqual(renamed.profiles[0]!.models, { plan: haiku });
	assert.equal(renameProfile(two, "Cuidadoso", "Lento").defaultProfile, "Rápido", "renombrar otro no toca el predeterminado");
	const removed = removeProfile(two, "Rápido");
	assert.deepEqual(removed, { version: 1, defaultProfile: null, profiles: [{ name: "Cuidadoso", models: {} }] }, "no se elige otro predeterminado por la persona");
	assert.equal(removeProfile(two, "Cuidadoso").defaultProfile, "Rápido");
	assert.equal(setDefaultProfile(two, "Cuidadoso").defaultProfile, "Cuidadoso"); assert.equal(setDefaultProfile(two, null).defaultProfile, null);
});

test("borrador de perfiles: un nombre vacío, largo, invisible o repetido se rechaza antes de entrar al borrador", () => {
	const one = addProfile(empty, "Rápido");
	for (const bad of ["", "   ", "x".repeat(81), "con\ttab", "con​cero"]) assert.equal(profileNameProblem(one, bad), "Un nombre visible de hasta 80 caracteres", JSON.stringify(bad));
	assert.equal(profileNameProblem(one, " Rápido "), "Ya hay un perfil con ese nombre");
	assert.equal(profileNameProblem(one, "Rápido", "Rápido"), undefined, "renombrar a su mismo nombre no choca consigo mismo");
	assert.equal(profileNameProblem(one, "x".repeat(80)), undefined);
	// Lo que el borrador acepta, el formato también: si no, Ctrl+S fallaría con un nombre que la tabla dejó pasar.
	assert.doesNotThrow(() => parseProfileCatalog(addProfile(one, "x".repeat(80))));
});
