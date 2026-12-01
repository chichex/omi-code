// El borrador de /omi-foundations: lo que se escribe en la KB (ProcessConfig) y lo local de esta máquina (comandos
// permitidos y perfiles de modelos). Todo se edita en memoria; sólo Guardar escribe. Puro: sin Pi ni I/O.
import { prefixLabel } from "../harness/command-allow.ts";
import { EMPTY_RULES_WARNING, visibleText } from "../harness/foundations.ts";
import type { LifecycleDetection } from "../harness/lifecycle-detect.ts";
import type { LifecycleConfig } from "../harness/lifecycle-schema.ts";
import { PROFILE_STAGE_LABELS, profileModelKey, type ModelProfile, type ProfileCatalog, type ProfileModelId, type ProfileStage } from "../harness/model-profiles.ts";
import type { ProcessConfig } from "../harness/process-config.ts";
import { readCommands } from "../harness/process-knobs.ts";
import { processChanges } from "../harness/process-summary.ts";
import type { Ask } from "./development-process-ask.ts";

export interface ProcessDraft {
	readonly config: ProcessConfig;
	/** Prefijos de «no volver a preguntar» del repo, en esta máquina. */
	readonly allowed: readonly string[];
	/** Perfiles de modelos de esta máquina: valen para todos los repos. */
	readonly profiles: ProfileCatalog;
	/** Perfil sólo para el próximo trabajo de esta sesión; null: el predeterminado. */
	readonly next: string | null;
}
export type LandMethod = LifecycleConfig["land"]["method"];
export type RequiredCheck = LifecycleConfig["land"]["requiredChecks"][number];
/** Lo que el flujo sabe del repo y de esta máquina; lo de GitHub se lee recién al abrir Land, sin efectos. */
export interface ProcessFacts {
	readonly repo: string;
	/** Sin KB (offline, sin login o sin producto): sólo se edita lo local de esta máquina, los modelos. */
	readonly kbBlocked: string | undefined;
	/** Por qué no se edita lo que depende del lifecycle (Review, Land, Ship y sus etapas). undefined: se edita. */
	readonly lifecycleBlocked: string | undefined;
	readonly detection: LifecycleDetection | undefined;
	/** Modelos del catálogo de esta máquina que un perfil puede usar; se leen al editar un perfil. */
	models(): readonly ProfileModelId[];
	/** Hay una sesión a la que se le puede elegir el perfil del próximo trabajo. */
	readonly session: boolean;
	/** Métodos que permite la rama y checks vistos en el último PR. null: no se pudo leer. */
	readonly github: { methods(): Promise<LandMethod[] | null>; checks(): Promise<RequiredCheck[] | null> };
}
/** Un bloque del camino en detalle. `edit` abre sus preguntas sobre el borrador; Esc lanza FlowCancelled. */
export interface ProcessBlock {
	readonly label: string;
	/** Por qué no se puede editar en este repo; undefined: se puede. */
	unavailable(draft: ProcessDraft, facts: ProcessFacts): string | undefined;
	/** El resumen de la puerta: cómo está hoy, en una línea. */
	today(draft: ProcessDraft, facts: ProcessFacts): string;
	edit(draft: ProcessDraft, facts: ProcessFacts, ask: Ask, title: string): Promise<ProcessDraft>;
}

const modelText = (model: ProfileModelId | undefined) => model ? profileModelKey(model) : "modelo base";
function profileChanges(before: ModelProfile, after: ModelProfile): string[] {
	return (Object.keys(PROFILE_STAGE_LABELS) as ProfileStage[]).flatMap((stage) => {
		const was = modelText(before.models[stage]), now = modelText(after.models[stage]);
		return was === now ? [] : [`${PROFILE_STAGE_LABELS[stage]}: ${was} → ${now}`];
	});
}
/** Lo local que cambió, en el mismo formato que el resumen del proceso. */
export function localChanges(before: ProcessDraft, after: ProcessDraft): string[] {
	const removed = before.allowed.filter((prefix) => !after.allowed.includes(prefix));
	const lines = removed.map((prefix) => visibleText(`Comandos · ya no preguntan: quitar «${prefixLabel(prefix)}»`));
	const old = new Map(before.profiles.profiles.map((profile) => [profile.name, profile]));
	for (const profile of after.profiles.profiles) {
		const was = old.get(profile.name);
		if (!was) lines.push(visibleText(`Modelos · perfil ${profile.name}: nuevo${Object.keys(profile.models).length ? ` (${profileChanges({ name: profile.name, models: {} }, profile).join(" · ")})` : ""}`));
		else { const changed = profileChanges(was, profile); if (changed.length) lines.push(visibleText(`Modelos · perfil ${profile.name}: ${changed.join(" · ")}`)); }
	}
	for (const name of old.keys()) if (!after.profiles.profiles.some((profile) => profile.name === name)) lines.push(visibleText(`Modelos · perfil ${name}: eliminado`));
	const named = (name: string | null, none: string) => name ?? none;
	if (before.profiles.defaultProfile !== after.profiles.defaultProfile) lines.push(visibleText(`Modelos · por defecto: ${named(before.profiles.defaultProfile, "ningún perfil")} → ${named(after.profiles.defaultProfile, "ningún perfil")}`));
	if (before.next !== after.next) lines.push(visibleText(`Modelos · próximo trabajo: ${named(before.next, "el predeterminado")} → ${named(after.next, "el predeterminado")}`));
	return lines;
}
/** Todo lo que cambió, viejo → nuevo: el proceso y lo local. Vacío: sin cambios. */
export function draftChanges(before: ProcessDraft, after: ProcessDraft): string[] {
	const lines = processChanges(before.config, after.config).map(visibleText);
	// Una perilla que el resumen no nombra también es un cambio: nunca sale «Sin cambios» con algo distinto.
	if (!lines.length && configChanged(before, after)) lines.push("Configuración: otros cambios del proceso");
	return [...lines, ...localChanges(before, after)];
}
/** El proceso (lo que va a la KB) cambió, aunque el resumen no lo nombre. */
export const configChanged = (before: ProcessDraft, after: ProcessDraft): boolean => JSON.stringify(before.config) !== JSON.stringify(after.config);
/** Avisos del resumen: con las reglas encendidas y la lista vacía, ningún comando pide tu sí. */
export function draftWarnings(after: ProcessDraft): string[] {
	return readCommands(after.config) === "rules" && !after.config.foundations.confirmar.length ? [EMPTY_RULES_WARNING] : [];
}
