// Ship con la entrega fallida (#115): se conecta «Si la entrega falla» del destino. Frenar pausa con el motivo; fix-forward
// abre el issue del arreglo (un PR nuevo que pasa por todo el proceso) con una operación fix-forward, que cuenta en el tope
// de PRs de recuperación; rollback vuelve a la versión previa capturada antes del Ship con el workflow de rollback del
// destino, una sola vez. Cada uno con su permiso: ask pregunta, auto avisa.
// Recuperar el servicio no es entregar el cambio: el lifecycle queda en pausa con el motivo.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { WorkflowV2 } from "../harness/model.ts";
import { stopShipRecovery } from "../harness/recovery-plan.ts";
import { fixForwardIssue, shipRecoveryStep, type ShipRecoveryStep } from "../harness/ship-recovery-step.ts";
import { findFixForwardIssue } from "../harness/fix-forward-issue.ts";
import { confirmLifecycleOperation, reserveLifecycleOperation } from "../harness/lifecycle-state.ts";
import { recordRecoveryVerification } from "../harness/recovery-state.ts";
import { rollbackGhaTarget } from "../harness/gha-recovery.ts";
import { createGhaRollbackPorts, persistGhaRollbackRequest } from "../harness/gha-rollback-io.ts";
import type { RecoveryResult } from "../harness/recovery-schema.ts";
import type { DevelopmentSession } from "./development-session.ts";
import type { ChainConsent } from "./development-lifecycle-chain.ts";
import { LifecycleDeclined, decide, enabledWork, githubClient, newIntent, receipt } from "./development-lifecycle.ts";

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
	if (step.kind === "fix-forward") return fixForwardShipFailure(session, ctx, deliveryId, step, chain);
	await session.update(ctx, (saved) => stopShipRecovery(saved, deliveryId, session.now()));
	return `Frenó: ${step.reason}.`;
}
/** Decisión → reserva fix-forward → el issue, si no está ya → recibo y pausa. Un no o una reserva fallida pausan sin abrir nada. */
async function fixForwardShipFailure(session: DevelopmentSession, ctx: ExtensionContext, deliveryId: string, step: Extract<ShipRecoveryStep, { kind: "fix-forward" }>, chain: ChainConsent | undefined): Promise<string> {
	const { s } = enabledWork(session, ctx), intent = newIntent(s, "fix-forward", step.targetId);
	// El diálogo muestra el cuerpo sin el marcador: el comentario HTML es para buscar el issue, no para la persona.
	const description = `${step.title}\n\n${step.text}\n\nAbre un issue con el arreglo; no reabre ni toca el PR mergeado. Cuenta como PR de recuperación.`;
	try {
		const decision = await decide(session, ctx, intent, s, "Fix-forward de la entrega", description, { mode: step.mode, chain });
		await session.update(ctx, (saved) => {
			if (saved.lifecycle.status !== "enabled") throw new Error("lifecycle deshabilitado");
			return { ...saved, lifecycle: reserveLifecycleOperation(saved.lifecycle, intent, decision, session.owner, session.now()) };
		});
	} catch (error) {
		await session.update(ctx, (saved) => stopShipRecovery(saved, deliveryId, session.now()));
		return error instanceof LifecycleDeclined ? "Fix-forward: no. No se abrió nada." : `Frenó: el fix-forward no se pudo reservar (${message(error)}); no se abrió nada.`;
	}
	return openFixForwardIssue(session, ctx, intent.id, deliveryId);
}
/** Un fix-forward sin cerrar (se cortó antes del recibo, o no se pudo registrar): busca su issue por el marcador y lo
 * cierra sin abrir otro; si no está, lo abre con la misma reserva. La entrega no se repite. */
export async function settleFixForward(session: DevelopmentSession, ctx: ExtensionContext, operationId: string): Promise<string> {
	const { s } = enabledWork(session, ctx), op = s.operations.find((o) => o.id === operationId);
	const delivery = op && s.deliveries?.findLast((d) => d.subjectId === op.subjectId && d.targetId === op.targetId);
	if (!delivery) return "Frenó: el fix-forward sin cerrar no tiene su entrega fallida; no se abrió nada.";
	return openFixForwardIssue(session, ctx, operationId, delivery.id);
}
/** Antes de abrir, busca el issue por su marcador (de la cuenta de `gh`). Abierto o encontrado: recibo con su URL y pausa,
 * en un solo registro. Sin poder leer GitHub, pausa con el fix-forward sin cerrar; sin poder registrar, queda sin cerrar.
 * En los dos casos `/omi-work ship` lo reconcilia después. */
async function openFixForwardIssue(session: DevelopmentSession, ctx: ExtensionContext, operationId: string, deliveryId: string): Promise<string> {
	const { state, s } = enabledWork(session, ctx), op = s.operations.find((o) => o.id === operationId), issue = fixForwardIssue(state, deliveryId);
	if (!op || !issue) return "Frenó: falta la reserva o la entrega fallida del fix-forward; no se abrió nada.";
	const client = githubClient(session, state), signal = session.lifecycle.signal, runner = session.githubRunner ?? session.runner;
	const lookup = () => findFixForwardIssue(client, issue.marker, issue.since, signal).catch(() => undefined);
	const unread = () => pauseUnreadFixForward(session, ctx, deliveryId);
	let url = await lookup();
	if (url === undefined) return unread();
	if (url === null) {
		const created = await runner.run("gh", ["issue", "create", "--repo", client.repo, "--title", issue.title, "--body-file", "-"], { cwd: state.checkout.root, input: issue.body, env: GH_ENV, signal }).catch(() => undefined);
		url = created?.code === 0 ? created.stdout.trim().split("\n").at(-1) || null : null;
		// Una respuesta perdida pudo haberlo abierto igual: se busca otra vez antes de darlo por fallido.
		if (!url) { url = await lookup(); if (url === undefined) return unread(); }
	}
	const outcome = url ? "succeeded" : "failed";
	try {
		await session.update(ctx, (saved) => stopShipRecovery({ ...saved, lifecycle: confirmLifecycleOperation(saved.lifecycle, receipt(op, url ?? `fix-forward:${op.correlationId}`, session.now(), outcome)) }, deliveryId, session.now()));
	} catch (error) {
		return url ? `Fix-forward: ${url} quedó abierto, pero no se pudo registrar (${message(error)}). Corré /omi-work ship: lo encuentra por su marcador y no abre otro.`
			: `Fix-forward: no se pudo abrir el issue del arreglo ni registrarlo (${message(error)}). Corré /omi-work ship para reintentar.`;
	}
	return url ? `Fix-forward: ${url}. Empezalo como un trabajo nuevo; pasa por todo el proceso.` : "Fix-forward: no se pudo abrir el issue del arreglo; abrilo a mano.";
}
/** Sin poder leer GitHub no se sabe si el issue ya está: no se abre otro. Pausa y deja el fix-forward pendiente; el
 * chequeo de un fix-forward sin cerrar corre antes que el de etapa, así `/omi-work ship` lo reconcilia también en pausa.
 * Ej.: un token sin permiso para listar issues no deja la Ship activa repitiendo el mismo aviso. */
async function pauseUnreadFixForward(session: DevelopmentSession, ctx: ExtensionContext, deliveryId: string): Promise<string> {
	const unread = "Fix-forward: no se pudo leer GitHub para saber si su issue ya está; no se abrió otro.";
	try { await session.update(ctx, (saved) => stopShipRecovery(saved, deliveryId, session.now())); }
	catch (error) { return `${unread} Tampoco se pudo pausar (${message(error)}). Corré /omi-work ship para reintentar.`; }
	return `${unread} El lifecycle queda en pausa con el fix-forward sin cerrar: corré /omi-work ship para reintentar.`;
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
