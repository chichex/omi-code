import type { ExtensionAPI, ExtensionContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { clampThinkingLevel } from "@earendil-works/pi-ai";
import { PROFILE_ROW_LABELS, PROFILE_STAGE_LABELS, PROFILE_THINKING_LEVELS as LEVELS, profileModelKey, workStage, resolveProfileTarget, type ProfileModelId, type ProfileSelection, type ProfileStage, type ProfileThinking } from "../harness/model-profiles.ts";
import { localReviewModelBlock } from "../harness/lifecycle-local-review.ts";
import { currentLifecyclePin } from "../harness/lifecycle-budget.ts";
import type { DevelopmentSession } from "./development-session.ts";
import { profileWork, type DevelopmentProfiles } from "./development-profile-selection.ts";

const ROUTER = { provider: "omi-development", id: "work-profile" };
const BASE_ENTRY = "omi-development-profile-base";
const PINNED_ENTRY = "omi-development-profile-pinned";
/** Distingue una captura ausente de un trabajo legado de una captura fijada que se perdió. */
export function profileSelectionWasPinned(ctx: ExtensionContext, work: string): boolean {
	return ctx.sessionManager.getEntries().some(e => e.type === "custom" && e.customType === PINNED_ENTRY && !!e.data && typeof e.data === "object" && "work" in e.data && e.data.work === work);
}
type BaseSelection = { model: ProfileModelId | null; thinking: ProfileThinking };
type Physical = NonNullable<ExtensionContext["model"]>;
/** De dónde sale el modelo de una llamada: la celda de la etapa, el orquestador del perfil o el modelo base del chat. */
export interface ProfileRoute { model: ExtensionContext["model"]; thinking: ProfileThinking | undefined; source: "stage" | "orchestrator" | "base" }
const isRouter = (model?: ProfileModelId) => model?.provider === ROUTER.provider && model.id === ROUTER.id;
/** El modelo virtual del harness: mientras es el de la sesión, el modelo del chat no se toca por fuera del enrutador. */
export const isProfileRouter = (model: ProfileModelId | undefined): boolean => isRouter(model);
// Con orquestador el enrutador va siempre: el perfil fijado manda aunque el modelo del chat haya cambiado.
const needsRouter = (profile: ProfileSelection | undefined) => !!(profile?.orchestrator || profile?.models.explore || profile?.models.plan || profile?.models.implement || profile?.models.verify);
/** El nivel que el modelo admite: el pedido, o el más cercano que soporta. */
const supported = (model: ExtensionContext["model"], thinking: ProfileThinking | undefined): ProfileThinking | undefined => model && thinking ? clampThinkingLevel(model, thinking) : undefined;
const routeFailure = "No se pudo activar el enrutador de modelos del harness. No se enviará contexto; revisá el estado y usá /omi-work resume.";

function modelId(value: unknown): ProfileModelId | null | undefined {
	if (value === null) return null;
	if (!value || typeof value !== "object" || !("provider" in value) || !("id" in value) || typeof value.provider !== "string" || typeof value.id !== "string") return undefined;
	return { provider: value.provider, id: value.id };
}
function savedBase(ctx: ExtensionContext): BaseSelection | undefined {
	const entry = ctx.sessionManager.getBranch().findLast(e => e.type === "custom" && e.customType === BASE_ENTRY);
	const data: unknown = entry?.type === "custom" ? entry.data : undefined;
	if (!data || typeof data !== "object" || !("model" in data) || !("thinking" in data)) return;
	const model = modelId(data.model), thinking = LEVELS.find(level => level === data.thinking);
	if (model !== undefined && thinking && (!model || !isRouter(model))) return { model, thinking };
}

/** Modelo físico de la sesión, para copiarlo a otra: con el enrutador activo, el base guardado; el virtual no existe fuera de esta sesión. */
export function sessionBaseModel(ctx: ExtensionContext): ProfileModelId | undefined {
	if (!isRouter(ctx.model)) return ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined;
	return savedBase(ctx)?.model ?? undefined;
}

// Los subagentes tienen su propio loop: fijar el destino físico (modelo y effort) al delegar, no leer una fase posterior desde su stream.
const delegatedModels = new Map<string, (ctx: ExtensionContext) => Pick<ProfileRoute, "model" | "thinking">>();
export function withDevelopmentDelegationModel(ctx: ExtensionToolContext): ExtensionToolContext {
	const file = ctx.sessionManager?.getSessionFile();
	const resolve = file && delegatedModels.get(file);
	if (!resolve) return ctx;
	const { model, thinking } = resolve(ctx), level = supported(model, thinking);
	if (model === ctx.model && (level === undefined || level === ctx.thinkingLevel)) return ctx;
	return Object.create(ctx, { model: { value: model }, ...(level === undefined ? {} : { thinkingLevel: { value: level } }) });
}

/** Las llamadas aisladas nunca deben mandar su material al enrutador del loop. El effort ya viene acotado al modelo. */
export function isolatedProfileTarget(ctx: ExtensionContext, profile: ProfileSelection | undefined, stage: ProfileStage | undefined): ProfileRoute {
	const target = resolveProfileTarget(ctx.modelRegistry, profile, stage);
	if (target) return { ...target, thinking: supported(target.model, target.thinking) };
	const saved = isRouter(ctx.model) ? savedBase(ctx)?.model : undefined;
	const base = isRouter(ctx.model) ? (saved ? ctx.modelRegistry.find(saved.provider, saved.id) : undefined) : ctx.model;
	return { model: base, thinking: undefined, source: "base" };
}

export function developmentProfileRouter(pi: ExtensionAPI, session: DevelopmentSession, store: DevelopmentProfiles) {
	let profile: ProfileSelection | undefined;
	let identity: string | undefined;
	let delegatedFile: string | undefined;
	let registered = false;
	let changing = false;
	let blocked: string | undefined;
	let required = false;
	const remember = (ctx: ExtensionContext, model = ctx.model) => {
		const base: BaseSelection = { model: model ? { provider: model.provider, id: model.id } : null, thinking: ctx.thinkingLevel ?? "off" };
		pi.appendEntry(BASE_ENTRY, base);
	};
	const baseModel = (ctx: ExtensionContext, base = savedBase(ctx)) => base?.model ? ctx.modelRegistry.find(base.model.provider, base.model.id) : undefined;
	const loopTarget = (ctx: ExtensionContext, stage: ProfileStage | undefined): ProfileRoute & { model: Physical } => {
		const explicit = resolveProfileTarget(ctx.modelRegistry, profile, stage);
		if (explicit) return explicit;
		// Pi instala la rama nueva antes de session_tree. Resolver su base desde el registro activo, nunca de memoria.
		const base = savedBase(ctx), model = baseModel(ctx, base);
		if (!model || model.api === "pi-virtual" || !ctx.modelRegistry.hasConfiguredAuth(model)) {
			const description = base?.model ? ` (${profileModelKey(base.model)})` : "";
			throw new Error(`${stage ? PROFILE_STAGE_LABELS[stage] : "Etapa sin asignación"}: el modelo base${description} no es un modelo físico disponible y autenticado. Salí con /omi-work stop, asigná un orquestador en Perfiles (OMI › p) y retomá el trabajo.`);
		}
		return { model, thinking: undefined, source: "base" };
	};
	const physical = (ctx: ExtensionContext) => {
		if (blocked) throw new Error(blocked);
		const state = session.current(ctx);
		if (state.id !== identity) throw new Error(routeFailure);
		return loopTarget(ctx, workStage(state));
	};
	const set = async (model: NonNullable<ExtensionContext["model"]>): Promise<void> => {
		changing = true;
		try { if (!await pi.setModel(model)) throw new Error(routeFailure); }
		finally { changing = false; }
	};
	const useRouter = async (ctx: ExtensionContext) => {
		if (!registered) {
			// Pi acota el nivel al modelo físico: una celda sin effort propio ni del orquestador usa el de la sesión.
			pi.registerVirtualModel({ ...ROUTER, name: "Perfil del harness", thinkingLevels: [...LEVELS], route: (request, current) => {
				const target = physical(current);
				return { model: target.model, thinkingLevel: target.thinking ?? request.thinkingLevel };
			} });
			registered = true;
		}
		if (isRouter(ctx.model)) return;
		const model = ctx.modelRegistry.find(ROUTER.provider, ROUTER.id);
		if (!model || model.api !== "pi-virtual") throw new Error(routeFailure);
		const base = savedBase(ctx);
		await set(model);
		if (base) pi.setThinkingLevel(base.thinking);
	};
	const resolveDelegation = (ctx: ExtensionContext) => blocked || required ? physical(ctx) : { model: ctx.model, thinking: undefined };
	const bindDelegation = (file: string | undefined) => {
		if (delegatedFile && delegatedModels.get(delegatedFile) === resolveDelegation) delegatedModels.delete(delegatedFile);
		delegatedFile = file;
		if (file) delegatedModels.set(file, resolveDelegation);
	};
	const sync = async (ctx: ExtensionContext, fromTree = false): Promise<boolean> => {
		const state = session.state;
		const refresh = !!state && (state.id !== identity || !!blocked);
		try {
			if (state && state.id !== identity) {
				blocked = routeFailure;
				profile = await store.readSelection(await profileWork(state.checkout.commonDir, state.source));
				// Un trabajo nuevo siempre fija su selección (aun vacía): si ya se vio fijada y el archivo falta, no es un trabajo legado. La marca se busca en todo el archivo de sesión, no sólo en la rama activa.
				const seen = profileSelectionWasPinned(ctx, state.id);
				if (profile === undefined && seen) throw new Error("Falta el perfil fijado de este trabajo (se borró o se perdió). No se usa el modelo base en su lugar; revisá ~/.omi/agent/development-model-profiles o salí con /omi-work stop.");
				if (profile !== undefined && !seen) pi.appendEntry(PINNED_ENTRY, { work: state.id });
				identity = state.id;
			} else if (!state) {
				if (session.lockedReason && (registered || isRouter(ctx.model) || savedBase(ctx))) throw new Error(session.lockedReason);
				profile = undefined; identity = undefined;
			}
			required = needsRouter(profile);
			blocked = undefined;
			bindDelegation(required ? ctx.sessionManager.getSessionFile() : undefined);
			if (required) {
				if (!fromTree && !registered && !savedBase(ctx) && !isRouter(ctx.model)) remember(ctx);
				await useRouter(ctx);
			} else if (registered || isRouter(ctx.model)) {
				if (isRouter(ctx.model)) {
					const base = savedBase(ctx), model = baseModel(ctx, base);
					if (model && ctx.modelRegistry.hasConfiguredAuth(model)) { await set(model); if (base) pi.setThinkingLevel(base.thinking); }
					else { ctx.ui.notify("El modelo que tenía el chat ya no está disponible. Asigná un orquestador en Perfiles (OMI › p) para volver al chat.", "warning"); return true; }
				}
				if (registered) pi.unregisterVirtualModel(ROUTER.provider, ROUTER.id);
				registered = false;
			}
			return true;
		} catch (error) {
			blocked = error instanceof Error && error.message !== routeFailure ? `${routeFailure} ${error.message}` : routeFailure;
			// También protege llamadas directas de Pi (por ejemplo, compactar) si la captura local es inválida.
			if (state || session.lockedReason) {
				bindDelegation(ctx.sessionManager.getSessionFile());
				try {
					if (!fromTree && !registered && !savedBase(ctx) && !isRouter(ctx.model)) remember(ctx);
					await useRouter(ctx);
				} catch { /* El input y el arranque igualmente quedan bloqueados. */ }
			}
			ctx.ui.notify(blocked, "error");
			return false;
		} finally {
			if (refresh) session.emit();
		}
	};
	pi.on("model_select", async (event, ctx) => {
		if (changing || !required || isRouter(event.model)) return;
		remember(ctx, event.model);
		await sync(ctx);
		session.emit();
	});
	pi.on("input", async (_event, ctx) => {
		if (!blocked && session.state?.id !== identity) await sync(ctx);
		if (!blocked && (!required || isRouter(ctx.model))) return;
		ctx.ui.notify(blocked ?? routeFailure, "error");
		return { action: "handled" as const };
	});
	pi.on("session_shutdown", () => bindDelegation(undefined));
	session.isolatedTarget = (ctx, stage) => {
		const state = session.current(ctx);
		if (blocked || state.id !== identity) throw new Error(blocked ?? routeFailure);
		return isolatedProfileTarget(ctx, profile, stage);
	};
	session.profileLine = ctx => {
		const state = session.state;
		if (!state || (state.id !== identity && !blocked)) return;
		if (blocked) return blocked;
		try {
			const review = state.phase === "review" && state.version === 2 && state.lifecycle.status === "enabled"
				? currentLifecyclePin(state.lifecycle).accepted.block.review.provider.kind : undefined;
			if (review && review !== "local") return profile ? `Perfil ${profile.name} · Review ${review === "gha" ? "GitHub Actions" : "GitHub"} no usa el perfil` : undefined;
			const stage = review === "local" ? "reviewLocal" : workStage(state);
			const prefix = profile ? `Perfil ${profile.name} · ` : "";
			const { model, thinking, source } = required && stage !== "reviewLocal" ? loopTarget(ctx, stage) : isolatedProfileTarget(ctx, profile, stage);
			// Sin asignación el modelo es el base: si perdió la autenticación, no se muestra como disponible.
			const unauthenticated = !!model && source === "base" && stage !== "reviewLocal" && !ctx.modelRegistry.hasConfiguredAuth(model);
			// El effort sólo se nombra si lo fija el perfil: sin él vale el de la sesión, que ya muestra el pie.
			const level = supported(model, thinking);
			const detail = model && !unauthenticated ? `${profileModelKey(model)}${level ? ` · ${level}` : ""}` : "no disponible";
			const label = stage && PROFILE_STAGE_LABELS[stage];
			if (stage === "reviewLocal") {
				const reason = localReviewModelBlock(model);
				if (reason) return `${prefix}${label} · ${detail}: ${reason}`;
			}
			if (stage && source === "stage") return `${prefix}${label}: ${detail}`;
			return `${prefix}${review === "local" ? `${label} · ` : ""}${source === "orchestrator" ? PROFILE_ROW_LABELS.orchestrator : "Modelo base"}: ${detail}`;
		} catch (error) { return error instanceof Error ? error.message : routeFailure; }
	};
	/** El chat cambió de modelo fuera de un trabajo: si la rama ya guardaba un base, lo sigue. Así un trabajo que se
	 * frenó porque su base ya no existe se destraba al elegir otro orquestador. */
	const rebase = (ctx: ExtensionContext, model: ProfileModelId, thinking: BaseSelection["thinking"]): void => {
		if (!session.state && savedBase(ctx)) pi.appendEntry(BASE_ENTRY, { model: { provider: model.provider, id: model.id }, thinking } satisfies BaseSelection);
	};
	return { sync, rebase };
}
