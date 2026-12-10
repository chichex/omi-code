// La llamada de un lente de `pr` (#143): una llamada aislada al modelo, sin tools, que recibe el material como datos y devuelve
// hallazgos. Con plazo y reintentos; un lente que sigue sin resultado (error del proveedor, plazo vencido o formato inválido) no
// frena la revisión: queda anotado en el comentario de la ronda. Usa ctx.modelRegistry.streamSimple, como un subagente.
import { clampThinkingLevel, type Api, type Model, type ThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { parseLensReply, type RawFinding } from "../../flow/findings.ts";
import { shorten } from "../../flow/words.ts";
import type { ModelProfile } from "../../profiles/catalog.ts";
import { pauseUnlessAborted } from "../provider-retry.ts";

/** Plazo por intento, intentos y espera entre intentos (se duplica en cada uno). Los tests lo reemplazan. */
export interface LensPolicy { timeoutMs: number; attempts: number; delayMs: number }
export const LENS_POLICY: LensPolicy = { timeoutMs: 5 * 60_000, attempts: 3, delayMs: 2000 };
const MAX_TOKENS = 16000;
/** Ej.: 300000 → «5 min», 90000 → «90 s», 20 → «20 ms». */
const span = (ms: number) => ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`;

export interface LensModel { model: Model<Api>; reasoning?: ThinkingLevel }
export type LensResult = { ok: true; findings: RawFinding[] } | { ok: false; reason: string };

/** El modelo de la fila `pr · <lens>` del perfil; si está vacía, el del Orquestador (su celda, o el modelo del chat). Uno que no
 * está o no tiene autenticación frena la revisión, como el del Implementador. */
export function lensModel(ctx: Pick<ExtensionContext, "model" | "modelRegistry" | "thinkingLevel">, profile: ModelProfile | null, lens: string): LensModel {
	const own = profile?.models[`pr.${lens}`], cell = own ?? profile?.orchestrator;
	const where = own ? `La fila pr · ${lens} del perfil «${profile?.name}»` : cell ? `El Orquestador del perfil «${profile?.name}»` : "El modelo del chat";
	const model = cell ? ctx.modelRegistry.find(cell.provider, cell.id) : ctx.model;
	const name = cell ? ` (${cell.provider}/${cell.id})` : "";
	if (!model || model.api === "pi-virtual") throw new Error(`${where}${name} no está disponible en esta máquina. Elegí otro en Perfiles (OMI › p).`);
	if (!ctx.modelRegistry.hasConfiguredAuth(model)) throw new Error(`${where}${name} no tiene autenticación. Usá /login.`);
	const thinking = cell ? cell.thinking ?? profile?.orchestrator?.thinking : ctx.thinkingLevel;
	if (!thinking || thinking === "off") return { model };
	const level = clampThinkingLevel(model, thinking);
	return level === "off" ? { model } : { model, reasoning: level };
}

async function once(ctx: Pick<ExtensionContext, "modelRegistry">, call: { lens: string; model: LensModel; system: string; user: string }, signal: AbortSignal, policy: LensPolicy): Promise<LensResult> {
	const timeout = new AbortController(), joined = AbortSignal.any([signal, timeout.signal]);
	const timer = setTimeout(() => timeout.abort(), policy.timeoutMs);
	// Un proveedor que no respeta la señal no cuelga el flujo: el plazo y el corte se esperan aparte.
	const stopped = new Promise<"stopped">((resolve) => { if (joined.aborted) resolve("stopped"); else joined.addEventListener("abort", () => resolve("stopped"), { once: true }); });
	try {
		const { model, reasoning } = call.model;
		const stream = ctx.modelRegistry.streamSimple(model, { systemPrompt: call.system, messages: [{ role: "user", content: call.user, timestamp: Date.now() }] },
			{ signal: joined, maxTokens: Math.min(model.maxTokens || 8192, MAX_TOKENS), ...(reasoning ? { reasoning } : {}) });
		const message = await Promise.race([stream.result(), stopped]);
		signal.throwIfAborted();
		if (message === "stopped") return { ok: false, reason: `plazo vencido (${span(policy.timeoutMs)})` };
		if (message.stopReason === "error" || message.stopReason === "aborted") return { ok: false, reason: `error del proveedor: ${shorten(message.errorMessage ?? message.stopReason, 200)}` };
		const reply = parseLensReply(message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n"), call.lens);
		return reply.ok ? reply : { ok: false, reason: `formato inválido: ${reply.reason}` };
	} catch (error) {
		signal.throwIfAborted();
		return { ok: false, reason: timeout.signal.aborted ? `plazo vencido (${span(policy.timeoutMs)})` : `error del proveedor: ${shorten(error instanceof Error ? error.message : String(error), 200)}` };
	} finally { clearTimeout(timer); }
}

/** Llama al lente hasta `policy.attempts` veces. Devuelve sus hallazgos o por qué no hubo resultado. Un corte del flujo tira. */
export async function callLens(ctx: Pick<ExtensionContext, "modelRegistry">, call: { lens: string; model: LensModel; system: string; user: string }, signal: AbortSignal, policy: LensPolicy): Promise<LensResult> {
	let reason = "sin resultado";
	for (let attempt = 1; attempt <= policy.attempts; attempt++) {
		signal.throwIfAborted();
		const result = await once(ctx, call, signal, policy);
		if (result.ok) return result;
		reason = result.reason;
		if (attempt < policy.attempts) { await pauseUnlessAborted(policy.delayMs * 2 ** (attempt - 1), signal); signal.throwIfAborted(); }
	}
	return { ok: false, reason: `${reason}, tras ${policy.attempts} ${policy.attempts === 1 ? "intento" : "intentos"}` };
}
