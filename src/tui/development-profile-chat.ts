// El Orquestador del perfil de la sesión es el modelo del chat. Fuera de un trabajo lo aplica este módulo; dentro,
// manda el enrutador del harness (que también parte del Orquestador). Nunca cambia de modelo en medio de un turno
// ni hacia uno que no entra el contexto actual: lo deja pendiente y reintenta cuando se puede.
import { clampThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { profileModelKey } from "../harness/model-profiles.ts";
import { isProfileRouter } from "./development-profile-routing.ts";
import type { DevelopmentProfiles } from "./development-profile-selection.ts";
import { resolveSessionProfile, sessionProfileName } from "./development-profile-session.ts";
import type { DevelopmentSession } from "./development-session.ts";
import { canAsk } from "./questions/ask.ts";

/** Por qué se revisa: `saved` es la persona guardando la tabla, el único pedido explícito de cambiar el chat. */
export type ChatReason = "start" | "tree" | "saved" | "foundations" | "stop" | "settled" | "compact";
export interface SessionChat { apply(ctx: ExtensionContext, reason: ChatReason): Promise<void> }

export interface ChatDeps {
	/** El `--model` con que se lanzó OMI, si lo hubo. */
	launchModel?: string | undefined;
	/** El chat pasó a ese modelo: el enrutador actualiza el base que usan las etapas sin asignación. */
	onChange?: (ctx: ExtensionContext, model: { provider: string; id: string }, thinking: NonNullable<ExtensionContext["thinkingLevel"]>) => void;
}
export function sessionChat(pi: ExtensionAPI, session: Pick<DevelopmentSession, "state" | "lockedReason">, profiles: Pick<DevelopmentProfiles, "readCatalog">, deps: ChatDeps = {}): SessionChat {
	// El flag gana en este arranque: sólo guardar la tabla, que es pedirlo, lo deja de lado.
	let launch = deps.launchModel;
	let pending: "settled" | "compact" | undefined;
	// Cada problema se avisa una vez: revisar el chat en cada cambio de árbol no puede llenar la pantalla.
	const told = new Set<string>();
	const once = (ctx: ExtensionContext, key: string, message: string, tone: "info" | "warning") => { if (!told.has(key)) { told.add(key); ctx.ui.notify(message, tone); } };
	const change = async (ctx: ExtensionContext, reason: ChatReason): Promise<void> => {
		pending = undefined;
		// Sin TUI (print, json, rpc) manda lo que pidió quien lanzó el proceso.
		if (!canAsk(ctx)) return;
		if (reason === "saved") { launch = undefined; told.clear(); }
		// Con un trabajo activo manda el enrutador. Sin trabajo, el modelo virtual sólo queda puesto si el chat no pudo
		// volver a su modelo: ahí el orquestador es justamente la salida.
		if (session.state || session.lockedReason) return;
		const { profile, missing } = resolveSessionProfile(await profiles.readCatalog(), sessionProfileName(ctx));
		if (missing !== undefined) once(ctx, `missing:${missing}`, `El perfil elegido para esta sesión («${missing}») ya no existe: el chat sigue al predeterminado. Elegí otro en Perfiles (OMI › p).`, "warning");
		const cell = profile?.orchestrator;
		// Sin perfil o sin orquestador, el chat usa el modelo de Pi.
		if (!profile || !cell) return;
		const key = profileModelKey(cell), where = `El orquestador del perfil «${profile.name}» (${key})`;
		if (launch !== undefined) { once(ctx, "launch", `Este arranque usa --model ${launch}. ${where} se aplica cuando guardes Perfiles.`, "info"); return; }
		const model = ctx.modelRegistry.find(cell.provider, cell.id);
		if (!model || model.api === "pi-virtual") { once(ctx, `gone:${key}`, `${where} no está disponible en esta máquina: el chat no cambia. Elegí otro en Perfiles (OMI › p).`, "warning"); return; }
		if (!ctx.modelRegistry.hasConfiguredAuth(model)) { once(ctx, `auth:${key}`, `${where} no tiene autenticación: el chat no cambia. Usá /login.`, "warning"); return; }
		const level = cell.thinking === undefined ? undefined : clampThinkingLevel(model, cell.thinking);
		const same = !isProfileRouter(ctx.model) && ctx.model?.provider === model.provider && ctx.model.id === model.id;
		if (same && (level === undefined || level === ctx.thinkingLevel)) return;
		if (!ctx.isIdle() || ctx.hasPendingMessages()) { pending = "settled"; return; }
		if (!same) {
			const tokens = ctx.getContextUsage()?.tokens;
			if (tokens != null && tokens > model.contextWindow) {
				pending = "compact";
				once(ctx, `window:${key}`, `El contexto de esta sesión supera el límite de ${key}: el chat cambia al orquestador después de /compact.`, "warning");
				return;
			}
			if (!await pi.setModel(model)) { once(ctx, `auth:${key}`, `${where} no tiene autenticación: el chat no cambia. Usá /login.`, "warning"); return; }
		}
		if (level !== undefined) pi.setThinkingLevel(level);
		deps.onChange?.(ctx, model, level ?? ctx.thinkingLevel ?? "off");
		if (!same) ctx.ui.notify(`Perfil ${profile.name}: el chat usa ${key}${level === undefined ? "" : ` · ${level}`}.`, "info");
	};
	/** Un problema al leer el catálogo no interrumpe el arranque ni el cambio de árbol: la subvista Perfiles ya lo muestra. */
	const apply = async (ctx: ExtensionContext, reason: ChatReason): Promise<void> => {
		try { await change(ctx, reason); }
		catch (error) { once(ctx, "error", `No se pudo aplicar el orquestador del perfil al chat: ${error instanceof Error ? error.message : "error desconocido"}.`, "warning"); }
	};
	pi.on("agent_settled", async (_event, ctx) => { if (pending === "settled") await apply(ctx, "settled"); });
	pi.on("session_compact", async (_event, ctx) => { if (pending === "compact") await apply(ctx, "compact"); });
	pi.on("session_shutdown", () => { pending = undefined; });
	return { apply };
}
