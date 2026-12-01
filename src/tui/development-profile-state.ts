// Publica perfiles locales para la pestaña OMI y atiende su pedido de edición. La vista recibe snapshots ya leídos:
// nunca toca el disco ni abre un diálogo desde el render.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { parseProfileSelection, type ProfileModelId } from "../harness/model-profiles.ts";
import { editLocalProfiles } from "./development-profile-editor.ts";
import { profileWork, type DevelopmentProfiles } from "./development-profile-selection.ts";
import type { DevelopmentSession } from "./development-session.ts";
import { PROFILE_EDIT_EVENT, PROFILE_EVENT, storeProfileView } from "./development-profile-view.ts";
import { canAsk, askQuestions } from "./questions/ask.ts";

const sessionFileOf = (event: unknown): string | undefined => event && typeof event === "object" && "sessionFile" in event && typeof event.sessionFile === "string" ? event.sessionFile : undefined;

/** Sólo modelos físicos que el formato local de perfiles admite. */
function catalogModels(ctx: ExtensionContext): ProfileModelId[] {
	const models = new Map<string, ProfileModelId>();
	for (const { provider, id, api } of ctx.modelRegistry.getAvailable()) {
		if (api === "pi-virtual") continue;
		try { parseProfileSelection({ name: "x", models: { classify: { provider, id } } }); models.set(`${provider}/${id}`, { provider, id }); }
		catch { /* No se ofrece un identificador que no cabe en el catálogo local. */ }
	}
	return [...models.values()];
}

export class DevelopmentProfileState {
	private generation = 0;
	private context: ExtensionContext | undefined;
	private unsubscribe: (() => void) | undefined;
	private readonly pi: ExtensionAPI;
	private readonly session: DevelopmentSession;
	private readonly profiles: DevelopmentProfiles;
	private readonly background: (work: Promise<void>) => void;
	constructor(pi: ExtensionAPI, session: DevelopmentSession, profiles: DevelopmentProfiles, background: (work: Promise<void>) => void) {
		this.pi = pi; this.session = session; this.profiles = profiles; this.background = background;
	}
	/** Registra el pedido del editor una vez por runtime y publica el snapshot de la sesión actual. */
	observe(ctx: ExtensionContext): void {
		this.context = ctx;
		this.unsubscribe ??= this.pi.events.on?.(PROFILE_EDIT_EVENT, (event: unknown) => {
			const context = this.context, file = context?.sessionManager.getSessionFile();
			if (context && file && sessionFileOf(event) === file) this.background(this.edit(context));
		});
		this.update(ctx);
	}
	shutdown(): void { this.unsubscribe?.(); this.unsubscribe = undefined; this.context = undefined; this.generation++; }
	/** En segundo plano: un problema local no debe interrumpir la restauración o el cambio de árbol. */
	update(ctx: ExtensionContext): void { this.background(this.publish(ctx)); }
	private async publish(ctx: ExtensionContext): Promise<void> {
		const file = ctx.sessionManager.getSessionFile();
		if (!file) return;
		const generation = ++this.generation, state = this.session.state;
		const current = () => generation === this.generation && !this.session.lifecycle.signal.aborted && ctx.sessionManager.getSessionFile() === file && this.session.state?.id === state?.id;
		try {
			const catalog = await this.profiles.readCatalog();
			const work = state ? { id: state.id, selection: await this.profiles.readSelection(await profileWork(state.checkout.commonDir, state.source)) } : undefined;
			if (!current()) return;
			storeProfileView(file, { catalog, next: this.profiles.pendingName(file), work });
			void Promise.resolve(this.pi.events.emit(PROFILE_EVENT, { sessionFile: file })).catch(() => {});
		} catch (error) {
			if (current()) ctx.ui.notify(`No se pudieron leer los perfiles locales: ${error instanceof Error ? error.message : "falló la lectura"}.`, "warning");
		}
	}
	private async edit(ctx: ExtensionContext): Promise<void> {
		if (!canAsk(ctx)) return;
		if (!ctx.isIdle() || ctx.hasPendingMessages()) { ctx.ui.notify("Esperá a que termine el turno antes de editar los perfiles.", "warning"); return; }
		const file = ctx.sessionManager.getSessionFile();
		if (!file) return;
		try {
			const result = await editLocalProfiles({ profiles: this.profiles, sessionFile: file, models: () => catalogModels(ctx), ask: (batch) => askQuestions(ctx, batch, { signal: this.session.lifecycle.signal }) });
			if (result === "saved") { this.update(ctx); ctx.ui.notify("Perfiles locales guardados. Los trabajos ya iniciados conservan su perfil fijado.", "info"); }
			else if (result === "cancelled") ctx.ui.notify("Perfiles locales cancelados: no se guardó nada.", "info");
		} catch (error) { ctx.ui.notify(error instanceof Error ? error.message : "No se pudieron guardar los perfiles locales.", "warning"); }
	}
}
