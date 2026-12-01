// /omi-foundations: abre la configuración del proceso de punta a punta, la recorre y, con un solo Guardar, escribe
// la KB (Foundations y lifecycle), acepta las dos revisiones y guarda lo local (permitidos y perfiles).
// Abrir sólo lee: no acepta, no escribe ni ejecuta workflows, merges o deploys. Esc sale sin escribir nada.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { foundationsDir, readTrust, type TrustKey } from "../harness/foundations-trust.ts";
import { lifecycleHash, type LifecycleConfig } from "../harness/lifecycle-config.ts";
import type { LifecycleDetection } from "../harness/lifecycle-detect.ts";
import { lifecycleFromPerillas } from "../harness/lifecycle-kb.ts";
import { lifecycleRecommendations } from "../harness/lifecycle-recommendations.ts";
import { lifecycleKeyValid, lifecycleTrustDir, readLifecycleTrust } from "../harness/lifecycle-trust.ts";
import { parseProfileSelection, type ProfileModelId } from "../harness/model-profiles.ts";
import { processConfig, withLifecycleDefaults } from "../harness/process-config.ts";
import { FlowCancelled } from "./development-process-ask.ts";
import { configChanged, type ProcessDraft, type ProcessFacts } from "./development-process-draft.ts";
import { runProcessFlow } from "./development-process-flow.ts";
import { processGitHub } from "./development-process-github.ts";
import { saveProcess, type FoundationsExpectation } from "./development-process-save.ts";
import type { FoundationsReading } from "./development-foundations.ts";
import type { DevelopmentProfiles } from "./development-profile-selection.ts";
import type { DevelopmentSession } from "./development-session.ts";
import { askQuestions, canAsk } from "./questions/ask.ts";

const IO_TIMEOUT_MS = 30_000;
const NO_BASE = "Falta la rama base de origin (origin/HEAD): Review, Land, Ship y sus etapas no se pueden editar. Corré git remote set-head origin --auto y volvé a /omi-foundations.";
export interface ProcessDeps { profiles: DevelopmentProfiles; detected: (cwd: string) => Promise<LifecycleDetection | undefined> }
/** `requireKb`: sin KB no abre sólo lo local, falla; por ejemplo, «Editar reglas» de un comando. */
export interface ProcessOptions { signal?: AbortSignal | undefined; requireKb?: boolean }
type Editable = Exclude<FoundationsReading, { kind: "none" | "unavailable" }>;
/** `key` null: sin KB, sólo se edita lo local. */
interface Opened { key: TrustKey | null; before: ProcessDraft; facts: ProcessFacts; pending: string[]; notice: string | undefined; expected: { foundations: FoundationsExpectation; lifecycle: string | null | "skip" }; lifecycleRevision: number | undefined }

const sameKey = (left: TrustKey, right: TrustKey) => left.kbUrl === right.kbUrl && left.product === right.product && left.repo === right.repo;
const issueRepo = (url: string) => /^https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/\d+$/.exec(url)?.[1]?.toLowerCase();
function editable(reading: FoundationsReading): asserts reading is Editable {
	if (reading.kind === "none" || reading.kind === "unavailable") throw new Error(`No se puede configurar en la KB: ${reading.reason}. No se guardó ni aceptó nada.`);
}
/** La rama de origin/HEAD, o "" si el remoto no la tiene. */
async function originHead(session: DevelopmentSession, cwd: string, signal: AbortSignal): Promise<string> {
	const head = await session.runner.run("git", ["-c", "core.fsmonitor=false", "symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], { cwd, signal });
	return head.code === 0 ? head.stdout.trim().replace(/^origin\//, "") : "";
}
/** Los modelos que un perfil puede usar: los del catálogo de esta máquina que el formato local admite. */
function catalogModels(ctx: ExtensionContext): ProfileModelId[] {
	const seen = new Map<string, ProfileModelId>();
	for (const { provider, id, api } of ctx.modelRegistry.getAvailable()) {
		if (api === "pi-virtual") continue;
		try { parseProfileSelection({ name: "x", models: { classify: { provider, id } } }); seen.set(`${provider}/${id}`, { provider, id }); } catch { /* No se ofrece. */ }
	}
	return [...seen.values()];
}

const localDraft = async (ctx: ExtensionContext, session: DevelopmentSession, deps: ProcessDeps, config: ProcessDraft["config"]): Promise<ProcessDraft> => {
	const file = ctx.sessionManager.getSessionFile();
	return { config, allowed: (await session.foundations.allowed(ctx))?.prefixes ?? [], profiles: await deps.profiles.readCatalog(), next: file ? deps.profiles.pendingName(file) ?? null : null };
};
/** Sin KB (offline, sin login o sin producto) se editan sólo los modelos de esta máquina: lo demás vive en la KB. */
async function openLocal(ctx: ExtensionContext, session: DevelopmentSession, deps: ProcessDeps, reason: string, repo: string | undefined, requireKb: boolean): Promise<Opened> {
	if (requireKb) throw new Error(`No se puede configurar en la KB: ${reason}. No se guardó ni aceptó nada.`);
	const notice = `Sin KB (${reason}): sólo se editan los modelos de esta máquina. El resto se configura con la KB disponible.`;
	const before = await localDraft(ctx, session, deps, processConfig(repo ?? "local/local"));
	const facts: ProcessFacts = { repo: repo ?? "esta máquina", kbBlocked: notice, lifecycleBlocked: notice, detection: undefined, models: () => catalogModels(ctx), session: !!ctx.sessionManager.getSessionFile(), github: { methods: async () => null, checks: async () => null } };
	return { key: null, before, facts, pending: [], notice, expected: { foundations: null, lifecycle: "skip" }, lifecycleRevision: undefined };
}
/** Sólo lectura: la KB, la aceptación local, lo detectado y lo local. Decide qué se puede editar y qué falta aceptar. */
async function openProcess(ctx: ExtensionContext, session: DevelopmentSession, deps: ProcessDeps, signal: AbortSignal, requireKb: boolean): Promise<Opened> {
	if (session.offline) return openLocal(ctx, session, deps, "sin red: --offline o PI_OFFLINE", undefined, requireKb);
	if (!session.kb) return openLocal(ctx, session, deps, "KB no disponible", undefined, requireKb);
	const reading = await session.foundations.read(ctx, signal);
	if (reading.kind === "none" || reading.kind === "unavailable") return openLocal(ctx, session, deps, reading.reason, reading.kind === "unavailable" ? reading.key.repo : undefined, requireKb);
	const state = session.state;
	if (state && issueRepo(state.source.url) !== reading.key.repo) throw new Error("El repo de origin no coincide con el issue; no se cambió nada.");
	const key = reading.key, home = session.io.homeDir, pending: string[] = [];
	const accepted = (await readTrust(foundationsDir(home), key))?.accepted?.block;
	let foundations = reading.kind === "valid" ? reading.block : undefined, expectedFoundations: FoundationsExpectation = reading.kind === "valid" ? reading.hash : null;
	if (reading.kind === "missing") { foundations = accepted; pending.push(accepted ? "Foundations · lo aceptado en esta máquina se guarda en la KB" : "Foundations · se crea en la KB con estos valores"); }
	if (reading.kind === "invalid") { expectedFoundations = { repair: reading.perillas }; pending.push(reading.legacy ? "Foundations · el bloque del formato anterior se reemplaza, sin heredar permisos" : `Foundations · el bloque inválido de la KB (${reading.reason}) se reemplaza, sin heredar permisos`); }
	const lifecycleLocal = lifecycleKeyValid(key) ? await readLifecycleTrust(lifecycleTrustDir(home), key) : { kind: "invalid" as const, reason: "el repo no es un producto válido de la KB" };
	const lifecycleReading = lifecycleKeyValid(key) ? lifecycleFromPerillas(key, reading.perillas) : { kind: "unavailable" as const, key, reason: "el repo no es un producto válido de la KB" };
	const base = await originHead(session, ctx.cwd, signal);
	let blocked: string | undefined, expectedLifecycle: string | null | "skip" = "skip", lifecycle: LifecycleConfig | null = null;
	if (lifecycleLocal.kind === "invalid") blocked = `El registro local del lifecycle no se puede leer (${lifecycleLocal.reason}): Review, Land y Ship no se editan.`;
	else if (lifecycleReading.kind === "unavailable" || lifecycleReading.kind === "invalid") blocked = `El lifecycle de la KB no se puede editar acá (${lifecycleReading.reason}): corregilo en la KB.`;
	else if (lifecycleReading.kind === "valid") {
		lifecycle = lifecycleReading.block; expectedLifecycle = lifecycleReading.hash;
		if (lifecycleLocal.kind !== "valid" || lifecycleLocal.record.accepted?.blockHash !== lifecycleReading.hash) pending.push("Lifecycle · la revisión de la KB queda aceptada en esta máquina");
	} else if (base) { expectedLifecycle = null; pending.push("Lifecycle · se crea en la KB con estos valores"); }
	else blocked = NO_BASE;
	let config = processConfig(key.repo, foundations, lifecycle);
	if (!lifecycle && expectedLifecycle === null) config = withLifecycleDefaults(config, base);
	const before = await localDraft(ctx, session, deps, config);
	const runner = session.githubRunner ?? session.runner;
	const facts: ProcessFacts = { repo: key.repo, kbBlocked: undefined, lifecycleBlocked: blocked, detection: await deps.detected(ctx.cwd), models: () => catalogModels(ctx), session: !!ctx.sessionManager.getSessionFile(),
		github: processGitHub({ repo: key.repo, cwd: ctx.cwd, base: config.lifecycle?.land.base ?? null, runner, signal: () => AbortSignal.any([session.lifecycle.signal, AbortSignal.timeout(IO_TIMEOUT_MS)]) }) };
	return { key, before, facts, pending, notice: blocked, expected: { foundations: expectedFoundations, lifecycle: expectedLifecycle }, lifecycleRevision: lifecycleLocal.kind === "valid" ? lifecycleLocal.record.revision : undefined };
}

/** Lo local: los permitidos que se quitaron, el catálogo de perfiles (si nadie lo cambió mientras tanto) y el próximo trabajo. */
async function saveLocal(ctx: ExtensionContext, session: DevelopmentSession, deps: ProcessDeps, before: ProcessDraft, after: ProcessDraft): Promise<void> {
	for (const prefix of before.allowed.filter((value) => !after.allowed.includes(value))) await session.foundations.disallow(ctx, prefix);
	if (JSON.stringify(before.profiles) !== JSON.stringify(after.profiles)) {
		if (JSON.stringify(await deps.profiles.readCatalog()) !== JSON.stringify(before.profiles)) throw new Error("Otro menú cambió los perfiles mientras editabas: no se guardaron los perfiles. Volvé a abrir /omi-foundations.");
		await deps.profiles.saveCatalog(after.profiles);
	}
	const file = ctx.sessionManager.getSessionFile();
	if (file && before.next !== after.next) deps.profiles.selectNext(file, after.next ?? undefined);
}

/** true si Guardar escribió algo. Sin cambios, cancelado o «No guardar»: false y nada escrito. */
export async function configureProcess(ctx: ExtensionContext, session: DevelopmentSession, deps: ProcessDeps, options: ProcessOptions = {}): Promise<boolean> {
	const requested = options.signal;
	session.checkContext(ctx);
	if (!canAsk(ctx)) throw new Error("Configurar requiere la TUI interactiva de OMI.");
	const signal = AbortSignal.any([session.lifecycle.signal, ...(requested ? [requested] : [])]);
	const ioSignal = () => AbortSignal.any([signal, AbortSignal.timeout(IO_TIMEOUT_MS)]);
	const state = session.state, file = ctx.sessionManager.getSessionFile();
	const assertCurrent = async () => {
		signal.throwIfAborted(); session.checkContext(ctx);
		if (ctx.sessionManager.getSessionFile() !== file) throw new Error("Cambió la sesión durante la configuración; no se guardó nada.");
		if (state) await session.assertUnchanged(state, ctx);
	};
	await assertCurrent();
	const opened = await session.loader(ctx, "Leyendo la configuración de la KB", (cancel) => openProcess(ctx, session, deps, AbortSignal.any([ioSignal(), cancel]), options.requireKb === true));
	if (!opened) { ctx.ui.notify("Lectura cancelada: no se abrió nada ni se cambió nada.", "info"); return false; }
	if (opened.notice) ctx.ui.notify(opened.notice, "warning");
	session.emit("Configurando Foundations", true);
	let result: Awaited<ReturnType<typeof runProcessFlow>>;
	try { result = await runProcessFlow({ before: opened.before, facts: opened.facts, ask: (batch) => askQuestions(ctx, batch, { signal }), pending: opened.pending, notice: opened.notice }); }
	catch (error) { if (error instanceof FlowCancelled) { ctx.ui.notify("Configuración cancelada: no se guardó nada.", "info"); return false; } throw error; }
	finally { session.emit(); }
	if (result.kind === "unchanged") { ctx.ui.notify("Sin cambios: no se escribió nada.", "info"); return false; }
	if (result.kind === "discarded") { ctx.ui.notify("No se guardó nada.", "info"); return false; }
	const { before, key } = opened, after = result.draft;
	await assertCurrent();
	const kbNeeded = opened.pending.length > 0 || configChanged(before, after), kb = session.kb;
	if (kbNeeded) {
		if (!key || !kb) throw new Error("Sin KB no se puede guardar la configuración del proceso; no se guardó nada.");
		const fresh = await session.foundations.read(ctx, ioSignal()); editable(fresh);
		if (!sameKey(key, fresh.key)) throw new Error("Cambió la identidad de origin, la KB, el producto o el repo; no se guardó nada.");
		// Guardar sin tomar una recomendación o sin configurar Ship es haberlo visto: esa revisión no se vuelve a ofrecer sola.
		const block = after.config.lifecycle, seen = block && (block.ship.status === "unconfigured" || lifecycleRecommendations(block, opened.facts.detection).length > 0);
		const deferred = block && seen ? { revision: `lifecycle:${lifecycleHash(block)}`, at: session.now() } : undefined;
		session.foundations.supersede(ctx);
		await saveProcess({ kb, key, cwd: ctx.cwd, config: after.config, expected: opened.expected, foundationsDir: foundationsDir(session.io.homeDir), lifecycleDir: lifecycleTrustDir(session.io.homeDir),
			lifecycleRevision: opened.lifecycleRevision, lifecycleDeferred: deferred, now: session.now, signal: ioSignal(), beforeAccept: assertCurrent,
			onFoundationsAccepted: (pin) => { session.foundations.replace(ctx, pin); session.emit(); } });
	}
	await saveLocal(ctx, session, deps, before, after);
	ctx.ui.notify(`Guardado: ${result.changes.length + opened.pending.length === 1 ? "1 cambio" : `${result.changes.length + opened.pending.length} cambios`}${kbNeeded ? " en la KB, aceptados en esta máquina" : " en esta máquina"}. No se ejecutó ningún comando, workflow, merge ni deploy; reintentá cualquier comando pendiente.`, "info");
	return true;
}
