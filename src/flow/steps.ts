// Qué hace esta versión con cada step de `.omi/flow.json`. Cada fase de #133 suma los suyos; hasta entonces, un step que
// todavía no existe se saltea con un aviso y queda anotado, así un flow.json escrito para después no frena el flujo.
import type { FlowConfig, FlowStep } from "./config.ts";
import type { FlowState } from "./state.ts";

/** agent: lo hace un agente en la sesión; host: lo hace OMI. */
export type StepRun = { kind: "agent" } | { kind: "host" } | { kind: "skip"; reason: string };
const LATER: Record<string, number> = { plan: 5, ship: 6 };

/** `state`: el triage ya decidió y `plan` (que llega en la Fase 5) lo dice al saltearse. */
export function stepRun(step: FlowStep, state?: Pick<FlowState, "triage">): StepRun {
	if (step.kind !== "omi") return { kind: "skip", reason: "los steps propios llegan en la Fase 6 de OMI Flow" };
	if (step.id === "implementation") return { kind: "agent" };
	if (step.id === "disambiguation" || step.id === "triage" || step.id === "pr" || step.id === "merge") return { kind: "host" };
	const triage = step.id === "plan" ? state?.triage : undefined;
	return { kind: "skip", reason: `${step.id} llega en la Fase ${LATER[step.id] ?? "siguiente"} de OMI Flow${triage ? ` (el triage dijo ${triage.plan ? "con plan" : "sin plan"}: ${triage.reason})` : ""}`.slice(0, 500) };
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
