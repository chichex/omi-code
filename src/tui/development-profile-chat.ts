// El Orquestador del perfil de la sesión es el modelo del chat. Fuera de un trabajo lo aplica este módulo; dentro,
// manda el enrutador del trabajo (que también parte del Orquestador). Nunca cambia de modelo en medio de un turno
// ni hacia uno que no entra el contexto actual: lo deja pendiente y reintenta cuando se puede.
import { clampThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { visibleText } from "../harness/foundations.ts";
import { profileModelKey } from "../harness/model-profiles.ts";
import { isProfileRouter } from "./development-profile-routing.ts";
import type { DevelopmentProfiles } from "./development-profile-selection.ts";
import { resolveSessionProfile, sessionProfileName } from "./development-profile-session.ts";
import { canAsk } from "./questions/ask.ts";

/** Por qué se revisa. `saved`: la persona cerró la tabla con Ctrl+S (con o sin cambios), el único pedido explícito de cambiar el chat.
 * `session`: se abrió otra sesión dentro del mismo proceso (/new, /resume, fork). */
export type ChatReason = "start" | "session" | "tree" | "saved" | "foundations" | "stop" | "settled" | "compact";
export interface SessionChat { apply(ctx: ExtensionContext, reason: ChatReason): Promise<void> }
/** Lo que el chat mira del trabajo de la sesión: con uno activo o bloqueado, el modelo lo pone su enrutador. */
export interface ChatWork {
	readonly state: unknown; readonly lockedReason: string | undefined;
	/** Qué decir si la persona guarda la tabla con el trabajo activo. Por defecto, el texto del harness viejo. */
	readonly savedNotice?: string;
}
/** Una sesión sin trabajos: el chat siempre sigue al Orquestador. */
export const NO_WORK: ChatWork = { state: undefined, lockedReason: undefined };

export interface ChatDeps {
	/** El `--model` con que se lanzó OMI, si lo hubo. */
	launchModel?: string | undefined;
	/** El chat pasó a ese modelo: el enrutador actualiza el base que usan las etapas sin asignación. */
	onChange?: (ctx: ExtensionContext, model: { provider: string; id: string }, thinking: NonNullable<ExtensionContext["thinkingLevel"]>) => void;
}
export function sessionChat(pi: ExtensionAPI, session: ChatWork, profiles: Pick<DevelopmentProfiles, "readCatalog">, deps: ChatDeps = {}): SessionChat {
	// El flag gana en la sesión con que arrancó el proceso. Lo dejan de lado guardar la tabla, que es pedir el cambio,
	// y abrir otra sesión, que ya no es ese arranque.
	let launch = deps.launchModel;
	let pending: "settled" | "compact" | undefined;
	// Cada problema se avisa una vez: revisar el chat en cada cambio de árbol no puede llenar la pantalla.
	const told = new Set<string>();
	const once = (ctx: ExtensionContext, key: string, message: string, tone: "info" | "warning") => { if (!told.has(key)) { told.add(key); ctx.ui.notify(message, tone); } };
	const change = async (ctx: ExtensionContext, reason: ChatReason): Promise<void> => {
		pending = undefined;
		// Sin TUI (print, json, rpc) manda lo que pidió quien lanzó el proceso.
		if (!canAsk(ctx)) return;
		if (reason === "saved" || reason === "session") launch = undefined;
		if (reason === "saved") told.clear();
		// Con un trabajo activo manda el enrutador. Sin trabajo, el modelo virtual sólo queda puesto si el chat no pudo
		// volver a su modelo: ahí el orquestador es justamente la salida.
		const working = () => !!session.state || !!session.lockedReason;
		// Quien guarda la tabla en pleno trabajo tiene que saber cuándo le llega al chat.
		if (working()) { if (reason === "saved") ctx.ui.notify(session.savedNotice ?? "Hay un trabajo activo y conserva su perfil fijado: el chat toma el orquestador del perfil de la sesión al salir con /omi-work stop.", "info"); return; }
		const catalog = await profiles.readCatalog();
		// Un trabajo pudo arrancar mientras se leía el catálogo: desde ahí el modelo es del enrutador.
		if (working()) return;
		const { profile, missing } = resolveSessionProfile(catalog, sessionProfileName(ctx));
		// El nombre elegido viene de la rama de la sesión, que no pasa por la validación del catálogo.
		if (missing !== undefined) once(ctx, `missing:${missing}`, `El perfil elegido para esta sesión («${visibleText(missing)}») ya no existe: el chat sigue al predeterminado. Elegí otro en Perfiles (OMI › p).`, "warning");
		const cell = profile?.orchestrator;
		// Sin perfil o sin orquestador, el chat usa el modelo de Pi.
		if (!profile || !cell) return;
		const key = profileModelKey(cell), where = `El orquestador del perfil «${profile.name}» (${key})`;
		const found = ctx.modelRegistry.find(cell.provider, cell.id), model = found && found.api !== "pi-virtual" ? found : undefined;
		const level = model && cell.thinking !== undefined ? clampThinkingLevel(model, cell.thinking) : undefined;
		const same = !!model && !isProfileRouter(ctx.model) && ctx.model?.provider === model.provider && ctx.model.id === model.id;
		// Ya es lo vigente: no hay nada que cambiar ni que avisar, tampoco si el proceso se lanzó con ese mismo --model.
		if (same && (level === undefined || level === ctx.thinkingLevel)) return;
		if (launch !== undefined) { once(ctx, "launch", `El chat de este arranque usa --model ${visibleText(launch)}. ${where} se aplica al chat con Ctrl+S en Perfiles (OMI › p).`, "info"); return; }
		if (!model) { once(ctx, `gone:${key}`, `${where} no está disponible en esta máquina: el chat no cambia. Elegí otro en Perfiles (OMI › p).`, "warning"); return; }
		if (!ctx.modelRegistry.hasConfiguredAuth(model)) { once(ctx, `auth:${key}`, `${where} no tiene autenticación: el chat no cambia. Usá /login.`, "warning"); return; }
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
