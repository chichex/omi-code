// Lo que falta configurar se ofrece solo (Configurar ahora / Más adelante) y «Configurar ahora» abre /omi-foundations,
// el único comando (#115). Git temporal, KB en memoria, sin red.
// Cambio de requisito del dueño (2026-11-23): «todas estas fallas de que falta algo de configurar, que se detecten solas y te corra Foundations».
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { agentDir } from "../src/core/paths.ts";
import { FORMATO_ANTERIOR } from "../src/harness/config-doctor.ts";
import { foundationsDir, readTrust, trustPath } from "../src/harness/foundations-trust.ts";
import { DEFAULT_POLICY, parseFoundations, renderFoundationsBlock } from "../src/harness/foundations.ts";
import { defaultLifecycleConfig, lifecycleHash, renderLifecycleBlock } from "../src/harness/lifecycle-config.ts";
import { lifecycleTrustDir, readLifecycleTrust, writeLifecycleTrust } from "../src/harness/lifecycle-trust.ts";
import type { WaitLoader } from "../src/tui/development-loader.ts";
import { developmentFixture } from "./helpers/development.ts";
import { autoContinuity, continuityFixture } from "./helpers/lifecycle-continuity.ts";
import { acceptLifecycleConfig, AT } from "./helpers/lifecycle.ts";
import { memoryKb, type MemoryKb } from "./helpers/mock-kb.ts";
import { KEYS } from "./helpers/questions.ts";
import { inDetail, isPath, isSummary, keepAndSave, quick } from "./helpers/foundations-guide.ts";

const REPO = "test/repo";
const saves = (kb: MemoryKb) => kb.calls.filter((call) => call.tool === "guardar").length;
const trustKey = (kb: MemoryKb, repo = REPO) => ({ kbUrl: kb.url, product: repo.split("/")[1]!, repo });
const git = (root: string, ...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
/** La rama base que /omi-foundations lee de origin/HEAD. */
const originHead = (root: string) => git(root, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

/** `head: false`: origin sin origin/HEAD, como un `git remote add` sin set-head. `loader`: la espera de una lectura a pedido. */
async function fixture(t: TestContext, options: { body?: string | null; available?: string; args?: readonly string[]; head?: boolean; loader?: WaitLoader } = {}) {
	const kb = memoryKb({ products: ["repo"] }); if (options.body) kb.perillas("repo", options.body);
	if (options.available) kb.available = options.available;
	const background: Promise<void>[] = [];
	const f = await developmentFixture(t, { kb, ...(options.args ? { args: options.args } : {}), deps: { background: (work) => { background.push(work); }, ...(options.loader ? { loader: options.loader } : {}) } });
	if (options.head !== false) originHead(f.checkout.root);
	/** Una sesión interactiva nueva del mismo checkout: otra instancia de la extensión, sin mensajes. */
	const session = async (reason: string) => {
		Reflect.set(f.context, "sessionManager", SessionManager.create(f.checkout.root, join(f.home, `sessions-${reason}-${background.length}-${f.asked.length}`)));
		await f.attach(); await f.emit("session_start", { reason }); await Promise.all(background);
	};
	return Object.assign(f, { kb, session, settled: () => Promise.all(background) });
}
/** Cada oferta, por lo que dice que falta: «Foundations», «el lifecycle» o los dos. */
const titles = (f: { asked: string[][] }) => f.asked.map((screens) => /Falta configurar (.+?)\. ¿Lo configurás ahora\?/.exec((screens[0] ?? "").replace(/\s+/g, " "))?.[1] ?? "?");
const BOTH = "Foundations y el lifecycle", OFFER = /Configurar OMI en /;
const opened = (f: { foundationsScreens: string[][] }) => f.foundationsScreens.filter((screens) => isPath(screens[0] ?? "")).length;
const FOUNDATIONS = renderFoundationsBlock({ version: 2, repo: REPO, confirmar: [], politica: { ...DEFAULT_POLICY } });
const configuredLifecycle = () => ({ ...defaultLifecycleConfig(REPO, "main"), ship: { status: "not-applicable" as const, targets: [] }, continuity: { ...autoContinuity } });

test("config_setup: una revisión del lifecycle pendiente de aceptar: mantener todo muestra el resumen y Guardar la acepta", async (t) => {
	const f = await fixture(t, { body: `${FOUNDATIONS}\n\n${renderLifecycleBlock(configuredLifecycle())}` });
	f.uiControl.foundations = inDetail({}, () => [KEYS.esc]); await f.run("omi-foundations");
	const summary = (f.foundationsScreens.map((screens) => screens[0] ?? "").find(isSummary) ?? "").replace(/\s+/g, " ");
	assert.match(summary, /Lifecycle · la revisión de la KB queda aceptada en esta máquina/); assert.equal(saves(f.kb), 0);
	assert.equal((await readLifecycleTrust(lifecycleTrustDir(f.home), trustKey(f.kb))).kind, "missing", "Esc no acepta");
	f.uiControl.foundations = keepAndSave; await f.run("omi-foundations");
	const local = await readLifecycleTrust(lifecycleTrustDir(f.home), trustKey(f.kb));
	assert.ok(local.kind === "valid"); assert.equal(local.record.accepted?.blockHash, lifecycleHash(configuredLifecycle()));
});

test("config_setup: /omi-foundations puede reparar un bloque Foundations inválido e inequívoco sólo al Guardar", async (t) => {
	const body = `# Perillas\n\n\`\`\`omi-foundations\n{"version":2,"repo":"${REPO}","confirmar":["NO-HEREDAR"]}\n\`\`\`\n\nTexto ajeno intacto.\n`;
	const f = await fixture(t, { body, head: false });
	f.uiControl.foundations = inDetail({}, () => [KEYS.esc]); await f.run("omi-foundations");
	assert.equal(saves(f.kb), 0); assert.equal(f.kb.documents.at(-1)?.cuerpo, body);
	f.uiControl.foundations = keepAndSave; await f.run("omi-foundations");
	assert.equal(saves(f.kb), 1);
	const stored = f.kb.documents.at(-1)?.cuerpo ?? "";
	assert.ok(stored.startsWith("# Perillas\n\n")); assert.ok(stored.endsWith("\n\nTexto ajeno intacto.\n")); assert.doesNotMatch(stored, /NO-HEREDAR/);
	assert.equal(parseFoundations(stored, REPO).status, "valid");
});

test("config_setup: un solo Guardar de /omi-foundations crea Foundations y el lifecycle, y un «Más adelante» previo no impide abrirlo", async (t) => {
	const f = await fixture(t);
	f.uiControl.questions = (screen) => OFFER.test(screen) ? ["2"] : [KEYS.esc]; await f.start();
	assert.deepEqual(titles(f), [BOTH], "una sola oferta para las dos áreas");
	const lifecycle = await readLifecycleTrust(lifecycleTrustDir(f.home), trustKey(f.kb));
	assert.ok(lifecycle.kind === "valid"); assert.match(lifecycle.record.deferred?.revision ?? "", /^missing:/, "Más adelante posterga esa revisión del lifecycle");
	assert.equal((await readTrust(foundationsDir(f.home), trustKey(f.kb)))?.deferred?.revision, "foundations:missing", "y la de Foundations");
	f.uiControl.foundations = keepAndSave; await f.run("omi-foundations");
	assert.equal(saves(f.kb), 1, "un solo Guardar escribe la KB una vez");
	const stored = f.kb.documents.at(-1)?.cuerpo ?? "";
	assert.equal(parseFoundations(stored, REPO).status, "valid"); assert.match(stored, /omi-development-lifecycle/);
	assert.ok((await readTrust(foundationsDir(f.home), trustKey(f.kb)))?.accepted, "Foundations quedó aceptado");
	const accepted = await readLifecycleTrust(lifecycleTrustDir(f.home), trustKey(f.kb));
	assert.ok(accepted.kind === "valid"); assert.equal(accepted.record.accepted?.docId, f.kb.documents.at(-1)?.id, "el lifecycle también, con el mismo documento");
});

test("config_setup: sin KB, offline o caída, /omi-foundations no escribe la KB y abre sólo los modelos de esta máquina", async (t) => {
	const f = await fixture(t, { available: "la KB no conectó a tiempo (sin login en /mcp, sin red o lenta)" });
	f.uiControl.foundations = keepAndSave; await f.run("omi-foundations");
	assert.equal(saves(f.kb), 0); assert.equal(f.asked.length, 0);
	assert.ok(f.messages.some((message) => /Sin KB \(la KB no conectó a tiempo/.test(message)), "dice por qué no se edita la KB");
	assert.match(f.messages.at(-1) ?? "", /Sin cambios/);
	const offline = await fixture(t, { args: ["--offline"] }); offline.uiControl.foundations = keepAndSave; await offline.run("omi-foundations");
	assert.equal(offline.asked.length, 0); assert.ok(offline.messages.some((message) => /Sin KB \(sin red/.test(message)));
});

test("config_setup: una sesión interactiva nueva lo ofrece sola; resume, reload, fork y una sesión con mensajes, no", async (t) => {
	const f = await fixture(t); f.uiControl.questions = () => [KEYS.esc];
	await f.attach(); await f.emit("session_start", { reason: "startup" }); await f.settled();
	assert.equal(f.asked.length, 0, "abrir una sesión que ya tiene mensajes no es una sesión nueva");
	for (const reason of ["resume", "reload", "fork"]) { await f.session(reason); assert.equal(f.asked.length, 0, reason); }
	await f.session("startup"); assert.deepEqual(titles(f), [BOTH], "arranque de una sesión nueva: una oferta para lo que falta");
	await f.session("new"); assert.deepEqual(titles(f), [BOTH], "mostrada y cerrada con Esc, /new no la repite");
	await f.session("startup"); assert.deepEqual(titles(f), [BOTH], "un tercer arranque tampoco");
	assert.equal(saves(f.kb), 0); assert.equal(await readTrust(foundationsDir(f.home), trustKey(f.kb)), undefined);
	assert.equal((await readLifecycleTrust(lifecycleTrustDir(f.home), trustKey(f.kb))).kind, "missing", "Esc no equivale a postergar ni aceptar");
});

test("config_setup: Más adelante al arrancar posterga las dos áreas; otra revisión sí se ofrece", async (t) => {
	const f = await fixture(t); f.uiControl.questions = () => ["2"];
	await f.session("startup"); await f.session("new");
	assert.deepEqual(titles(f), [BOTH]); assert.equal(saves(f.kb), 0);
	const key = trustKey(f.kb), fd = await readTrust(foundationsDir(f.home), key), lc = await readLifecycleTrust(lifecycleTrustDir(f.home), key);
	assert.ok(fd); assert.equal(fd.accepted, null); assert.equal(fd.deferred?.revision, "foundations:missing");
	assert.equal(lc.kind, "valid"); assert.equal(lc.record.accepted, null); assert.match(lc.record.deferred?.revision ?? "", /^missing:/);
	f.kb.perillas("repo", `\`\`\`omi-foundations\n{ "version": 2, "repo": "${REPO}" }\n\`\`\`\n`);
	f.uiControl.questions = () => [KEYS.esc]; await f.session("startup");
	assert.equal(titles(f).length, 2, "un bloque inválido nuevo es otra revisión: se vuelve a ofrecer"); assert.match(titles(f)[1]!, /^Foundations/);
});

test("config_setup: «Configurar ahora» al arrancar abre /omi-foundations y un Guardar resuelve las dos áreas", async (t) => {
	const f = await fixture(t); f.uiControl.questions = (screen) => OFFER.test(screen) ? ["1"] : [KEYS.esc];
	f.uiControl.foundations = quick(/^Todo con tu sí/);
	await f.session("startup");
	assert.deepEqual(titles(f), [BOTH]); assert.equal(opened(f), 1, "Configurar ahora abre el camino"); assert.equal(saves(f.kb), 1);
	await f.session("new"); assert.deepEqual(titles(f), [BOTH], "con todo guardado, una sesión nueva no ofrece nada");
});

test("config_setup: otra escritura local no cambia la revisión de arranque del lifecycle; otro bloque sí", async (t) => {
	const f = await fixture(t), block = configuredLifecycle();
	const key = await acceptLifecycleConfig(f.kb, f.home, f.checkout.root, block), dir = lifecycleTrustDir(f.home);
	// Otra revisión válida en la KB, todavía pendiente de aceptar.
	const next = { ...block, ship: { status: "manual" as const, targets: [] } };
	f.kb.perillas("repo", `${FOUNDATIONS}\n\n${renderLifecycleBlock(next)}`);
	f.uiControl.questions = () => [KEYS.esc]; await f.session("startup");
	const trust = await readLifecycleTrust(dir, key); assert.equal(trust.kind, "valid");
	await writeLifecycleTrust(dir, key, trust.record.revision, { ...trust.record, revision: trust.record.revision + 1 });
	await f.session("new"); assert.deepEqual(titles(f), ["el lifecycle"]);
	f.kb.perillas("repo", `${FOUNDATIONS}\n\n${renderLifecycleBlock({ ...next, corrections: { ...next.corrections, maxRounds: 1 } })}`);
	await f.session("startup"); assert.deepEqual(titles(f), ["el lifecycle", "el lifecycle"]);
});

test("config_setup: si el registro de arranque no se puede usar, /omi-foundations sigue disponible", async (t) => {
	const f = await fixture(t); const agent = agentDir(f.home);
	await mkdir(agent, { recursive: true }); await writeFile(join(agent, "setup-offers"), "no es un directorio");
	f.uiControl.questions = () => [KEYS.esc]; f.uiControl.foundations = () => [KEYS.esc];
	await f.session("startup"); assert.deepEqual(titles(f), []);
	await f.run("omi-foundations"); assert.equal(opened(f), 1); assert.equal(saves(f.kb), 0);
});

// Review de #93: la marca de arranque se toma antes del diálogo. Si el diálogo no llega a mostrarse, la oferta no se pierde.
test("config_setup: una oferta de arranque que no llegó a mostrarse vuelve en la próxima sesión nueva; mostrada y cerrada con Esc, no", async (t) => {
	for (const [body, title] of [[null, BOTH], [FOUNDATIONS, "el lifecycle"]] as const) {
		// La UI falla antes de montar la primera pregunta.
		const f = await fixture(t, { body }); f.uiControl.questions = () => [KEYS.esc];
		const custom = f.context.ui.custom.bind(f.context.ui); let broken = true;
		Reflect.set(f.context.ui, "custom", (...args: Parameters<typeof custom>) => { if (!broken) return custom(...args); broken = false; return Promise.reject(new Error("UI caída")); });
		await f.session("startup"); assert.equal(f.asked.length, 0, `${title}: la pregunta no se mostró`);
		assert.ok(f.messages.some((message) => /No se pudo ofrecer la configuración: UI caída/.test(message)));
		await f.session("new"); assert.deepEqual(titles(f), [title], `${title}: la oferta no se consumió`);
		await f.session("startup"); assert.equal(titles(f).length, 1, `${title}: mostrada y cerrada con Esc, no se repite`);
		// La sesión se cierra antes de montar la primera pregunta.
		const g = await fixture(t, { body }); g.uiControl.questions = () => [KEYS.esc];
		const mount = g.context.ui.custom.bind(g.context.ui); let closing = true;
		Reflect.set(g.context.ui, "custom", async (...args: Parameters<typeof mount>) => { if (closing) { closing = false; await g.emit("session_shutdown"); } return mount(...args); });
		await g.session("startup"); const shown = g.asked.length;
		await g.session("new"); assert.deepEqual(titles(g).slice(shown), [title], `${title}: un cierre antes de mostrarla no la consume`);
		assert.equal(saves(f.kb) + saves(g.kb), 0);
	}
});

test("config_setup: entrar al harness no queda limitado por una oferta de arranque", async (t) => {
	const f = await fixture(t); f.uiControl.questions = () => [KEYS.esc];
	await f.session("startup"); assert.deepEqual(titles(f), [BOTH]);
	// La misma instancia de la extensión, pero se retoma el issue preparado.
	Reflect.set(f.context, "sessionManager", f.manager); await f.start();
	assert.deepEqual(titles(f), [BOTH, BOTH]);
});

test("config_setup: publicar el draft no queda limitado por la marca de arranque del lifecycle", async (t) => {
	const background: Promise<void>[] = [];
	const { f, gh, kb } = await continuityFixture(t, { background: (work) => background.push(work) }); originHead(f.checkout.root);
	const block = kb.documents.at(-1)?.cuerpo ?? "";
	kb.perillas("app", `${renderFoundationsBlock({ version: 2, repo: "acme/app", confirmar: [], politica: { ...DEFAULT_POLICY } })}\n\n${block}`);
	Reflect.set(f.context, "sessionManager", SessionManager.create(f.checkout.root, join(f.home, "fresh-before-draft")));
	f.uiControl.questions = () => [KEYS.esc];
	await f.attach(); await f.emit("session_start", { reason: "startup" }); await Promise.all(background);
	assert.deepEqual(titles(f), ["el lifecycle"]);
	Reflect.set(f.context, "sessionManager", f.manager); await f.attach(); await f.command("pr");
	assert.deepEqual(titles(f), ["el lifecycle", "el lifecycle"]); assert.deepEqual(gh.mutations, []);
});

// La oferta abre un modal que toma el foco: lo que la persona tipea caería en sus opciones («2» es Más adelante).
test("config_setup: una sesión nueva no abre la oferta si la persona ya está escribiendo o arrancó con un prompt", async (t) => {
	const f = await fixture(t); f.uiControl.questions = () => ["2", KEYS.enter];
	f.uiControl.editorText = "arreglá los 2 bugs";
	await f.session("startup");
	assert.equal(f.asked.length, 0, "con texto en el editor no se abre ninguna pregunta");
	assert.equal(await readTrust(foundationsDir(f.home), trustKey(f.kb)), undefined, "no se postergó nada por una tecla al pasar");
	assert.ok(f.messages.some((message) => /Falta configurar Foundations y el lifecycle/.test(message) && /estabas escribiendo/.test(message) && /\/omi-foundations/.test(message)), "avisa qué falta y cómo seguir");
	f.uiControl.editorText = "  \n"; f.uiControl.questions = () => [KEYS.esc];
	await f.session("new"); assert.deepEqual(titles(f), [BOTH], "un editor en blanco no frena la oferta");
	const prompted = await fixture(t, { args: ["arreglá los 2 bugs"] }); prompted.uiControl.questions = () => [KEYS.esc];
	await prompted.session("startup");
	assert.equal(prompted.asked.length, 0, "omi \"prompt\": la sesión arranca con un turno, no con la oferta");
	await prompted.session("new"); assert.deepEqual(titles(prompted), [BOTH], "/new no trae el prompt del arranque");
});

// La lectura de la KB puede tardar hasta 30 s: si la charla ya empezó cuando termina, la sesión ya no es nueva.
test("config_setup: una lectura lenta no abre la oferta en medio de una charla que ya empezó mientras leía", async (t) => {
	const f = await fixture(t); f.uiControl.questions = () => [KEYS.esc];
	const ready = f.kb.ready; let release = () => {};
	const gate = new Promise<void>((resolve) => { release = resolve; });
	f.kb.ready = async (...args) => { await gate; return ready(...args); };
	const manager = SessionManager.create(f.checkout.root, join(f.home, "sessions-slow"));
	Reflect.set(f.context, "sessionManager", manager);
	await f.attach(); await f.emit("session_start", { reason: "startup" });
	// La persona pregunta y el turno termina antes que la lectura: idle, sin pendientes y con el editor vacío.
	manager.appendMessage({ role: "user", content: "¿Qué hace este repo?", timestamp: Date.now() });
	release(); await f.settled();
	assert.equal(f.asked.length, 0, "no aparece un modal entre dos turnos de una charla ya empezada");
	assert.equal(await readTrust(foundationsDir(f.home), trustKey(f.kb)), undefined, "no se postergó nada");
});

// Una configuración a la vez: el modal de una reemplazaría al de la otra y la persona vería un «cancelado» que no eligió.
test("config_setup: la oferta de una sesión nueva y /omi-foundations no abren dos configuraciones a la vez", async (t) => {
	const cancelled = (messages: string[]) => messages.filter((message) => /Configuración cancelada/.test(message)).length;
	// /omi-foundations primero: la oferta de fondo termina de leer mientras el comando todavía espera su lectura.
	let during: (() => Promise<void>) | undefined;
	const f = await fixture(t, { loader: async (_ctx, _title, work) => { await during?.(); return work(new AbortController().signal); } });
	f.uiControl.questions = () => [KEYS.esc]; f.uiControl.foundations = () => [KEYS.esc];
	Reflect.set(f.context, "sessionManager", SessionManager.create(f.checkout.root, join(f.home, "sessions-race"))); await f.attach();
	during = async () => { during = undefined; await f.emit("session_start", { reason: "startup" }); await f.settled(); };
	await f.run("omi-foundations");
	assert.deepEqual(titles(f), [], "no abre la oferta mientras está abierta la configuración que la persona pidió"); assert.equal(opened(f), 1);
	assert.equal(cancelled(f.messages), 1, "un solo «cancelado»: el Esc de la persona");
	// La oferta primero: con su modal abierto, /omi-foundations avisa en vez de abrir otro.
	const g = await fixture(t); let pending: Promise<void> | undefined;
	g.uiControl.questions = (screen) => { if (OFFER.test(screen)) pending ??= g.run("omi-foundations"); return [KEYS.esc]; };
	await g.session("startup"); await pending;
	assert.deepEqual(titles(g), [BOTH]); assert.equal(opened(g), 0, "el comando no abre una segunda configuración");
	assert.ok(g.messages.some((message) => /Ya hay una configuración abierta/.test(message) && /\/omi-foundations/.test(message)), "dice por qué y cómo seguir");
	assert.equal(cancelled(g.messages), 1); assert.equal(saves(g.kb), 0);
});

test("config_setup: sin UI, offline o con la KB caída no se ofrece ni al arrancar el harness ni al abrir una sesión", async (t) => {
	const rpc = await fixture(t); Reflect.set(rpc.context, "mode", "rpc"); await rpc.start(); await rpc.session("startup");
	assert.equal(rpc.asked.length, 0, "sin TUI no hay a quién preguntar");
	const offline = await fixture(t, { args: ["--offline"] }); await offline.session("startup");
	assert.equal(offline.asked.length, 0, "offline no ofrece");
	const down = await fixture(t, { available: "KB caída" }); await down.start(); await down.session("startup");
	assert.equal(down.asked.length, 0, "KB caída no es «falta configurar»"); assert.equal(saves(down.kb), 0);
});

test("config_setup: «Más adelante» no se repite en esa revisión y /omi-foundations sigue abriendo", async (t) => {
	const f = await fixture(t);
	f.uiControl.questions = (screen) => OFFER.test(screen) ? ["2"] : [KEYS.esc]; f.uiControl.foundations = () => [KEYS.esc];
	await f.start();
	assert.deepEqual(titles(f), [BOTH]);
	await f.session("startup");
	assert.deepEqual(titles(f), [BOTH], "la revisión postergada no vuelve a salir sola");
	await f.run("omi-foundations");
	assert.equal(opened(f), 1, "el comando abre igual"); assert.equal(saves(f.kb), 0);
});

test("config_setup: sin origin/HEAD la oferta omite el lifecycle sin avisar en cada sesión; /omi-foundations dice cómo resolverlo", async (t) => {
	const f = await fixture(t, { head: false });
	f.uiControl.questions = (screen) => OFFER.test(screen) ? ["2"] : [KEYS.esc];
	const warnings = () => f.messages.filter((message) => /git remote set-head origin --auto/.test(message)).length;
	await f.session("startup");
	assert.deepEqual(titles(f), ["Foundations"], "Foundations se ofrece igual"); assert.equal(warnings(), 0, "el arranque no avisa");
	await f.session("new");
	assert.deepEqual(titles(f), ["Foundations"], "Foundations quedó postergado y el lifecycle no se puede configurar"); assert.equal(warnings(), 0, "otra sesión nueva tampoco");
	f.uiControl.foundations = keepAndSave; await f.run("omi-foundations");
	assert.ok(warnings() >= 1, "a pedido sí dice qué falta");
	const path = f.foundationsScreens.map((screens) => screens[0] ?? "").find(isPath) ?? "";
	assert.match(path.replace(/\s+/g, " "), /Falta la rama base de origin/);
	const blocks = f.foundationsScreens.map((screens) => / · (\d\/7 \S+)/.exec((screens[0] ?? "").split("\n")[0] ?? "")?.[1]).filter(Boolean);
	assert.deepEqual([...new Set(blocks)], ["1/7 Autonomía", "2/7 Comandos", "4/7 Intentos", "7/7 Modelos"], "edita lo que no depende de la base");
	assert.equal(saves(f.kb), 1, "Guardar crea Foundations"); assert.doesNotMatch(f.kb.documents.at(-1)?.cuerpo ?? "", /omi-development-lifecycle/, "sin base no se escribe el lifecycle");
});

test("config_setup: un registro local del formato anterior se avisa como tal, sin nombrar versiones ni reescribirlo al cancelar", async (t) => {
	const f = await fixture(t); const dir = foundationsDir(f.home); await mkdir(dir, { recursive: true, mode: 0o700 });
	const legacy = JSON.stringify({ version: 1, ...trustKey(f.kb), accepted: null, offerDeclined: false });
	await writeFile(trustPath(dir, trustKey(f.kb)), legacy, { mode: 0o600 });
	f.uiControl.questions = () => [KEYS.esc]; await f.start();
	const offer = f.asked[0]?.join("\n") ?? "";
	assert.match(offer.replace(/\s+/g, " "), new RegExp(FORMATO_ANTERIOR.slice(0, 40))); assert.doesNotMatch(offer, /\bv1\b|version/i);
	assert.equal(await readTrust(dir, trustKey(f.kb)), undefined, "sigue sin valer y no se migró");
});

test("config_setup: publicar el PR draft sin continuidad lo ofrece; Más adelante posterga y no adopta", async (t) => {
	const { f, gh, kb } = await continuityFixture(t); originHead(f.checkout.root);
	f.uiControl.questions = (screen) => OFFER.test(screen) ? ["2"] : [KEYS.esc];
	await f.command("pr");
	assert.deepEqual(titles(f), ["el lifecycle"], "al publicar sólo el lifecycle, nunca Foundations");
	assert.match(f.asked[0]!.join("\n").replace(/\s+/g, " "), /Continuidad sin configurar/);
	const state = await f.state();
	assert.equal(state.phase, "done"); assert.equal(state.version === 2 && state.lifecycle.status, "disabled", "no adopta el draft");
	const local = await readLifecycleTrust(lifecycleTrustDir(f.home), trustKey(kb, "acme/app"));
	assert.ok(local.kind === "valid"); assert.equal(local.record.deferred?.revision, `lifecycle:${local.record.accepted?.blockHash}`);
	assert.deepEqual(gh.mutations, [], "publicar no hace ready ni merge");
});

test("config_setup: guardar al publicar no adopta el draft y avisa el próximo paso", async (t) => {
	const { f, gh, kb } = await continuityFixture(t); originHead(f.checkout.root);
	f.uiControl.questions = (screen) => OFFER.test(screen) ? ["1"] : [KEYS.esc];
	f.uiControl.foundations = quick(/^Todo con tu sí/);
	await f.command("pr");
	const local = await readLifecycleTrust(lifecycleTrustDir(f.home), trustKey(kb, "acme/app"));
	assert.ok(local.kind === "valid"); assert.equal(local.record.accepted?.block.continuity?.review, "ask");
	const state = await f.state();
	assert.equal(state.version === 2 && state.lifecycle.status, "disabled", "guardar no adopta el draft");
	assert.ok(f.messages.some((message) => /\/omi-work adopt/.test(message) && /PR draft #8/.test(message)), "dice cómo seguir");
	assert.deepEqual(gh.mutations, []);
});

test("config_setup: con continuidad configurada o la KB caída, publicar no ofrece nada", async (t) => {
	const configured = await continuityFixture(t, { change: (block) => { block.continuity = { ...autoContinuity, entry: "manual" }; } }); originHead(configured.f.checkout.root);
	configured.f.uiControl.questions = () => [KEYS.esc]; await configured.f.command("pr");
	assert.equal(configured.f.asked.length, 0);
	const down = await continuityFixture(t); originHead(down.f.checkout.root); down.f.uiControl.questions = () => [KEYS.esc];
	down.kb.available = "KB caída"; await down.f.command("pr");
	assert.equal(down.f.asked.length, 0, "sin lectura no se ofrece");
});

// Integración de áreas: en la TUI, lo que falta configurar se resuelve con /omi-foundations, no con un comando de terminal.
test("config_setup: sin lifecycle en la KB, publicar y /omi-work adopt mandan a /omi-foundations", async (t) => {
	const { f, gh, kb } = await continuityFixture(t); originHead(f.checkout.root);
	kb.perillas("app", "# Perillas de app\n");
	f.uiControl.questions = () => [KEYS.esc];
	await f.command("pr");
	await f.command("adopt");
	const notices = f.messages.filter((message) => /^Lifecycle sin configurar para acme\/app/.test(message));
	assert.equal(notices.length, 2, "publicar y adopt lo avisan");
	for (const notice of notices) { assert.match(notice, /\/omi-foundations/); assert.doesNotMatch(notice, /omi init --development|omi-setup/); }
	const state = await f.state();
	assert.equal(state.version === 2 && state.lifecycle.status, "disabled"); assert.deepEqual(gh.mutations, []);
});

test("config_setup: con el PR adoptado y Ship sin configurar, /omi-work status manda a /omi-foundations", async (t) => {
	const { f } = await continuityFixture(t, { change: (block) => { block.ship = { status: "unconfigured", targets: [] }; } }); originHead(f.checkout.root);
	f.uiControl.questions = () => [KEYS.esc];
	await f.command("pr"); await f.command("adopt");
	const state = await f.state(); assert.equal(state.version === 2 && state.lifecycle.status, "enabled", "adopt habilita el lifecycle");
	await f.command("status");
	const status = f.messages.at(-1) ?? "";
	assert.match(status, /Ship: sin configurar \(\/omi-foundations\)/); assert.doesNotMatch(status, /omi init --development|omi-setup/);
});
