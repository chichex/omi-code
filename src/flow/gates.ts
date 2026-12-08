// Los comandos que declara `.omi/flow.json` en `implementation`: `setup` prepara el worktree y `gates` dicen si el cambio
// está listo. Los corre OMI, nunca el agente, y cada uno espera su turno en la cola de checks del repo: un `npm test` de
// otro worktree no corre a la vez.
import { takeCheckTurn, CHECK_TURN_POLICY, type CheckCheckout, type CheckTurnPolicy } from "./check-queue.ts";
import { runWorkflowCommand } from "./commands.ts";
import type { GateRun } from "./state.ts";

/** Tope de cada comando: el mismo del harness. */
export const GATE_TIMEOUT_SECONDS = 1800;
const OUTPUT = 12000;
export interface GateDeps { run?: typeof runWorkflowCommand; turn?: CheckTurnPolicy; now: () => string; onCommand?: (command: string, waiting?: string) => void }

async function runOne(checkout: CheckCheckout, command: string, kind: "setup" | "gate", signal: AbortSignal, deps: GateDeps): Promise<GateRun> {
	const turn = await takeCheckTurn(checkout, { kind, command }, signal, deps.turn ?? CHECK_TURN_POLICY, (owner) => deps.onCommand?.(command, owner));
	try {
		deps.onCommand?.(command);
		const result = await (deps.run ?? runWorkflowCommand)(checkout, command, signal, GATE_TIMEOUT_SECONDS);
		const outcome = result.interrupted || result.exitCode === null ? "interrupted" : result.exitCode === 0 ? "passed" : "failed";
		const notes = [turn.notice, result.timedOut ? `[OMI: cortado a los ${GATE_TIMEOUT_SECONDS} s]` : undefined].filter(Boolean).join("\n");
		return { command, exitCode: result.exitCode, outcome, output: `${result.output}${notes ? `\n${notes}` : ""}`.slice(-OUTPUT), at: deps.now() };
	} finally { await turn.release(); }
}

/** Corre la lista en orden. `setup` se corta en el primero que falla; `gates` corren todos, así se ven todos los rojos. */
export async function runCommands(checkout: CheckCheckout, commands: readonly string[], kind: "setup" | "gate", signal: AbortSignal, deps: GateDeps): Promise<GateRun[]> {
	const runs: GateRun[] = [];
	for (const command of commands) {
		signal.throwIfAborted();
		const run = await runOne(checkout, command, kind, signal, deps);
		runs.push(run);
		if (kind === "setup" && run.outcome !== "passed") break;
	}
	return runs;
}

export const green = (runs: readonly GateRun[]): boolean => runs.every((run) => run.outcome === "passed");
/** Una línea por comando para el agente o la persona. Ej.: «`npm test`: falla (exit 1)». */
export function runLines(runs: readonly GateRun[], baseline: readonly GateRun[] = []): string[] {
	const red = new Set(baseline.filter((run) => run.outcome !== "passed").map((run) => run.command));
	return runs.map((run) => `- \`${run.command}\`: ${run.outcome === "passed" ? "pasa" : run.outcome === "failed" ? `falla (exit ${run.exitCode})` : "se cortó"}${red.has(run.command) && run.outcome !== "passed" ? " · ya estaba en rojo antes de tocar código" : ""}`);
}
/** La salida de los que no pasaron, recortada al final: ahí está el error. */
export function failureOutput(runs: readonly GateRun[], max = 4000): string {
	return runs.filter((run) => run.outcome !== "passed").map((run) => `$ ${run.command}\n${run.output.slice(-max)}`).join("\n\n");
}
