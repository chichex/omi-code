// Un flujo de OMI Flow dentro de una sesión de Pi (#133): corre inline, en la sesión actual. Mientras dura, la sesión trabaja
// en el worktree del flujo (las tools de archivos y bash van ahí) y vuelve al repo principal al terminar o con /omi-flow stop.
// Un solo flujo por sesión. La verdad vive en el estado (flow/state.ts); la rama de la sesión sólo guarda a cuál está atada.
import { hostname } from "node:os";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { Io } from "../../cli/io.ts";
import { processRunner, type Runner } from "../../core/exec.ts";
import { CI_POLICY, type CiPolicy } from "../../flow/ci-wait.ts";
import { defaultFlowConfig, parseFlowConfig, type FlowConfig } from "../../flow/config.ts";
import type { GateDeps } from "../../flow/gates.ts";
import type { GitHub } from "../../flow/github.ts";
import { isDraft, issueTag, keyOf, processAlive, promoteFlowState, readFlowState, updateFlowState, type FlowState } from "../../flow/state.ts";
import { stepOf } from "../../flow/steps.ts";
import { terminalSafe } from "../../flow/terminal.ts";
import type { LocalProfiles } from "../../profiles/store.ts";
import type { BusyView, FlowBusy } from "./busy.ts";
import { HeldLoadout } from "./loadout.ts";
import { LENS_POLICY, type LensPolicy } from "./lens-call.ts";
import { ImplementerModel } from "./model.ts";
import { FLOW_EVENT, type FlowEvent } from "./event.ts";
import { IMPLEMENTER_TOOLS } from "./prompts.ts";
import type { FlowWorkspaceLink } from "./workspace.ts";

export const FLOW_ANCHOR = "omi-flow";
export const FLOW_LOADOUT = "omi-flow-loadout";
/** A qué flujo está atada la sesión: su issue o, mientras no tiene (`disambiguation` de un pedido en texto o del chat), el id de su estado provisorio. */
const AnchorSchema = Type.Object({ issue: Type.Optional(Type.Integer({ minimum: 1 })), draft: Type.Optional(Type.String()), commonDir: Type.String(), released: Type.Optional(Type.Literal(true)) });
const anchorOf = (state: FlowState) => isDraft(state) ? { draft: state.id, commonDir: state.commonDir } : { issue: state.issue.number, commonDir: state.commonDir };

/** runner, now, gates, ci y lens (plazo y reintentos de un lente de `pr`): puertos que sólo los tests reemplazan. */
export interface FlowDeps { runner?: Runner; now?: () => string; gates?: Pick<GateDeps, "run" | "turn">; ci?: CiPolicy; lens?: LensPolicy; profiles: Pick<LocalProfiles, "readCatalog"> }

export class FlowSession {
	state: FlowState | undefined;
	/** El agente de `implementation` tiene el turno en esta sesión: tools y modelo del Implementador. */
	implementing = false;
	/** Las tools siguen restringidas a las del Implementador. Al pausar con el turno en curso se mantiene hasta que el turno
	 * termine: un Esc o un stop no le devuelven bash a un tool call que el agente ya tenía en camino. */
	fenced = false;
	/** Una tool del flujo cerró el turno a propósito (step cerrado o pausado): no se empuja ni se pausa al asentarse. */
	yielded = false;
	/** El Implementador ya cortó una vez sin cerrar el step: la próxima, el flujo se pausa. */
	nudged = false;
	/** Las tools que el Implementador puede llamar en este turno: las suyas y, al corregir una ronda de `pr`, omi_ask. */
	allowed: readonly string[] = IMPLEMENTER_TOOLS;
	/** Qué hace OMI por su cuenta (setup, gates, push), si hace algo: lo que escribe la persona se anota como indicación. */
	private work: string | undefined;
	/** Un solo aviso temporal; si llega otro, reemplaza al anterior y conserva la actividad de fondo. */
	private retry: { work: string | undefined; key: string | undefined } | undefined;
	controller = new AbortController();
	readonly pi: ExtensionAPI; readonly io: Io; readonly link: FlowWorkspaceLink;
	readonly runner: Runner; readonly now: () => string; readonly gates: Pick<GateDeps, "run" | "turn">; readonly ci: CiPolicy; readonly lens: LensPolicy;
	/** Los perfiles de modelos: de ahí salen el modelo del Implementador y el de cada lente. */
	readonly profiles: Pick<LocalProfiles, "readCatalog">;
	readonly loadout: HeldLoadout; readonly model: ImplementerModel;
	/** El trabajo de OMI que avanza el flujo, si hay uno en curso: uno a la vez. */
	driving: Promise<void> | undefined;
	/** El panel que toma la pantalla mientras el flujo corre (#145). Lo pone la extensión. */
	panel: FlowBusy | undefined;
	/** Cuántas cosas piden el panel bajado: una pregunta de OMI que espera a la persona, o la pausa con Esc. */
	private prompts = 0;
	/** Se cumple cuando cierra la última: van de a una, así una no se abre encima de otra. */
	private line: Promise<void> = Promise.resolve();
	/** La clave de lo que OMI corre, para el reloj: suele ser `work`, salvo que su texto cambie solo (la espera del CI). */
	private workKey: string | undefined;
	/** Los intentos del Implementador, para el panel. Se leen del flow.json fijado al pasarle el turno, no en cada dibujo. */
	private maxAttempts = 3;
	/** Qué corre y desde cuándo (Date.now), para el reloj del panel. Una pregunta en el medio no lo reinicia. */
	private activity = ""; private since = 0;
	private alive = true;
	private writes: Promise<unknown> = Promise.resolve();
	/** Sube al soltar o retomar el flujo: un guardado que termina después no vuelve a cargar el flujo en la sesión. */
	private epoch = 0;
	private context: ExtensionContext | undefined;
	constructor(pi: ExtensionAPI, io: Io, link: FlowWorkspaceLink, flags: ConstructorParameters<typeof HeldLoadout>[1], deps: FlowDeps) {
		this.pi = pi; this.io = io; this.link = link;
		this.runner = deps.runner ?? processRunner; this.now = deps.now ?? (() => new Date().toISOString()); this.gates = deps.gates ?? {}; this.ci = deps.ci ?? CI_POLICY; this.lens = deps.lens ?? LENS_POLICY; this.profiles = deps.profiles;
		this.loadout = new HeldLoadout(pi, flags, FLOW_LOADOUT); this.model = new ImplementerModel(pi, deps.profiles, link);
	}

	config(state = this.current()): FlowConfig { return state.configFile === null ? defaultFlowConfig() : parseFlowConfig(state.configFile); }
	current(): FlowState {
		if (!this.state) throw new Error("Esta sesión no tiene un flujo. Empezá uno con /omi-flow #N o /omi-flow <pedido>.");
		return this.state;
	}
	sessionId(ctx: ExtensionContext): string { return ctx.sessionManager.getSessionId(); }
	owner(ctx: ExtensionContext): NonNullable<FlowState["owner"]> { return { pid: process.pid, hostname: hostname(), session: this.sessionId(ctx) }; }
	/** Otro proceso vivo de este host, o de otro, lo está corriendo. */
	foreignOwner(state: FlowState, ctx: ExtensionContext): string | undefined {
		const o = state.owner;
		if (!o || state.status !== "running" || (o.pid === process.pid && o.session === this.sessionId(ctx))) return undefined;
		if (o.hostname === hostname() && !processAlive(o.pid)) return undefined;
		return o.hostname === hostname() ? `otra sesión de OMI (pid ${o.pid})` : `OMI en ${o.hostname}`;
	}

	/** Lee, cambia y guarda con la revisión vigente, de a uno: OMI y lo que escribe la persona no se pisan. Un flujo que cambió
	 * en otra sesión no se pisa. */
	save(change: (state: FlowState) => void): Promise<FlowState> {
		const result = this.writes.then(async () => {
			const known = this.current(), epoch = this.epoch;
			const saved = await updateFlowState(known.commonDir, keyOf(known), known.revision, (current) => {
				if (!current) throw new Error("El estado del flujo desapareció");
				const next = structuredClone(current);
				change(next);
				return { ...next, revision: current.revision + 1, updatedAt: this.now() };
			});
			if (epoch === this.epoch) { this.state = saved; this.show(); }
			return saved;
		});
		this.writes = result.catch(() => {});
		return result;
	}

	/** El flujo provisorio pasa a su issue: `change` le pone el issue, su worktree y su rama, y el estado se guarda como `<N>.json` (revisión 0) y se borra el
	 * provisorio. La sesión sigue con el estado nuevo; atarla a su worktree (`bind`) es de quien lo prepara. */
	promote(change: (state: FlowState) => void): Promise<FlowState> {
		const result = this.writes.then(async () => {
			const draft = this.current(), epoch = this.epoch, next = structuredClone(draft);
			change(next);
			next.revision = 0; next.updatedAt = this.now();
			const saved = await promoteFlowState(draft.commonDir, draft, next);
			// El ancla de la sesión pasa al issue ya: el provisorio no existe más, y si OMI se cierra antes de atarse al worktree, restaurar tiene que encontrar el flujo.
			if (epoch === this.epoch) { this.state = saved; if (this.alive) this.pi.appendEntry(FLOW_ANCHOR, anchorOf(saved)); this.show(); }
			return saved;
		});
		this.writes = result.catch(() => {});
		return result;
	}

	/** Ata la sesión al flujo: desde acá las tools y bash trabajan en su worktree. */
	bind(ctx: ExtensionContext, state: FlowState, record = true): void {
		this.state = state; this.context = ctx;
		// Sin issue, o con el issue y todavía sin worktree (`prepared`), la sesión sigue en el repo principal.
		this.link.set(this.sessionId(ctx), state.status === "done" || isDraft(state) || !state.prepared ? undefined : state.worktree);
		if (record && this.alive) this.pi.appendEntry(FLOW_ANCHOR, anchorOf(state));
		this.show(ctx);
	}
	/** Suelta el flujo: la sesión vuelve al repo principal, con sus tools y su modelo. */
	async unbind(ctx: ExtensionContext): Promise<void> {
		const state = this.state;
		this.controller.abort();
		await this.leaveImplementer(ctx);
		this.link.set(this.sessionId(ctx), undefined);
		if (state && this.alive) this.pi.appendEntry(FLOW_ANCHOR, { ...anchorOf(state), released: true });
		this.state = undefined; this.epoch++;
		this.show(ctx);
	}

	/** Al abrir o retomar la sesión: un flujo que quedó corriendo en un OMI que se cerró pasa a pausado. */
	async restore(ctx: ExtensionContext, source: "start" | "reload" | "tree"): Promise<void> {
		this.controller.abort(); this.epoch++;
		this.state = undefined; this.implementing = false; this.fenced = false; this.yielded = false; this.nudged = false; this.allowed = IMPLEMENTER_TOOLS; this.work = undefined; this.workKey = undefined; this.retry = undefined; this.context = ctx;
		this.link.set(this.sessionId(ctx), undefined);
		this.loadout.recall(ctx.sessionManager.getBranch(), source);
		this.loadout.release();
		const entry = ctx.sessionManager.getBranch().findLast((e) => e.type === "custom" && e.customType === FLOW_ANCHOR);
		const anchor: unknown = entry?.type === "custom" ? entry.data : undefined;
		if (!Value.Check(AnchorSchema, anchor) || anchor.released) { this.show(ctx); return; }
		try {
			const key = anchor.draft ?? anchor.issue;
			const state = key === undefined ? undefined : await readFlowState(anchor.commonDir, key);
			if (!state || state.status === "done") { this.show(ctx); return; }
			const foreign = this.foreignOwner(state, ctx);
			if (foreign) { ctx.ui.notify(`El flujo ${issueTag(state.issue.number)} corre en ${foreign}: esta sesión no se ata a él.`, "warning"); this.show(ctx); return; }
			this.bind(ctx, state, false);
			if (state.status === "running") await this.pause(ctx, source === "tree" ? "La conversación cambió de rama con el flujo corriendo" : "OMI se cerró con el flujo corriendo");
		} catch (error) {
			ctx.ui.notify(`No se pudo retomar el flujo ${issueTag(anchor.issue ?? 0)}: ${error instanceof Error ? error.message : "error"}`, "warning");
		}
	}

	/** El flujo queda quieto con el motivo. La sesión sigue en el worktree: el chat queda libre ahí hasta /omi-flow stop. */
	async pause(ctx: ExtensionContext, reason: string): Promise<void> {
		this.controller.abort();
		await this.leaveImplementer(ctx);
		if (!this.state) return;
		await this.save((s) => { if (s.status !== "done") { s.status = "paused"; s.reason = reason.slice(0, 4000); delete s.owner; } });
		// Pudo terminar justo antes: entonces no quedó pausado.
		if (this.alive && this.current().status === "paused") ctx.ui.notify(`Flujo ${issueTag(this.current().issue.number)} pausado: ${terminalSafe(reason)}\nSeguí con /omi-flow · /omi-flow stop vuelve al repo principal.`, "warning");
	}

	/** El turno pasa al Implementador: sus tools (o las que se le pasen), su modelo y nada más. */
	async enterImplementer(ctx: ExtensionContext, tools: readonly string[] = IMPLEMENTER_TOOLS): Promise<string> {
		// Antes de tocar modelo y tools: si el flow.json fijado no sirve, falla sin dejar nada a medias.
		this.maxAttempts = stepOf(this.config(), "implementation").settings.max_attempts ?? 3;
		const line = await this.model.enter(ctx);
		const held = this.loadout.hold();
		const available = new Set([...held, ...this.pi.getAllTools().map((tool) => tool.name)]);
		this.pi.setActiveTools(tools.filter((name) => available.has(name)));
		this.allowed = tools; this.implementing = true; this.fenced = true; this.yielded = false; this.nudged = false;
		this.show(ctx);
		return line;
	}
	async leaveImplementer(ctx: ExtensionContext): Promise<void> {
		// Una pregunta de omi_ask cortada sin su tool_execution_end no deja el panel bajado para siempre.
		this.answered();
		if (!this.implementing) return;
		this.implementing = false;
		// Con el turno todavía en curso, las tools y el modelo se devuelven cuando termina (unfence en agent_settled).
		if (!ctx.isIdle()) { this.show(ctx); return; }
		await this.unfence(ctx);
	}
	/** Devuelve las tools y el modelo de la persona. */
	async unfence(ctx: ExtensionContext): Promise<void> {
		if (!this.fenced || this.implementing) return;
		this.fenced = false;
		this.loadout.release();
		await this.model.leave(ctx).catch((error: unknown) => { ctx.ui.notify(`No se pudo devolver el modelo del chat: ${error instanceof Error ? error.message : "error"}`, "warning"); });
		this.show(ctx);
	}

	/** Corre `run` con el panel bajado: una pregunta de OMI a la persona, o la pausa con Esc. Van de a una y arrancan cuando
	 * Pi ya sacó de su pila el panel y la anterior. Si no, la nueva queda anidada (el workspace y Herdr no ven su título) y le
	 * saca el foco a la de abajo: el Enter de la indicación de c elegiría «Sí» en una confirmación (#146).
	 * restart: el flujo esperó la respuesta, así que el reloj de lo que sigue arranca de cero. */
	async withoutPanel<T>(ctx: ExtensionContext, run: () => Promise<T>, restart = false): Promise<T> {
		this.prompts++; this.show(ctx);
		const previous = this.line;
		let release!: () => void;
		this.line = new Promise<void>((resolve) => { release = resolve; });
		try { await previous; await this.panel?.closed(); return await run(); }
		finally { release(); this.prompts--; if (restart) this.activity = ""; this.show(ctx); }
	}

	private asks = new Map<string, () => void>();
	/** El omi_ask del Implementador lo corre Pi, no withoutPanel: igual baja el panel y espera su turno detrás de otra pregunta,
	 * hasta que termina la tool (`answered`). Si no, su pregunta queda anidada en el panel y el workspace y Herdr no se enteran de
	 * que el flujo espera a la persona. Resuelve cuando la pregunta ya se puede abrir. */
	asking(ctx: ExtensionContext, id: string): Promise<void> {
		return new Promise<void>((ready) => {
			let done!: () => void;
			const over = new Promise<void>((resolve) => { done = resolve; });
			this.asks.get(id)?.();
			this.asks.set(id, done);
			void this.withoutPanel(ctx, async () => { ready(); await over; }, true);
		});
	}
	/** Terminó la tool `id` (sin id, todas): el panel vuelve si no queda otra pregunta. */
	answered(id?: string): void {
		for (const [key, done] of [...this.asks]) if (id === undefined || key === id) { this.asks.delete(key); done(); }
	}

	/** Sin contexto de pantalla (antes de crear el flujo), reintenta con el mismo reloj, sin aviso. */
	github(ctx: ExtensionContext | undefined, signal: AbortSignal): GitHub {
		return {
			runner: this.runner, signal, sleep: this.ci.sleep,
			...(ctx ? { onRetry: (reason: string, ms: number) => {
				const previous = { ...(this.retry ?? { work: this.work, key: this.workKey }) };
				this.working(ctx, `${reason}, reintento en ${ms / 1000} s`, undefined, previous.key ?? this.state?.step);
				this.retry = previous;
				return () => { if (this.retry === previous) this.working(ctx, previous.work, undefined, previous.key); };
			} } : {}),
		};
	}

	get hostBusy(): boolean { return this.work !== undefined; }
	get doing(): string | undefined { return this.work; }
	/** OMI empieza, sigue o termina trabajo propio. `what` va al pie; `line`, a una línea del chat que se actualiza en su lugar
	 * mientras no aparezca otra cosa: sin ella, un setup de minutos se veía como un flujo trabado. undefined: terminó. */
	working(ctx: ExtensionContext, what: string | undefined, line?: string, key = what): void {
		this.retry = undefined; this.work = what; this.workKey = what === undefined ? undefined : key;
		if (what && line && this.alive && this.state) ctx.ui.notify(`Flujo ${issueTag(this.state.issue.number)} · ${terminalSafe(line)}`, "info");
		this.show(ctx);
	}

	/** La línea de estado: qué flujo, en qué step y si espera algo. El pie y la bienvenida del workspace la reciben por FLOW_EVENT. */
	show(ctx = this.context): void {
		if (!this.alive || !ctx) return;
		const s = this.state;
		const label = s && (s.status === "paused" ? "pausado" : s.status === "done" ? "terminado" : this.implementing ? "Implementador" : this.work ?? "OMI");
		ctx.ui.setStatus("omi-flow", s ? `Flow ${issueTag(s.issue.number)} · ${s.step} · ${label}` : undefined);
		const activity = s?.status === "running" ? (this.implementing ? "Implementador" : this.workKey ?? s.step) : "";
		if (activity !== this.activity) { this.activity = activity; this.since = Date.now(); }
		this.panel?.sync(ctx, this.busy(), s?.status === "running");
		const busy = this.panel?.showing ? { busy: true as const } : {};
		// Sin issue todavía no hay worktree que mostrarle al workspace.
		const event: FlowEvent = { flow: s && s.status !== "done" && !isDraft(s) ? { issue: s.issue.number, worktree: s.worktree, branch: s.branch, ...(this.work && s.status === "running" ? { work: this.work } : {}), ...busy } : undefined };
		this.pi.events?.emit(FLOW_EVENT, event);
	}

	/** Lo que muestra el panel; undefined si no corre nada o si OMI espera una respuesta de la persona. */
	private busy(): BusyView | undefined {
		const s = this.state;
		if (!s || s.status !== "running" || this.prompts > 0) return undefined;
		const view: BusyView = { issue: s.issue.number, step: s.step, implementing: this.implementing, since: this.since, ...(this.work ? { work: this.work } : {}) };
		if (!this.implementing) return view;
		return { ...view, attempt: `intento ${Math.min(s.attempts + 1, this.maxAttempts)} de ${this.maxAttempts}` };
	}

	/** Al cerrar la sesión: un flujo que corría acá queda pausado y el panel se baja; nada más de la pantalla. */
	async shutdown(): Promise<void> {
		this.alive = false; this.controller.abort(); this.panel?.close();
		const state = this.state;
		if (!state || state.status !== "running" || state.owner?.pid !== process.pid) return;
		await this.save((s) => { if (s.status === "running") { s.status = "paused"; s.reason = "La sesión de OMI se cerró con el flujo corriendo"; delete s.owner; } }).catch(() => {});
	}
	isAlive(): boolean { return this.alive; }
}
