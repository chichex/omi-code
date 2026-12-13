// Qué hace esta versión con cada step de `.omi/flow.json`. Cada fase de #133 suma los suyos; hasta entonces, un step que
// todavía no existe se saltea con un aviso y queda anotado, así un flow.json escrito para después no frena el flujo.
// `plan` (Fase 5) corre si el triage dijo «con plan»; con «sin plan», si todavía no empezó, se saltea y lo dice. Sin `triage` en el flujo (#180) corre siempre: quien puso `plan` en su `flow.json` lo quiere, y nadie dijo que no.
// Un plan que ya se escribió se retoma aunque el triage diga lo contrario.
import type { FlowConfig, FlowStep } from "./config.ts";
import type { FlowState } from "./state.ts";

/** agent: lo hace un agente en la sesión; host: lo hace OMI. */
export type StepRun = { kind: "agent" } | { kind: "host" } | { kind: "skip"; reason: string };
const LATER: Record<string, number> = { ship: 6 };

/** `state`: el triage ya decidió. Con «sin plan», `plan` se saltea y dice lo que decidió el triage. */
export function stepRun(step: FlowStep, state?: Pick<FlowState, "triage" | "plan">): StepRun {
	if (step.kind !== "omi") return { kind: "skip", reason: "los steps propios llegan en la Fase 6 de OMI Flow" };
	if (step.id === "implementation") return { kind: "agent" };
	if (step.id === "disambiguation" || step.id === "triage" || step.id === "pr" || step.id === "merge") return { kind: "host" };
	if (step.id === "plan") {
		// Sin triage (`!triage`: no está en el flujo, o todavía no corrió) `plan` corre. Un plan que ya se escribió se retoma aunque el triage no lo pida: nunca se pierde por una relectura.
		const triage = state?.triage;
		return !triage || triage.plan || state?.plan ? { kind: "host" } : { kind: "skip", reason: `el triage dijo sin plan: ${triage.reason}`.slice(0, 500) };
	}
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
