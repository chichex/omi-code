// La llamada de un lente de `pr` (#143) y la del verificador que lo sigue (#150): una llamada aislada al modelo que recibe el material
// como datos y devuelve hallazgos (o su veredicto sobre ellos). Con tools de lectura del repo (tui/flow/lens-tools.ts) y un tope de
// llamadas por lente y por parte, compartido entre sus reintentos: pasado el tope, responde con lo que tiene. Con plazo y reintentos;
// uno que sigue sin resultado (error del proveedor, plazo vencido, respuesta cortada o formato inválido) no frena la revisión: queda
// anotado en el comentario de la ronda. Usa ctx.modelRegistry.streamSimple, como un subagente. Las llamadas aisladas de `disambiguation` y `triage` (Fase 4, ver
// intake.ts) reusan lo mismo con `callModel` y `rowModel`: su propio formato de respuesta, y el modelo de una fila de Perfiles (o el del Orquestador).
import { clampThinkingLevel, type Api, type Message, type Model, type ThinkingLevel, type ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { parseLensReply, type RawFinding } from "../../flow/findings.ts";
import { LENS_MAX_TOOL_CALLS } from "../../flow/lenses.ts";
import { parseVerifierReply, type Said } from "../../flow/verifier.ts";
import { shorten } from "../../flow/words.ts";
import type { ModelProfile, ProfileRowDef } from "../../profiles/catalog.ts";
import { pauseUnlessAborted } from "../provider-retry.ts";
import type { ToolKit, ToolOutput } from "./lens-tools.ts";

/** Plazo por intento (cubre todas las vueltas con tools), intentos y espera entre intentos (se duplica en cada uno). Los tests lo reemplazan. */
export interface LensPolicy { timeoutMs: number; attempts: number; delayMs: number }
export const LENS_POLICY: LensPolicy = { timeoutMs: 10 * 60_000, attempts: 3, delayMs: 2000 };
const MAX_TOKENS = 16000;
/** Pasado el tope de llamadas a tools, cuántas veces más se tolera que el modelo pida una antes de rendirse con ese intento. */
const AFTER_CAP = 2;
/** Ej.: 300000 → «5 min», 90000 → «90 s», 20 → «20 ms». */
const span = (ms: number) => ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`;

export interface LensModel { model: Model<Api>; reasoning?: ThinkingLevel }
export type LensResult = { ok: true; findings: RawFinding[] } | { ok: false; reason: string };
export type VerifierResult = ({ ok: true } & Said) | { ok: false; reason: string };

/** El modelo de la fila `pr · <lens>` del perfil (`pr · verificador` para el verificador); si está vacía, el del Orquestador (su celda,
 * o el modelo del chat). Uno que no está o no tiene autenticación tira: frena la revisión, salvo el del verificador, que la ronda
 * sigue sin verificar. `step`: de qué step es la revisión: `plan` (#177) usa las filas `plan · <lens>`. */
export const lensModel = (ctx: Pick<ExtensionContext, "model" | "modelRegistry" | "thinkingLevel">, profile: ModelProfile | null, lens: string, step: "pr" | "plan" = "pr"): LensModel =>
	rowModel(ctx, profile, { key: `${step}.${lens}`, label: `${step} · ${lens}` });

/** Lo mismo para cualquier fila de Perfiles (la Exploración de `disambiguation`, por ejemplo). Sin fila (`undefined`), el del Orquestador: lo que usan las
 * inferencias y el triage. */
export function rowModel(ctx: Pick<ExtensionContext, "model" | "modelRegistry" | "thinkingLevel">, profile: ModelProfile | null, row: ProfileRowDef | undefined): LensModel {
	const own = row ? profile?.models[row.key] : undefined, cell = own ?? profile?.orchestrator;
	const where = own ? `La fila ${row?.label} del perfil «${profile?.name}»` : cell ? `El Orquestador del perfil «${profile?.name}»` : "El modelo del chat";
	const model = cell ? ctx.modelRegistry.find(cell.provider, cell.id) : ctx.model;
	const name = cell ? ` (${cell.provider}/${cell.id})` : "";
	if (!model || model.api === "pi-virtual") throw new Error(`${where}${name} no está disponible en esta máquina. Elegí otro en Perfiles (OMI › p).`);
	if (!ctx.modelRegistry.hasConfiguredAuth(model)) throw new Error(`${where}${name} no tiene autenticación. Usá /login.`);
	const thinking = cell ? cell.thinking ?? profile?.orchestrator?.thinking : ctx.thinkingLevel;
	if (!thinking || thinking === "off") return { model };
	const level = clampThinkingLevel(model, thinking);
	return level === "off" ? { model } : { model, reasoning: level };
}

export type Done<T> = { ok: true; value: T } | { ok: false; reason: string };
/** Una llamada: lo que se le manda al modelo, las tools que puede usar (si puede) y cómo se lee su respuesta final. */
export interface Call<T> { model: LensModel; system: string; user: string; tools?: ToolKit | undefined; parse(raw: string): Done<T> }
/** Las llamadas a tools que gastó una llamada, entre todos sus intentos: el tope es de la llamada (un lente en una parte), no de cada intento. */
interface Spent { used: number }

/** Una tool que falla (no un corte) le devuelve el error al modelo: no tira la llamada. El plazo del intento lo espera quien la llama. */
async function runTool(kit: ToolKit, asking: ToolCall, signal: AbortSignal): Promise<ToolOutput> {
	try { return await kit.run(asking, signal); }
	catch (error) {
		signal.throwIfAborted();
		return { text: `la tool falló: ${shorten(error instanceof Error ? error.message : String(error), 200)}`, isError: true };
	}
}

/** Un intento: el modelo contesta, o pide tools y se le devuelve lo que leyeron hasta que contesta. Cada tool que corre gasta una de
 * las llamadas del tope de `spent`; con el tope gastado, cada llamada de más vuelve con un error que le dice que responda y, si
 * insiste, se rinde ese intento. Nunca se manda `toolChoice: "none"`: con tool calls en el historial algunos proveedores (Bedrock) lo
 * rechazan. Un intento que arranca con el tope ya gastado no tiene tools: no hay historial que las exija. */
async function once<T>(ctx: Pick<ExtensionContext, "modelRegistry">, call: Call<T>, spent: Spent, signal: AbortSignal, policy: LensPolicy): Promise<Done<T>> {
	const timeout = new AbortController(), joined = AbortSignal.any([signal, timeout.signal]);
	const timer = setTimeout(() => timeout.abort(), policy.timeoutMs);
	// Un proveedor que no respeta la señal no cuelga el flujo: el plazo y el corte se esperan aparte.
	const stopped = new Promise<"stopped">((resolve) => { if (joined.aborted) resolve("stopped"); else joined.addEventListener("abort", () => resolve("stopped"), { once: true }); });
	const late = { ok: false as const, reason: `plazo vencido (${span(policy.timeoutMs)})` };
	const user = call.tools && spent.used >= LENS_MAX_TOOL_CALLS
		? `${call.user}\n\nYa gastaste las ${LENS_MAX_TOOL_CALLS} llamadas a tools de esta parte en los intentos anteriores: no tenés tools, respondé con lo que ves.`
		: call.user;
	const messages: Message[] = [{ role: "user", content: user, timestamp: Date.now() }];
	let over = 0;
	try {
		const { model, reasoning } = call.model, maxTokens = Math.min(model.maxTokens || 8192, MAX_TOKENS);
		for (;;) {
			const capped = spent.used >= LENS_MAX_TOOL_CALLS;
			const kit = call.tools && (!capped || messages.length > 1) ? call.tools : undefined;
			const stream = ctx.modelRegistry.streamSimple(model, { systemPrompt: call.system, messages, ...(kit ? { tools: kit.tools } : {}) },
				{ signal: joined, maxTokens, ...(reasoning ? { reasoning } : {}) });
			const message = await Promise.race([stream.result(), stopped]);
			signal.throwIfAborted();
			if (message === "stopped") return late;
			if (message.stopReason === "error" || message.stopReason === "aborted") return { ok: false, reason: `error del proveedor: ${shorten(message.errorMessage ?? message.stopReason, 200)}` };
			// Un JSON cortado por el tope de tokens no es un formato inválido del modelo: se dice como lo que es.
			if (message.stopReason === "length") return { ok: false, reason: `respuesta cortada por el tope de ${maxTokens} tokens (length)` };
			const asked = message.content.filter((part): part is ToolCall => part.type === "toolCall");
			if (!asked.length) {
				const reply = call.parse(message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n"));
				return reply.ok ? reply : { ok: false, reason: `formato inválido: ${reply.reason}` };
			}
			if (!kit) return { ok: false, reason: capped ? `formato inválido: siguió pidiendo tools pasado el tope de ${LENS_MAX_TOOL_CALLS} llamadas` : "formato inválido: pidió una tool y no tiene ninguna" };
			if (capped && ++over > AFTER_CAP) return { ok: false, reason: `formato inválido: siguió pidiendo tools pasado el tope de ${LENS_MAX_TOOL_CALLS} llamadas` };
			messages.push(message);
			for (const asking of asked) {
				let output: ToolOutput = { text: `Pasaste el tope de ${LENS_MAX_TOOL_CALLS} llamadas a tools: respondé ahora, con lo que tenés, en el formato pedido.`, isError: true };
				if (spent.used < LENS_MAX_TOOL_CALLS) {
					spent.used++;
					// Una tool que no respeta la señal (un `git` que no contesta) no cuelga el intento más allá del plazo: se espera contra él, como al modelo.
					const running = runTool(kit, asking, joined);
					running.catch(() => {});
					const done = await Promise.race([running, stopped]);
					signal.throwIfAborted();
					if (done === "stopped") return late;
					output = done;
				}
				messages.push({ role: "toolResult", toolCallId: asking.id, toolName: asking.name, content: [{ type: "text", text: output.text || "(vacío)" }], isError: output.isError, timestamp: Date.now() });
			}
			if (spent.used >= LENS_MAX_TOOL_CALLS && !capped) messages.push({ role: "user", content: `Llegaste al tope de ${LENS_MAX_TOOL_CALLS} llamadas a tools: respondé ahora, con lo que tenés, en el formato pedido.`, timestamp: Date.now() });
		}
	} catch (error) {
		signal.throwIfAborted();
		return timeout.signal.aborted ? late : { ok: false, reason: `error del proveedor: ${shorten(error instanceof Error ? error.message : String(error), 200)}` };
	} finally { clearTimeout(timer); }
}

/** Llama hasta `policy.attempts` veces, con un solo tope de tools para todas. Devuelve lo que leyó de la respuesta o por qué no hubo
 * resultado. Un corte del flujo tira. */
async function attempts<T>(ctx: Pick<ExtensionContext, "modelRegistry">, call: Call<T>, signal: AbortSignal, policy: LensPolicy): Promise<Done<T>> {
	const spent: Spent = { used: 0 };
	let reason = "sin resultado";
	for (let attempt = 1; attempt <= policy.attempts; attempt++) {
		signal.throwIfAborted();
		const result = await once(ctx, call, spent, signal, policy);
		if (result.ok) return result;
		reason = result.reason;
		if (attempt < policy.attempts) { await pauseUnlessAborted(policy.delayMs * 2 ** (attempt - 1), signal); signal.throwIfAborted(); }
	}
	return { ok: false, reason: `${reason}, tras ${policy.attempts} ${policy.attempts === 1 ? "intento" : "intentos"}` };
}

/** Una llamada aislada con su propio formato de respuesta (la exploración, las inferencias y el triage de `disambiguation` y `triage`), con los mismos plazos,
 * reintentos y tope de tools que un lente. Devuelve lo que `parse` leyó o por qué no hubo resultado. Un corte del flujo tira. */
export const callModel = <T>(ctx: Pick<ExtensionContext, "modelRegistry">, call: Call<T>, signal: AbortSignal, policy: LensPolicy): Promise<Done<T>> => attempts(ctx, call, signal, policy);

/** Llama al lente hasta `policy.attempts` veces. Devuelve sus hallazgos o por qué no hubo resultado. Un corte del flujo tira. `plan`: revisa un plan (#177), y sus hallazgos se ubican
 * con el paso o la sección (`at`) en vez de un archivo y una línea. */
export async function callLens(ctx: Pick<ExtensionContext, "modelRegistry">, call: { lens: string; model: LensModel; system: string; user: string; tools?: ToolKit | undefined; plan?: boolean }, signal: AbortSignal, policy: LensPolicy): Promise<LensResult> {
	const done = await attempts<RawFinding[]>(ctx, { model: call.model, system: call.system, user: call.user, tools: call.tools, parse: (raw) => {
		const reply = parseLensReply(raw, call.lens, call.plan === true);
		return reply.ok ? { ok: true, value: reply.findings } : reply;
	} }, signal, policy);
	return done.ok ? { ok: true, findings: done.value } : done;
}

/** Llama al verificador, con los mismos plazos, reintentos y tope de tools que un lente. `known`: los ids de los hallazgos que recibió
 * (ninguno, si sólo clasifica comentarios). Con hallazgos recibidos no vale una respuesta sin `findings` ni `discarded`, ni una con un id que no
 * recibió o repetido en otro ítem (ver `parseVerifierReply`): se reintenta. Devuelve lo que dijo (incluida la clase de cada comentario) o por qué no
 * hubo resultado. */
export async function callVerifier(ctx: Pick<ExtensionContext, "modelRegistry">, call: { model: LensModel; system: string; user: string; tools?: ToolKit | undefined; known: ReadonlySet<string> }, signal: AbortSignal, policy: LensPolicy): Promise<VerifierResult> {
	const done = await attempts<Said>(ctx, { model: call.model, system: call.system, user: call.user, tools: call.tools, parse: (raw) => {
		const reply = parseVerifierReply(raw, call.known);
		if (!reply.ok) return reply;
		const { ok: _ok, ...said } = reply;
		return { ok: true, value: said };
	} }, signal, policy);
	return done.ok ? { ok: true, ...done.value } : done;
}
