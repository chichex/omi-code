// Qué hace esta versión con cada step de `.omi/flow.json`. Cada fase de #133 suma los suyos; hasta entonces, un step que
// todavía no existe se saltea con un aviso y queda anotado, así un flow.json escrito para después no frena el flujo.
import type { FlowConfig, FlowStep } from "./config.ts";
import type { FlowState } from "./state.ts";

/** pass: corre sin hacer nada todavía; agent: lo hace un agente en la sesión; host: lo hace OMI. */
export type StepRun = { kind: "pass" } | { kind: "agent" } | { kind: "host" } | { kind: "skip"; reason: string };
const LATER: Record<string, number> = { triage: 4, plan: 5, ship: 6 };

export function stepRun(step: FlowStep): StepRun {
	if (step.kind !== "omi") return { kind: "skip", reason: "los steps propios llegan en la Fase 6 de OMI Flow" };
	// La Fase 4 la convierte en preguntas bajo el umbral; hasta entonces, el pedido pasa tal cual.
	if (step.id === "disambiguation") return { kind: "pass" };
	if (step.id === "implementation") return { kind: "agent" };
	if (step.id === "pr" || step.id === "merge") return { kind: "host" };
	return { kind: "skip", reason: `${step.id} llega en la Fase ${LATER[step.id] ?? "siguiente"} de OMI Flow` };
}

export function stepOf(config: FlowConfig, id: string): FlowStep {
	const step = config.steps.find((s) => s.id === id);
	if (!step) throw new Error(`El step ${id} no está en el .omi/flow.json fijado`);
	return step;
}
/** El step que sigue; undefined: el flujo terminó. */
export function nextStep(config: FlowConfig, id: string): FlowStep | undefined {
	return config.steps[config.steps.findIndex((s) => s.id === id) + 1];
}

/** Pasa el estado al step siguiente, sin arrancarlo; sin otro, el flujo terminó. */
export function moveOn(state: FlowState, config: FlowConfig): void {
	const next = nextStep(config, state.step);
	state.stage = "pending";
	if (next) { state.step = next.id; return; }
	state.status = "done"; delete state.owner;
	state.reason = state.pr && state.merge ? `PR #${state.pr.number} mergeado: ${state.pr.url}` : state.pr ? `PR draft listo: ${state.pr.url}` : "Terminado";
}
