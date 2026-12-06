// El recorrido de /omi-foundations: primero el camino (en detalle, todo automático, de punta a punta o todo con tu sí), después los
// 7 bloques con su puerta Mantener · Cambiar, y al final el resumen con sólo lo que cambió. Los caminos rápidos van
// directo al resumen: f → 2 → 1 deja todo en automático. Esc sale sin escribir (FlowCancelled). Sin I/O: el caller
// muestra las tandas con `ask` y, si vuelve «save», escribe todo con un solo Guardar.
import { applyPreset, readPreset, type ProcessPreset } from "../harness/process-config.ts";
import { askGate, askOne, flowTitle, type Ask, type Choice } from "./development-process-ask.ts";
import { attemptsBlock } from "./development-process-attempts.ts";
import { autonomyBlock } from "./development-process-autonomy.ts";
import { commandsBlock } from "./development-process-commands.ts";
import { draftChanges, draftWarnings, type ProcessBlock, type ProcessDraft, type ProcessFacts } from "./development-process-draft.ts";
import { landBlock } from "./development-process-land.ts";
import { modelsBlock } from "./development-process-models.ts";
import { reviewBlock } from "./development-process-review.ts";
import { shipBlock } from "./development-process-ship.ts";

export const PROCESS_BLOCKS: readonly ProcessBlock[] = Object.freeze([autonomyBlock, commandsBlock, reviewBlock, attemptsBlock, landBlock, shipBlock, modelsBlock]);
type Path = "detail" | ProcessPreset;
type Next = "save" | "detail" | "back" | "discard";
/** `pending`: lo que Guardar escribe aunque no cambie ninguna perilla, por ejemplo aceptar el lifecycle de la KB.
 * `notice`: un aviso para el comienzo y el resumen, por ejemplo que falta origin/HEAD. */
export interface FlowInput { before: ProcessDraft; facts: ProcessFacts; ask: Ask; pending: readonly string[]; notice?: string | undefined }
export type FlowResult = { kind: "save"; draft: ProcessDraft; changes: string[] } | { kind: "unchanged" } | { kind: "discarded" };

const PRESETS: Record<ProcessPreset, string> = { auto: "Todo automático", "end-to-end": "De punta a punta", ask: "Todo con tu sí" };
const KEPT = "Sin cambios: quién revisa, intentos, método, checks, destino de Ship y modelos.";

async function askPath(input: FlowInput): Promise<Path> {
	const reading = readPreset(input.before.config);
	const choices: Choice<Path>[] = [
		{ label: "Configurar en detalle", description: "Recorrés los 7 bloques: autonomía, comandos, Review, intentos, Land, Ship y modelos", value: "detail" },
		{ label: PRESETS.auto, description: "Avanza sin preguntarte, decide las dudas y sigue al rendirse, anotando todo en el PR. Vas directo al resumen", value: "auto" },
		{ label: PRESETS["end-to-end"], description: "Como Todo automático, pero te pregunta las dudas hasta aprobar la receta y un blocker de security frena al rendirse. Vas directo al resumen", value: "end-to-end" },
		{ label: PRESETS.ask, description: "Te pide el sí antes de cada etapa y ante cada duda, y frena al rendirse. Vas directo al resumen", value: "ask" },
	];
	// Mixta: va primero «en detalle», sin marca de actual.
	const current = choices.find((choice) => choice.value === (reading === "mixed" ? "detail" : reading));
	const detail = [...input.pending.length ? ["Al guardar:", ...input.pending] : [], ...input.notice ? [input.notice] : []].join("\n");
	return askOne(input.ask, flowTitle(input.facts.repo), { id: "camino", header: "Camino", question: "¿Cómo querés configurar OMI en este repo?", ...(detail ? { detail } : {}),
		choices, current, ...(reading === "mixed" ? { tag: "" } : {}) });
}
const position = (index: number) => `${index + 1}/${PROCESS_BLOCKS.length} ${PROCESS_BLOCKS[index]!.label}`;
/** Los 7 bloques en orden, cada uno con su puerta. Los que no se pueden editar en este repo se saltean. */
async function walk(input: FlowInput, start: ProcessDraft): Promise<ProcessDraft> {
	let draft = start;
	const open = PROCESS_BLOCKS.map((block, index) => ({ block, index })).filter(({ block }) => !block.unavailable(draft, input.facts));
	for (const [i, { block, index }] of open.entries()) {
		const title = flowTitle(input.facts.repo, position(index)), next = open[i + 1]?.block.label;
		if (await askGate(input.ask, title, block.label, block.today(draft, input.facts), next ?? "")) draft = await block.edit(draft, input.facts, input.ask, title);
	}
	return draft;
}
async function askSummary(input: FlowInput, draft: ProcessDraft, changes: readonly string[], quick: ProcessPreset | null): Promise<Next> {
	// El aviso de la lista vacía, sólo si se guardan los comandos: porque cambiaron o porque se crea Foundations.
	const warnings = changes.some((line) => line.startsWith("Comandos ·")) || input.pending.some((line) => line.startsWith("Foundations ·")) ? draftWarnings(draft) : [];
	const lines = [...changes, ...input.pending, ...(warnings.length ? ["", ...warnings] : []), ...(quick ? ["", KEPT] : []), ...(input.notice ? ["", input.notice] : [])];
	const choices: Choice<Next>[] = [
		{ label: "Guardar", description: "Escribe la configuración en la KB y lo local, y la acepta en esta máquina", value: "save" },
		quick ? { label: "Configurar en detalle", description: "Recorrés los bloques con estos valores como punto de partida", value: "detail" }
			: { label: "Volver a un bloque", description: "Elegís cuál, lo cambiás y volvés a este resumen", value: "back" },
		{ label: "No guardar", description: "Sale sin escribir nada", value: "discard" },
	];
	const question = changes.length ? quick ? `${PRESETS[quick]} cambia esto:` : "Esto cambia:" : "Sin cambios en las perillas. Guardar hace esto:";
	return askOne(input.ask, flowTitle(input.facts.repo, "Resumen"), { id: "resumen", header: "Resumen", question, detail: lines.join("\n"), choices, current: choices[0], tag: "" });
}
async function askBlock(input: FlowInput, draft: ProcessDraft): Promise<number | null> {
	const choices = PROCESS_BLOCKS.flatMap((block, index): Choice<number | null>[] => block.unavailable(draft, input.facts) ? [] : [{ label: position(index), description: block.today(draft, input.facts), value: index }]);
	return askOne<number | null>(input.ask, flowTitle(input.facts.repo, "Volver a un bloque"), { id: "bloque", header: "Bloque", question: "¿A qué bloque volvés?",
		choices: [...choices, { label: "Volver al resumen", description: "Sin cambiar nada más", value: null }], current: choices[0], tag: "" });
}

/** Lanza FlowCancelled con Esc. «unchanged»: Mantener todo, sale sin pedir Guardar. */
export async function runProcessFlow(input: FlowInput): Promise<FlowResult> {
	// Sin KB no hay caminos rápidos: sólo los bloques locales, en detalle.
	const path = input.facts.kbBlocked ? "detail" : await askPath(input);
	let quick: ProcessPreset | null = path === "detail" ? null : path;
	let draft = quick ? { ...input.before, config: applyPreset(input.before.config, quick) } : await walk(input, input.before);
	for (;;) {
		const changes = draftChanges(input.before, draft);
		if (!changes.length && !input.pending.length) return { kind: "unchanged" };
		const next = await askSummary(input, draft, changes, quick);
		if (next === "save") return { kind: "save", draft, changes };
		if (next === "discard") return { kind: "discarded" };
		if (next === "detail") { quick = null; draft = await walk(input, draft); continue; }
		const index = await askBlock(input, draft);
		if (index !== null) draft = await PROCESS_BLOCKS[index]!.edit(draft, input.facts, input.ask, flowTitle(input.facts.repo, position(index)));
	}
}
