// /omi-foundations y las ofertas de configurar lo que falta. Las ofertas (al abrir una sesión interactiva nueva, al
// entrar al harness y al publicar el PR draft, sólo el lifecycle) preguntan «Configurar ahora» / «Más adelante» por
// revisión; «Configurar ahora» abre /omi-foundations. Nunca offline, sin UI, con la KB no disponible, ni al restaurar,
// recargar, retomar o bifurcar una sesión. Esc corta sin guardar nada; guardar no ejecuta ni adopta nada.
import type { ExtensionAPI, ExtensionContext, SessionStartEvent } from "@earendil-works/pi-coding-agent";
import { stopsAtDraft, type ConfigItem, type SetupPart } from "../harness/config-doctor.ts";
import { stackUnsupportedText } from "../harness/continuity-pause-text.ts";
import { foundationsDir, readTrust, writeTrust, type TrustKey } from "../harness/foundations-trust.ts";
import { detectLifecycle } from "../harness/lifecycle-detect.ts";
import { lifecycleTrustDir, readLifecycleTrust, writeLifecycleTrust } from "../harness/lifecycle-trust.ts";
import { claimSetupOffer, type SetupOfferArea, type SetupOfferClaim } from "../harness/setup-offers.ts";
import { askQuestions, canAsk } from "./questions/ask.ts";
import type { ConfigState } from "./development-config-state.ts";
import type { ConfigSnapshot } from "./development-config-view.ts";
import { configureProcess, type ProcessDeps, type ProcessOptions } from "./development-process.ts";
import { developmentProfiles } from "./development-profile-selection.ts";
import type { DevelopmentSession } from "./development-session.ts";

export type SetupTrigger = "harness" | "session" | "publication";
/** `background`: dónde corre la oferta de una sesión nueva, que espera la lectura de la KB sin frenar el arranque. */
export interface ConfigSetupDeps {
	background?: (work: Promise<void>) => void;
	/** Se llama sólo después de un Guardar exitoso; por ejemplo, para republicar estado local a la pestaña OMI. */
	onSaved?: (ctx: ExtensionContext) => void;
}
type Parts = Record<SetupOfferArea, SetupPart>;
type Offered = { area: SetupOfferArea; revision: string };

const NOW = "Configurar ahora", LATER = "Más adelante";
const CANCELLED = "Configuración cancelada: no se guardó nada. Volvé con /omi-foundations.";
const BUSY = "Ya hay una configuración abierta. Terminala o cerrala con Esc, y volvé con /omi-foundations. No se cambió nada.";
const AREAS: Record<SetupOfferArea, string> = { foundations: "Foundations", lifecycle: "el lifecycle" };
/** Una sesión con mensajes ya no es nueva: la charla empezó. */
const talking = (ctx: ExtensionContext) => ctx.sessionManager.getEntries().some((entry) => entry.type === "message");
const missingText = (offered: readonly Offered[]) => offered.map(({ area }) => AREAS[area]).join(" y ");

export class ConfigSetup {
	private readonly offered = new Set<string>();
	/** Una configuración a la vez: el modal de una reemplazaría al de la otra y la persona vería un «cancelado» que no eligió. */
	private busy = false;
	private readonly session: DevelopmentSession;
	private readonly config: ConfigState;
	private readonly process: ProcessDeps;
	private readonly background: (work: Promise<void>) => void;
	private readonly onSaved: ((ctx: ExtensionContext) => void) | undefined;
	constructor(session: DevelopmentSession, config: ConfigState, process: ProcessDeps, deps: ConfigSetupDeps) {
		this.session = session; this.config = config; this.process = process;
		this.background = deps.background ?? ((work) => { void work.catch(() => {}); }); this.onSaved = deps.onSaved;
	}
	/** Sólo una sesión interactiva nueva (arranque o /new, sin mensajes); restore, reload, resume y fork nunca.
	 * `initialPrompt`: la CLI trae un prompt (`omi "…"`); ese arranque empieza con un turno, no con la oferta. */
	sessionStarted(reason: SessionStartEvent["reason"] | undefined, ctx: ExtensionContext, initialPrompt = false): void {
		if (reason !== "startup" && reason !== "new" || reason === "startup" && initialPrompt) return;
		if (this.session.state || this.session.lockedReason || talking(ctx)) return;
		this.background(this.offer(ctx, "session"));
	}
	/** Al publicar el PR draft, si la continuidad no lo adoptó: sólo el lifecycle. */
	async publication(ctx: ExtensionContext): Promise<void> {
		const state = this.session.state;
		if (state?.version !== 2 || state.publication.status !== "opened" || state.lifecycle.status !== "disabled") return;
		await this.offer(ctx, "publication");
	}
	/** Arranque deduplica entre procesos; entrada al harness y publicación mantienen la deduplicación en memoria. */
	async offer(ctx: ExtensionContext, trigger: SetupTrigger): Promise<void> {
		const session = this.session;
		if (session.offline || !session.kb || !canAsk(ctx)) return;
		const manager = ctx.sessionManager;
		const canOfferNow = () => !session.lifecycle.signal.aborted && !session.state && !session.lockedReason &&
			ctx.sessionManager === manager && canAsk(ctx) && ctx.isIdle() && !ctx.hasPendingMessages() && !talking(ctx);
		try {
			const reading = await session.foundations.loaded(ctx);
			if (!reading || session.lifecycle.signal.aborted) return;
			// La pestaña OMI ve lo mismo que decide la oferta.
			const snapshot = await this.config.snapshot(ctx, reading, trigger === "publication"); this.config.show(ctx, snapshot);
			const { diagnosis } = snapshot;
			const fresh = (name: SetupOfferArea, part: SetupPart) => part.kind === "run" && (trigger === "session" || !this.offered.has(`${name}:${part.revision}`));
			const parts: Parts = {
				foundations: trigger !== "publication" && fresh("foundations", diagnosis.foundations) ? diagnosis.foundations : { kind: "none" },
				lifecycle: (trigger !== "publication" || stopsAtDraft(diagnosis)) && fresh("lifecycle", diagnosis.lifecycle) ? diagnosis.lifecycle : { kind: "none" },
			};
			// Sin rama base el lifecycle no se puede crear: lo dice /omi-foundations, no cada sesión.
			if (parts.lifecycle.kind !== "none" && !(snapshot.lifecycle?.reading.kind === "valid") && !await this.base(ctx)) parts.lifecycle = { kind: "none" };
			const offered = (Object.entries(parts) as [SetupOfferArea, SetupPart][]).flatMap(([area, part]) => part.kind === "run" ? [{ area, revision: part.revision }] : []);
			if (!offered.length || this.busy) return;
			// Al abrir una sesión, no interrumpe un turno que ya empezó, una charla que empezó mientras leía ni una sesión que cambió.
			if (trigger === "session" && !canOfferNow()) return;
			// El modal toma el foco: lo que la persona tipea caería en sus opciones. Sólo se avisa.
			if (trigger === "session" && ctx.ui.getEditorText().trim()) { ctx.ui.notify(`Falta configurar ${missingText(offered)}. No abrí la configuración porque estabas escribiendo. Cuando quieras: /omi-foundations.`, "info"); return; }
			if (!snapshot.key) return;
			const key = snapshot.key;
			const claim = (area: SetupOfferArea, revision: string) => canOfferNow() && !ctx.ui.getEditorText().trim() ? claimSetupOffer(session.io.homeDir, key, area, revision) : undefined;
			await this.exclusive(() => this.run(ctx, snapshot, key, offered, trigger, trigger === "session" ? claim : undefined));
		} catch (error) {
			if (session.lifecycle.signal.aborted) return;
			try { ctx.ui.notify(`No se pudo ofrecer la configuración: ${error instanceof Error ? error.message : "falló la lectura"}. Volvé con /omi-foundations.`, "warning"); } catch { /* La sesión ya no está. */ }
		}
	}
	/** /omi-foundations, f en la vista OMI y «Editar reglas»: abre la configuración, sin competir por el foco con una oferta. */
	async command(ctx: ExtensionContext, options: ProcessOptions = {}): Promise<boolean> {
		if (this.busy) throw new Error(BUSY);
		let saved = false;
		await this.exclusive(async () => { saved = await this.open(ctx, options); });
		return saved;
	}
	private async open(ctx: ExtensionContext, options: ProcessOptions = {}): Promise<boolean> {
		let saved = false;
		try { saved = await configureProcess(ctx, this.session, this.process, options); }
		// Lo guardado se relee de la KB; si no, la pestaña muestra la lectura de la sesión.
		finally { this.config.update(ctx, saved ? { kind: "fresh" } : { kind: "session" }); }
		if (saved) this.onSaved?.(ctx);
		return saved;
	}
	/** Toma la configuración sin ceder el turno entre el chequeo de `busy` y la marca. */
	private async exclusive(work: () => Promise<void>): Promise<void> {
		this.busy = true;
		try { await work(); } finally { this.busy = false; }
	}
	/** Una sola oferta para lo que falta. Una marca de arranque ya tomada saltea esa área; si no queda ninguna, no pregunta. */
	private async run(ctx: ExtensionContext, snapshot: ConfigSnapshot, key: TrustKey, all: Offered[], trigger: SetupTrigger, claim?: (area: SetupOfferArea, revision: string) => SetupOfferClaim | undefined): Promise<void> {
		if (trigger !== "session") for (const { area, revision } of all) this.offered.add(`${area}:${revision}`);
		const claims: SetupOfferClaim[] = [];
		const offered = claim ? all.filter(({ area, revision }) => { const held = claim(area, revision); if (held) claims.push(held); return held !== undefined; }) : all;
		if (!offered.length) return;
		let shown = false;
		try {
			const items = snapshot.diagnosis.items.filter((item: ConfigItem) => offered.some(({ area }) => area === item.area) && item.status !== "ok");
			const answer = await askQuestions(ctx, { title: `Configurar OMI en ${key.repo}`, questions: [{
				id: "configurar", header: "Configurar", question: `Falta configurar ${missingText(offered)}. ¿Lo configurás ahora?`, ...(items.length ? { detail: items.map((item) => item.message).join("\n") } : {}),
				options: [{ label: NOW, description: "Abre /omi-foundations; sólo Guardar escribe" }, { label: LATER, description: "No se vuelve a ofrecer solo hasta que cambie; /omi-foundations lo retoma" }],
				multiSelect: false, recommended: true, freeText: false,
			}] }, { signal: this.session.lifecycle.signal, onShow: () => { shown = true; } });
			if (answer.status === "cancelled") { ctx.ui.notify(CANCELLED, "info"); return; }
			const choice = answer.answers[0]?.options[0];
			if (choice === LATER) { await this.defer(ctx, key, offered); return; }
			if (choice !== NOW) throw new Error("Respuesta inválida de la oferta; no se guardó nada.");
			let saved = false;
			try { saved = await this.open(ctx); }
			catch (error) { ctx.ui.notify(error instanceof Error ? error.message : "No se pudo configurar", "warning"); return; }
			if (saved && trigger === "publication") await this.adoptHint(ctx, key);
		} finally {
			// Una oferta reclamada que nadie llegó a ver vuelve a estar libre para la próxima sesión nueva.
			if (!shown) for (const held of claims) held.release();
		}
	}
	/** «Más adelante»: posterga cada revisión ofrecida, sin aceptar ni escribir la KB. */
	private async defer(ctx: ExtensionContext, key: TrustKey, offered: readonly Offered[]): Promise<void> {
		const home = this.session.io.homeDir, at = this.session.now();
		for (const { area, revision } of offered) {
			if (area === "foundations") {
				const dir = foundationsDir(home), record = await readTrust(dir, key);
				await writeTrust(dir, { ...(record ?? { version: 2, ...key, accepted: null, deferred: null }), deferred: { revision, at } }, { expected: record ?? null });
			} else {
				const dir = lifecycleTrustDir(home), local = await readLifecycleTrust(dir, key);
				if (local.kind === "invalid") continue;
				const record = local.kind === "valid" ? local.record : undefined;
				await writeLifecycleTrust(dir, key, record?.revision, { version: 1, ...key, revision: record ? record.revision + 1 : 0, accepted: record?.accepted ?? null, deferred: { revision, at } });
			}
		}
		this.config.update(ctx, { kind: "session" });
		ctx.ui.notify(`Postergado para esta revisión: no se vuelve a ofrecer solo hasta que cambie. Volvé con /omi-foundations.`, "info");
	}
	/** La rama de origin/HEAD, o "" si el remoto no la tiene. */
	private async base(ctx: ExtensionContext): Promise<string> {
		const head = await this.session.runner.run("git", ["-c", "core.fsmonitor=false", "symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], { cwd: ctx.cwd, signal: this.session.lifecycle.signal });
		return head.code === 0 ? head.stdout.trim().replace(/^origin\//, "") : "";
	}
	/** Guardar no adopta el draft ya publicado: se dice cómo seguir, sin inventar efectos. */
	private async adoptHint(ctx: ExtensionContext, key: TrustKey): Promise<void> {
		const state = this.session.state;
		if (state?.version !== 2 || state.publication.status !== "opened" || state.lifecycle.status !== "disabled") return;
		// El lifecycle no adopta stacks: el próximo paso es el mismo que da /omi-work adopt.
		if (state.publication.stack) { ctx.ui.notify(`Guardar no adoptó el stack. ${stackUnsupportedText(state.publication.stack.length)}`, "info"); return; }
		const local = await readLifecycleTrust(lifecycleTrustDir(this.session.io.homeDir), key);
		const entry = local.kind === "valid" ? local.record.accepted?.block.continuity?.entry : undefined, pr = `PR draft #${state.publication.number}`;
		ctx.ui.notify(entry === "auto" || entry === "ask"
			? `Guardar no adoptó el ${pr}: la entrada ${entry} de la continuidad vale desde la próxima publicación. Para seguir con este PR: /omi-work adopt.`
			: `El trabajo sigue en el ${pr}. Para seguir con Review, Land y Ship: /omi-work adopt.`, "info");
	}
}

const hosts = new WeakMap<DevelopmentSession, ConfigSetup>();
/** Registra /omi-foundations; `after` reacomoda las tools si Guardar cambió Foundations. */
export function registerConfigSetup(pi: ExtensionAPI, session: DevelopmentSession, config: ConfigState, process: ProcessDeps, deps: ConfigSetupDeps, after: () => void): ConfigSetup {
	const setup = new ConfigSetup(session, config, process, deps);
	hosts.set(session, setup);
	// La vista OMI (otra extensión) lo despacha con f; la paleta, con «Foundations».
	pi.registerCommand("omi-foundations", {
		description: "Configurar el proceso de desarrollo del repo: autonomía, comandos, Review, intentos, Land, Ship y modelos",
		handler: async (_input, ctx) => {
			try {
				if (!ctx.isIdle() || ctx.hasPendingMessages()) throw new Error("Esperá a que termine el turno antes de configurar.");
				await setup.command(ctx); after();
			} catch (error) { ctx.ui.notify(error instanceof Error ? error.message : "No se pudo configurar", "warning"); }
		},
	});
	return setup;
}
/** La continuidad lo llama al publicar el PR draft. Sin setup registrado para la sesión, no hace nada. */
export async function offerSetupAfterPublication(session: DevelopmentSession, ctx: ExtensionContext): Promise<void> {
	await hosts.get(session)?.publication(ctx);
}
/** «Editar reglas» del diálogo de un comando: abre /omi-foundations de esta sesión. true si Guardar escribió algo.
 * Una sesión sin extensión registrada (un host sin la TUI completa) la abre igual, con los perfiles de esta máquina. */
export async function configureFromSession(session: DevelopmentSession, ctx: ExtensionContext, options: ProcessOptions = {}): Promise<boolean> {
	const setup = hosts.get(session);
	if (setup) return setup.command(ctx, options);
	return configureProcess(ctx, session, { profiles: developmentProfiles(session.io.homeDir), detected: (root) => detectLifecycle(root, session.lifecycle.signal).catch(() => undefined) }, options);
}
