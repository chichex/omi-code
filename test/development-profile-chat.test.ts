import assert from "node:assert/strict";
import { test } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ProfileCatalog } from "../src/harness/model-profiles.ts";
import { sessionChat } from "../src/tui/development-profile-chat.ts";
import { SESSION_PROFILE_ENTRY } from "../src/tui/development-profile-session.ts";

const physical = (provider: string, id: string, extra: Partial<Model<Api>> = {}): Model<Api> => ({ id, name: id, provider, api: "anthropic-messages", baseUrl: "https://example.invalid", reasoning: true, input: ["text"], contextWindow: 200000, maxTokens: 8192, cost: { input: 1, output: 5, cacheRead: 0, cacheWrite: 0 }, ...extra } as Model<Api>);
const sonnet = physical("anthropic", "claude-sonnet-5-5"), haiku = physical("anthropic", "claude-haiku-5-5"), plain = physical("local", "sin-razonar", { reasoning: false }), small = physical("local", "chico", { contextWindow: 8000 });
const router = physical("omi-development", "work-profile", { api: "pi-virtual" as Api });
const catalog: ProfileCatalog = { version: 1, defaultProfile: "Rápido", profiles: [
	{ name: "Rápido", orchestrator: { provider: "anthropic", id: "claude-sonnet-5-5", thinking: "high" }, models: {} },
	{ name: "Barato", orchestrator: { provider: "anthropic", id: "claude-haiku-5-5" }, models: {} },
	{ name: "Vacío", models: { plan: { provider: "anthropic", id: "claude-sonnet-5-5" } } },
] };
const key = (model: { provider: string; id: string }) => `${model.provider}/${model.id}`;

/** Una sesión mínima: el modelo del chat, la rama y lo que el chat le pide a Pi. */
function fixture(options: { catalog?: ProfileCatalog; model?: Model<Api>; launchModel?: string; models?: Model<Api>[] } = {}) {
	const s = { catalog: options.catalog ?? catalog, model: options.model ?? haiku as Model<Api> | undefined, thinking: "off", idle: true, queued: false, tokens: 1000 as number | undefined, work: false, locked: undefined as string | undefined,
		mode: "tui", hasUI: true, unauthenticated: new Set<string>(), readFails: false, chosen: undefined as string | null | undefined };
	const handlers = new Map<string, ((event: unknown, ctx: ExtensionContext) => unknown)[]>();
	const set: string[] = [], levels: string[] = [], notices: string[] = [], rebased: string[] = [];
	const models = options.models ?? [sonnet, haiku, plain, small, router];
	const pi = {
		on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => { handlers.set(name, [...handlers.get(name) ?? [], handler]); },
		setModel: async (model: Model<Api>) => { if (s.unauthenticated.has(model.provider)) return false; set.push(key(model)); s.model = model; return true; },
		setThinkingLevel: (level: string) => { levels.push(level); s.thinking = level; },
	} as unknown as ExtensionAPI;
	const ctx = {
		get model() { return s.model; }, get thinkingLevel() { return s.thinking; }, get mode() { return s.mode; }, get hasUI() { return s.hasUI; },
		isIdle: () => s.idle, hasPendingMessages: () => s.queued, getContextUsage: () => s.tokens === undefined ? undefined : { tokens: s.tokens },
		modelRegistry: { find: (provider: string, id: string) => models.find((model) => model.provider === provider && model.id === id), hasConfiguredAuth: (model: Model<Api>) => !s.unauthenticated.has(model.provider) },
		sessionManager: { getBranch: () => s.chosen === undefined ? [] : [{ type: "custom", customType: SESSION_PROFILE_ENTRY, data: { profile: s.chosen } }] },
		ui: { notify: (message: string, tone: string) => { notices.push(`${tone}: ${message}`); } },
	} as unknown as ExtensionContext;
	const session = { get state() { return s.work ? {} : undefined; }, get lockedReason() { return s.locked; } } as unknown as Parameters<typeof sessionChat>[1];
	const chat = sessionChat(pi, session, { readCatalog: async () => { if (s.readFails) throw new Error("disco roto"); return s.catalog; } },
		{ launchModel: options.launchModel, onChange: (_ctx, model, thinking) => { rebased.push(`${key(model)}:${thinking}`); } });
	const emit = async (name: string) => { for (const handler of handlers.get(name) ?? []) await handler({}, ctx); };
	return { s, ctx, chat, set, levels, notices, rebased, emit, apply: (reason: Parameters<typeof chat.apply>[1] = "start") => chat.apply(ctx, reason) };
}
const untouched = (f: ReturnType<typeof fixture>, message: string) => { assert.deepEqual(f.set, [], message); assert.deepEqual(f.levels, [], message); assert.deepEqual(f.rebased, [], message); };

test("chat de la sesión: el orquestador del perfil predeterminado pasa a ser el modelo y el effort del chat", async () => {
	const f = fixture(); await f.apply();
	assert.deepEqual(f.set, ["anthropic/claude-sonnet-5-5"]); assert.deepEqual(f.levels, ["high"]);
	assert.deepEqual(f.notices, ["info: Perfil Rápido: el chat usa anthropic/claude-sonnet-5-5 · high."]);
	assert.deepEqual(f.rebased, ["anthropic/claude-sonnet-5-5:high"], "el base de los trabajos sigue al chat");
	// Ya vigente: revisar otra vez no toca nada ni avisa.
	await f.apply("tree"); await f.apply("stop");
	assert.equal(f.set.length, 1); assert.equal(f.levels.length, 1); assert.equal(f.notices.length, 1);
});

test("chat de la sesión: la elección de la sesión gana al predeterminado, y un orquestador sin effort no toca el del chat", async () => {
	const f = fixture({ model: sonnet }); f.s.chosen = "Barato"; f.s.thinking = "medium";
	await f.apply();
	assert.deepEqual(f.set, ["anthropic/claude-haiku-5-5"]); assert.deepEqual(f.levels, [], "sin effort en la celda queda el del chat");
	assert.deepEqual(f.notices, ["info: Perfil Barato: el chat usa anthropic/claude-haiku-5-5."]); assert.deepEqual(f.rebased, ["anthropic/claude-haiku-5-5:medium"]);
	// Soltar la elección (null) vuelve al predeterminado.
	f.s.chosen = null; await f.apply("saved");
	assert.deepEqual(f.set, ["anthropic/claude-haiku-5-5", "anthropic/claude-sonnet-5-5"]); assert.deepEqual(f.levels, ["high"]);
});

test("chat de la sesión: mismo modelo y otro effort sólo cambia el effort, sin aviso; un nivel que el modelo no admite se acota", async () => {
	const f = fixture({ model: sonnet }); f.s.thinking = "low";
	await f.apply();
	assert.deepEqual(f.set, []); assert.deepEqual(f.levels, ["high"]); assert.deepEqual(f.notices, []);
	const flat = fixture({ model: plain, catalog: { version: 1, defaultProfile: "Local", profiles: [{ name: "Local", orchestrator: { provider: "local", id: "sin-razonar", thinking: "xhigh" }, models: {} }] } });
	await flat.apply();
	untouched(flat, "un modelo que no razona queda en off: ya es lo vigente"); assert.deepEqual(flat.notices, []);
});

test("chat de la sesión: sin catálogo, sin predeterminado o sin orquestador, queda el modelo de Pi", async () => {
	for (const [name, value, chosen] of [
		["catálogo vacío", { version: 1, defaultProfile: null, profiles: [] }, undefined],
		["sin predeterminado", { ...catalog, defaultProfile: null }, undefined],
		["perfil sin orquestador", catalog, "Vacío"],
	] as const) {
		const f = fixture({ catalog: value as ProfileCatalog }); f.s.chosen = chosen;
		await f.apply(); await f.apply("saved");
		untouched(f, name); assert.deepEqual(f.notices, [], name);
	}
});

test("chat de la sesión: con un trabajo activo o bloqueado manda el enrutador, y sin TUI manda quien lanzó el proceso", async () => {
	const working = fixture(); working.s.work = true; await working.apply();
	untouched(working, "trabajo activo"); assert.deepEqual(working.notices, [], "revisar solo no avisa nada");
	// Guardar la tabla en pleno trabajo sí: la persona pidió el cambio y tiene que saber cuándo llega.
	await working.apply("saved");
	untouched(working, "trabajo activo, tabla guardada");
	assert.deepEqual(working.notices, ["info: Hay un trabajo activo y conserva su perfil fijado: el chat toma el orquestador del perfil de la sesión al salir con /omi-work stop."]);
	const locked = fixture(); locked.s.locked = "estado ilegible"; await locked.apply();
	untouched(locked, "harness bloqueado");
	for (const [mode, hasUI] of [["print", false], ["json", false], ["rpc", true]] as const) {
		const f = fixture(); f.s.mode = mode; f.s.hasUI = hasUI; await f.apply();
		untouched(f, mode); assert.deepEqual(f.notices, [], mode);
	}
	// Al soltar el trabajo, /omi-work stop vuelve a revisar: ahí sí se aplica.
	working.s.work = false; await working.apply("stop");
	assert.deepEqual(working.set, ["anthropic/claude-sonnet-5-5"]);
});

test("chat de la sesión: --model gana en ese arranque y lo avisa una vez; guardar la tabla lo deja de lado", async () => {
	const f = fixture({ launchModel: "haiku" });
	await f.apply(); await f.apply("tree"); await f.apply("stop"); await f.apply("foundations");
	untouched(f, "el flag gana");
	assert.deepEqual(f.notices, ["info: El chat de este arranque usa --model haiku. El orquestador del perfil «Rápido» (anthropic/claude-sonnet-5-5) se aplica al chat con Ctrl+S en Perfiles (OMI › p); un trabajo nuevo usa el perfil igual."]);
	await f.apply("saved");
	assert.deepEqual(f.set, ["anthropic/claude-sonnet-5-5"]);
	await f.apply("tree"); assert.equal(f.set.length, 1, "después de guardar, el perfil manda");
});

test("chat de la sesión: un --model igual al orquestador no avisa nada, y el flag no alcanza a otra sesión del mismo proceso", async () => {
	// Retomar con herdr relanza OMI con --model <el que tenía>: si ya es el orquestador, no hay conflicto que contar.
	const equal = fixture({ launchModel: "anthropic/claude-sonnet-5-5", model: sonnet }); equal.s.thinking = "high";
	await equal.apply(); await equal.apply("tree");
	untouched(equal, "ya es lo vigente"); assert.deepEqual(equal.notices, []);
	// /new, /resume o fork: esa sesión ya no es el arranque que pidió --model.
	const other = fixture({ launchModel: "haiku" });
	await other.apply("session");
	assert.deepEqual(other.set, ["anthropic/claude-sonnet-5-5"]); assert.deepEqual(other.notices, ["info: Perfil Rápido: el chat usa anthropic/claude-sonnet-5-5 · high."]);
});

test("chat de la sesión: un trabajo que arranca mientras se lee el catálogo se queda con el modelo", async () => {
	const f = fixture(); let release!: () => void;
	const read = new Promise<void>((resolve) => { release = resolve; });
	const chat = sessionChat({ on() {}, setModel: async () => { f.set.push("cambió"); return true; }, setThinkingLevel() {} } as never,
		{ get state() { return f.s.work ? {} : undefined; }, get lockedReason() { return undefined; } } as never, { readCatalog: async () => { await read; return catalog; } });
	const applying = chat.apply(f.ctx, "settled");
	f.s.work = true; release(); await applying;
	assert.deepEqual(f.set, [], "el enrutador ya manda: el chat no le cambia el modelo por detrás");
});

test("chat de la sesión: un perfil elegido que ya no existe cae al predeterminado y lo avisa una sola vez", async () => {
	const f = fixture(); f.s.chosen = "Borrado";
	await f.apply(); await f.apply("tree");
	assert.deepEqual(f.set, ["anthropic/claude-sonnet-5-5"]);
	assert.deepEqual(f.notices.filter((notice) => notice.startsWith("warning")), ["warning: El perfil elegido para esta sesión («Borrado») ya no existe: el chat sigue al predeterminado. Elegí otro en Perfiles (OMI › p)."]);
	// El nombre sale de la rama de la sesión, que nadie validó: no puede llevar secuencias de control a la terminal.
	const hostile = fixture(); hostile.s.chosen = "x\x1b[2Jy\u202e";
	await hostile.apply();
	assert.ok(hostile.notices.every((notice) => !/[\p{Cc}\p{Cf}]/u.test(notice)), JSON.stringify(hostile.notices));
});

test("chat de la sesión: un orquestador ausente, virtual o sin autenticación no cambia el chat y lo avisa una vez", async () => {
	const gone = fixture({ models: [haiku] }); await gone.apply(); await gone.apply("tree");
	untouched(gone, "ausente");
	assert.deepEqual(gone.notices, ["warning: El orquestador del perfil «Rápido» (anthropic/claude-sonnet-5-5) no está disponible en esta máquina: el chat no cambia. Elegí otro en Perfiles (OMI › p)."]);
	const virtual = fixture({ catalog: { version: 1, defaultProfile: "Lazo", profiles: [{ name: "Lazo", orchestrator: { provider: "omi-development", id: "work-profile" }, models: {} }] } });
	await virtual.apply(); untouched(virtual, "el enrutador no es un orquestador"); assert.match(virtual.notices[0]!, /no está disponible en esta máquina/);
	const auth = fixture(); auth.s.unauthenticated.add("anthropic"); await auth.apply(); await auth.apply("tree");
	untouched(auth, "sin auth");
	assert.deepEqual(auth.notices, ["warning: El orquestador del perfil «Rápido» (anthropic/claude-sonnet-5-5) no tiene autenticación: el chat no cambia. Usá /login."]);
	// Tras /login, guardar la tabla lo vuelve a intentar y a avisar si hiciera falta.
	auth.s.unauthenticated.clear(); await auth.apply("saved");
	assert.deepEqual(auth.set, ["anthropic/claude-sonnet-5-5"]);
});

test("chat de la sesión: nunca cambia en medio de un turno; lo hace cuando el agente termina", async () => {
	const f = fixture(); f.s.idle = false;
	await f.apply("saved"); untouched(f, "turno en curso"); assert.deepEqual(f.notices, []);
	await f.emit("agent_settled"); untouched(f, "sigue ocupado: queda pendiente");
	f.s.idle = true; f.s.queued = true; await f.emit("agent_settled"); untouched(f, "hay mensajes en cola");
	f.s.queued = false; await f.emit("agent_settled");
	assert.deepEqual(f.set, ["anthropic/claude-sonnet-5-5"]); assert.deepEqual(f.levels, ["high"]);
	await f.emit("agent_settled"); await f.emit("session_compact");
	assert.equal(f.set.length, 1, "sin nada pendiente, los eventos no hacen nada");
	// Un trabajo que arrancó mientras tanto cancela lo pendiente.
	const raced = fixture(); raced.s.idle = false; await raced.apply("saved");
	raced.s.idle = true; raced.s.work = true; await raced.emit("agent_settled"); raced.s.work = false; await raced.emit("agent_settled");
	untouched(raced, "lo pendiente no sobrevive a un trabajo");
});

test("chat de la sesión: no pasa a un modelo donde no entra el contexto; reintenta después de compactar", async () => {
	const f = fixture({ catalog: { version: 1, defaultProfile: "Chico", profiles: [{ name: "Chico", orchestrator: { provider: "local", id: "chico", thinking: "low" }, models: {} }] } });
	f.s.tokens = 9000;
	await f.apply(); await f.apply("tree");
	untouched(f, "el contexto no entra");
	assert.deepEqual(f.notices, ["warning: El contexto de esta sesión supera el límite de local/chico: el chat cambia al orquestador después de /compact."]);
	await f.emit("agent_settled"); untouched(f, "terminar un turno no alcanza");
	f.s.tokens = 3000; await f.emit("session_compact");
	assert.deepEqual(f.set, ["local/chico"]); assert.deepEqual(f.levels, ["low"]);
	// Sin dato de uso (sesión nueva) no hay nada que comparar.
	const fresh = fixture({ catalog: f.s.catalog }); fresh.s.tokens = undefined; await fresh.apply();
	assert.deepEqual(fresh.set, ["local/chico"]);
});

test("chat de la sesión: si el chat quedó en el enrutador sin trabajo, el orquestador es la salida", async () => {
	const f = fixture({ model: router }); f.s.chosen = "Vacío";
	await f.apply("stop"); untouched(f, "sin orquestador no hay a dónde ir");
	f.s.chosen = "Rápido"; await f.apply("saved");
	assert.deepEqual(f.set, ["anthropic/claude-sonnet-5-5"]); assert.deepEqual(f.rebased, ["anthropic/claude-sonnet-5-5:high"]);
});

test("chat de la sesión: un catálogo ilegible no interrumpe el arranque", async () => {
	const f = fixture(); f.s.readFails = true;
	await f.apply(); await f.apply("tree");
	untouched(f, "sin catálogo no se cambia nada");
	assert.deepEqual(f.notices, ["warning: No se pudo aplicar el orquestador del perfil al chat: disco roto."]);
});
