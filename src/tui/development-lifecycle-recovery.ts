// Ship con la entrega fallida (#115): se conecta «Si la entrega falla» del destino. Frenar pausa con el motivo; fix-forward
// abre el issue del arreglo (un PR nuevo que pasa por todo el proceso); rollback vuelve a la versión previa capturada antes
// del Ship con el workflow de rollback del destino, una sola vez. Cada uno con su permiso: ask pregunta, auto avisa.
// Recuperar el servicio no es entregar el cambio: el lifecycle queda en pausa con el motivo.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { WorkflowV2 } from "../harness/model.ts";
import { stopShipRecovery } from "../harness/recovery-plan.ts";
import { shipRecoveryStep, type ShipRecoveryStep } from "../harness/ship-recovery-step.ts";
import { reserveLifecycleOperation } from "../harness/lifecycle-state.ts";
import { recordRecoveryVerification } from "../harness/recovery-state.ts";
import { rollbackGhaTarget } from "../harness/gha-recovery.ts";
import { createGhaRollbackPorts, persistGhaRollbackRequest } from "../harness/gha-rollback-io.ts";
import type { RecoveryResult } from "../harness/recovery-schema.ts";
import type { DevelopmentSession } from "./development-session.ts";
import type { ChainConsent } from "./development-lifecycle-chain.ts";
import { LifecycleDeclined, decide, enabledWork, githubClient, lifecycleRepo, newIntent } from "./development-lifecycle.ts";

const GH_ENV = { GH_HOST: "github.com", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" };
const ROLLBACK_TIMEOUT_SECONDS = 1800;
const message = (error: unknown) => error instanceof Error && error.message ? error.message.replace(/^Lifecycle: /, "") : "error desconocido";
/** Devuelve el texto para la persona. El lifecycle queda en pausa: el merge está hecho y la entrega no.
 * `baselineProblem`: por qué no se capturó la versión previa antes del Ship, para decirlo si el rollback frena. */
export async function recoverShipFailure(session: DevelopmentSession, ctx: ExtensionContext, deliveryId: string, chain: ChainConsent | undefined, baselineProblem?: string): Promise<string> {
	const { state } = enabledWork(session, ctx), step = shipRecoveryStep(state, deliveryId, baselineProblem);
	if (step.kind === "rollback") {
		const outcome = await rollbackShipFailure(session, ctx, deliveryId, step, chain);
		if (outcome.paused) return outcome.text;
		await session.update(ctx, (saved) => stopShipRecovery(saved, deliveryId, session.now()));
		return outcome.text;
	}
	let outcome = `Frenó: ${step.reason}.`;
	if (step.kind === "fix-forward") {
		const description = `${step.title}\n\n${step.body}\n\nAbre un issue con el arreglo; no reabre ni toca el PR mergeado.`;
		const approved = step.mode === "auto" || await (chain ? chain.confirmEffect("Fix-forward de la entrega", description) : session.confirm(ctx, "Fix-forward de la entrega", description));
		if (approved) {
			if (step.mode === "auto") ctx.ui.notify("Lifecycle · fix-forward auto: abre el issue del arreglo, sin preguntar.", "info");
			const repo = lifecycleRepo(state), runner = session.githubRunner ?? session.runner;
			const created = await runner.run("gh", ["issue", "create", "--repo", repo, "--title", step.title, "--body-file", "-"], { cwd: state.checkout.root, input: step.body, env: GH_ENV, signal: session.lifecycle.signal }).catch(() => undefined);
			const url = created?.code === 0 ? created.stdout.trim().split("\n").at(-1) ?? "" : "";
			outcome = url ? `Fix-forward: ${url}. Empezalo como un trabajo nuevo; pasa por todo el proceso.` : "Fix-forward: no se pudo abrir el issue del arreglo; abrilo a mano.";
		} else outcome = "Fix-forward: no. No se abrió nada.";
	}
	await session.update(ctx, (saved) => stopShipRecovery(saved, deliveryId, session.now()));
	return outcome;
}
/** Decisión → reserva → un dispatch del workflow de rollback → resultado registrado. `paused`: el registro ya pausó. */
async function rollbackShipFailure(session: DevelopmentSession, ctx: ExtensionContext, deliveryId: string, step: Extract<ShipRecoveryStep, { kind: "rollback" }>, chain: ChainConsent | undefined): Promise<{ text: string; paused: boolean }> {
	const { s } = enabledWork(session, ctx), intent = newIntent(s, "rollback", step.targetId), previous = step.previousCommitSha.slice(0, 12);
	let reserved: WorkflowV2;
	try {
		const decision = await decide(session, ctx, intent, s, step.title, step.description, { mode: step.mode, chain });
		reserved = await session.update(ctx, (saved) => {
			if (saved.lifecycle.status !== "enabled") throw new Error("lifecycle deshabilitado");
			return { ...saved, lifecycle: reserveLifecycleOperation(saved.lifecycle, intent, decision, session.owner, session.now()) };
		});
	} catch (error) {
		if (error instanceof LifecycleDeclined) return { text: "Rollback: no. No se ejecutó nada.", paused: false };
		return { text: `Frenó: el rollback no se pudo reservar (${message(error)}); no se ejecutó nada.`, paused: false };
	}
	session.emit(`Ship ${step.targetId}: rollback a ${previous}`);
	let result: RecoveryResult;
	try {
		// El claim durable lo pone el host: guarda el request en la operación antes del dispatch, una sola vez.
		const store = { checkout: reserved.checkout, issue: reserved.source.number }, claimed = reserved;
		const ports = session.lifecyclePorts.ghaRollback?.(reserved, intent.id) ?? createGhaRollbackPorts(reserved, intent.id, { client: githubClient(session, reserved), signal: session.lifecycle.signal, timeoutSeconds: ROLLBACK_TIMEOUT_SECONDS,
			...(session.githubRunner ? { runner: session.githubRunner } : {}), beforeDispatch: async () => {} });
		result = await rollbackGhaTarget(reserved, intent.id, { ...ports, recordRequest: ports.recordRequest ?? (request => persistGhaRollbackRequest(claimed, intent.id, store, request)) });
	} catch (error) { result = { state: "unknown", proof: null, reason: `Rollback no comprobado (${message(error)}); no se repite` }; }
	try { await session.update(ctx, (saved) => recordRecoveryVerification(saved, intent.id, deliveryId, result, session.now())); }
	catch (error) { return { text: `Rollback ${result.state}, pero no se pudo registrar (${message(error)}). Frenó: observá el workflow de rollback antes de seguir.`, paused: false }; }
	if (result.state === "recovered") return { text: `Rollback: el servicio volvió a ${previous}, la versión previa. El merge sigue hecho y el cambio no está entregado; el lifecycle queda en pausa.`, paused: true };
	if (result.state === "failed") return { text: `Rollback falló: ${result.reason}. Frenó: el servicio no quedó recuperado.`, paused: true };
	return { text: `Rollback incierto: ${result.reason}. Frenó: no se repite; observá el workflow de rollback.`, paused: true };
}
