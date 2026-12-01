// /omi-work ship: verifica la entrega del merge observado en cada destino aceptado, con recibos y provenance.
// Fallo, ausencia o desconocido nunca son éxito. Un fallo confirmado sigue «Si la entrega falla» del destino (#115).
// Con rollback GHA, la versión previa se captura antes del efecto de Ship; sin ella, el rollback frena y dice por qué.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { WorkflowV2 } from "../harness/model.ts";
import { reserveLifecycleOperation } from "../harness/lifecycle-state.ts";
import { currentLifecyclePin } from "../harness/lifecycle-budget.ts";
import { recordShipVerification, completeShip } from "../harness/ship-state.ts";
import type { ShipVerification } from "../harness/ship-schema.ts";
import type { LifecycleTarget } from "../harness/lifecycle-config.ts";
import { createGhaShipPorts } from "../harness/gha-ship-io.ts";
import type { GhaShipDeps } from "../harness/ship-context.ts";
import { captureGhaRecoveryBaseline, wantsGhaRollback } from "../harness/gha-rollback-baseline.ts";
import { recordRecoveryBaseline } from "../harness/recovery-state.ts";
import { gitRead } from "../harness/git.ts";
import { verifyGhaRelease, observeGhaShipReceipt, dispatchGhaShip } from "../harness/lifecycle-gha-ship.ts";
import { verifyOmiShip } from "../harness/lifecycle-omi-ship.ts";
import { tuiGuard } from "../guardrails/surfaces.ts";
import { pendingShipTargets } from "../harness/lifecycle-continuity-gates.ts";
import type { DevelopmentSession } from "./development-session.ts";
import { currentSubject, decide, enabledWork, freshPin, githubClient, newIntent } from "./development-lifecycle.ts";
import type { ChainConsent } from "./development-lifecycle-chain.ts";
import { askDeployedVersion } from "./development-question-inputs.ts";
import { recoverShipFailure, settleFixForward } from "./development-lifecycle-recovery.ts";

const SHIP_TIMEOUT_SECONDS = 1800, BASELINE_TIMEOUT_MS = 60000;
const OUTCOMES = { verified: "Entrega verificada en todos los destinos aplicables.", "externally-attested": "Entrega atestiguada por una persona; el origen no quedó demostrado.", "not-applicable": "Ship no aplica: el lifecycle terminó sin entrega que verificar.", "manual-attested": "Entrega declarada a mano por una persona; OMI no la verificó." } as const;
function describe(target: LifecycleTarget): string {
	const p = target.provider;
	return p.kind === "gha" ? `${p.mode === "dispatch" ? "Dispara" : "Observa"} ${p.workflow}@${p.ref} · evidencia ${target.evidence.kind}` : `OMI ${p.service}/${p.environment} · ${p.mode} · health/version y origen del commit`;
}
function ghaShipPorts(session: DevelopmentSession, reserved: WorkflowV2, operationId: string): GhaShipDeps {
	const store = { checkout: reserved.checkout, issue: reserved.source.number, operationId };
	return session.lifecyclePorts.ghaShip?.(reserved, operationId) ?? createGhaShipPorts(reserved, operationId, { client: githubClient(session, reserved), signal: session.lifecycle.signal, ...(session.githubRunner ? { runner: session.githubRunner } : {}), beforeDispatch: async () => {}, workflowStore: store });
}
/** Primer padre del merge en el checkout del trabajo. Si el merge no está, lo baja de origin (sólo objetos, sin refs). */
async function mergeParent(session: DevelopmentSession, state: WorkflowV2, merge: string, signal: AbortSignal): Promise<string | null> {
	const parent = () => gitRead(state.checkout, ["rev-parse", "--verify", "--quiet", `${merge}^1^{commit}`], session.runner, signal).then(out => out.trim(), () => null);
	return await parent() ?? await gitRead(state.checkout, ["fetch", "--no-tags", "--no-write-fetch-head", "--quiet", "origin", merge], session.runner, signal).then(parent, () => null);
}
/** Antes del efecto de Ship: la versión previa para el rollback GHA del destino, si lo configura. Devuelve el estado y,
 * si no hay previa, el motivo, que se avisa ahora y vuelve en el freno si la entrega falla. Sólo lee. */
async function captureRollbackBaseline(session: DevelopmentSession, ctx: ExtensionContext, reserved: WorkflowV2, operationId: string, target: LifecycleTarget): Promise<{ state: WorkflowV2; problem?: string }> {
	const s = reserved.lifecycle; if (s.status !== "enabled" || !wantsGhaRollback(target)) return { state: reserved };
	const subject = currentSubject(s);
	if (s.recoveryBaselines?.some(b => b.subjectId === subject.id && b.targetId === target.id && b.configHash === s.pinHash)) return { state: reserved };
	const signal = AbortSignal.any([session.lifecycle.signal, AbortSignal.timeout(BASELINE_TIMEOUT_MS)]);
	const captured = await captureGhaRecoveryBaseline(reserved, operationId, { ...ghaShipPorts(session, reserved, operationId), signal, firstParent: (sha, abort) => mergeParent(session, reserved, sha, abort) }, session.now());
	let problem = captured.state === "unavailable" ? captured.reason : undefined;
	if (captured.state === "ready") {
		try { return { state: await session.update(ctx, saved => recordRecoveryBaseline(saved, captured.baseline)) }; }
		catch (error) { problem = error instanceof Error ? error.message.replace(/^Lifecycle: /, "") : "no se pudo guardar la previa"; }
	}
	ctx.ui.notify(`Ship ${target.id}: sin versión previa para el rollback (${problem}). Si la entrega falla, frena sin compensar.`, "warning");
	return { state: reserved, ...(problem ? { problem } : {}) };
}
async function verify(session: DevelopmentSession, ctx: ExtensionContext, reserved: WorkflowV2, operationId: string, target: LifecycleTarget): Promise<ShipVerification> {
	const signal = session.lifecycle.signal, store = { checkout: reserved.checkout, issue: reserved.source.number, operationId };
	if (target.provider.kind === "gha") {
		const ports = ghaShipPorts(session, reserved, operationId);
		if (target.evidence.kind === "github-release") return verifyGhaRelease(reserved, operationId, ports);
		return target.provider.mode === "dispatch" ? dispatchGhaShip(reserved, operationId, ports) : observeGhaShipReceipt(reserved, operationId, ports);
	}
	const questionSignal = AbortSignal.any([signal, ...(ctx.signal ? [ctx.signal] : [])]);
	const version = await askDeployedVersion(ctx, `${target.provider.service}/${target.provider.environment}`, questionSignal);
	if (!version) return { state: "unknown", proof: null, reason: "Sin versión a verificar: no se consultó OMI" };
	const omi = session.lifecyclePorts.omi?.(ctx);
	const runtime = omi?.runtime ?? { io: { ...session.io, cwd: reserved.checkout.root }, runner: session.runner, guard: tuiGuard({ stageAuthorized: false }, ctx.hasUI ? ctx.ui : undefined), signal };
	return verifyOmiShip(reserved, operationId, { runtime, version, signal, timeoutSeconds: target.timeoutSeconds, now: () => performance.now(), ...(omi?.fetch ? { fetch: omi.fetch } : {}),
		beforeMutation: async () => { throw new Error("Ship observe no muta OMI"); }, workflowStore: store });
}
export async function shipLifecycle(session: DevelopmentSession, ctx: ExtensionContext, chain?: ChainConsent): Promise<void> {
	// Sin Ship en el pin, el próximo paso fue /omi-foundations: se toma la revisión aceptada vigente antes de decidir. Sin efectos.
	if (currentLifecyclePin(enabledWork(session, ctx).s).accepted.block.ship.status === "unconfigured") await freshPin(session, ctx);
	const { s } = enabledWork(session, ctx); const config = currentLifecyclePin(s).accepted.block, subject = currentSubject(s);
	// Un fix-forward sin cerrar va primero: su issue se busca por el marcador y la entrega no se repite. El de un PR de
	// recuperación (con su checkout) no es un issue: ese no se toca acá.
	const unsettled = s.operations.find(o => o.kind === "fix-forward" && o.status !== "confirmed" && o.subjectId === subject.id && !s.recoveryWorkspaces?.some(w => w.operationId === o.id));
	if (unsettled) { ctx.ui.notify(`${await settleFixForward(session, ctx, unsettled.id)}\n${session.status()}`, "warning"); return; }
	if (s.stage !== "ship" || !subject.mergedSha) throw new Error(s.completion ? `Ship ya terminó: ${OUTCOMES[s.completion.outcome]}` : "Ship espera el merge observado: /omi-work land.");
	const ship = config.ship;
	if (ship.status === "unconfigured") throw new Error("Ship sin configurar: el merge está hecho pero la entrega no se verifica. Configuralo con /omi-foundations y después corré /omi-work ship.");
	if (ship.status === "manual") {
		const description = `Merge ${subject.mergedSha.slice(0, 12)} del PR #${subject.number}. Declarás que el cambio está entregado; OMI no lo verifica y queda como entrega manual.`;
		if (!(await (chain ? chain.confirmEffect("Declarar la entrega manual", description) : session.confirm(ctx, "Declarar la entrega manual", description)))) { ctx.ui.notify("No se declaró nada.", "info"); return; }
		await session.update(ctx, saved => completeShip(saved, session.now(), { source: "person", subjectId: subject.id, integratedSha: subject.mergedSha, configHash: s.pinHash, reason: "Declarada por la persona con /omi-work ship", at: session.now() }));
	} else if (ship.status === "configured") {
		for (const target of pendingShipTargets(s, ship.targets)) {
			const provider = target.provider;
			if (provider.kind === "omi" && provider.mode !== "observe") throw new Error(`Ship OMI ${provider.mode} (publicar/desplegar) no está conectado: desplegá con omi y verificá con un destino observe.`);
			const now = enabledWork(session, ctx).s, intent = newIntent(now, "ship", target.id);
			const decision = await decide(session, ctx, intent, now, `Ship ${target.id}`, `${describe(target)}\nMerge ${subject.mergedSha.slice(0, 12)} · intento ${now.budget.attemptsUsed + 1}/${config.budget.maxAttempts}. Sin recibo y provenance no hay entrega.`, { mode: target.mode, chain });
			const reservation = await session.update(ctx, saved => {
				if (saved.lifecycle.status !== "enabled") throw new Error("lifecycle deshabilitado");
				return { ...saved, lifecycle: reserveLifecycleOperation(saved.lifecycle, intent, decision, session.owner, session.now()) };
			});
			const { state: reserved, problem } = await captureRollbackBaseline(session, ctx, reservation, intent.id, target);
			session.emit(`Ship ${target.id}: verificando`);
			let result: ShipVerification;
			try { result = await verify(session, ctx, reserved, intent.id, { ...target, timeoutSeconds: Math.min(target.timeoutSeconds, SHIP_TIMEOUT_SECONDS) }); }
			catch { result = { state: "unknown", proof: null, reason: "Verificación Ship interrumpida; observar sin repetir" }; }
			await session.update(ctx, saved => recordShipVerification(saved, intent.id, result, session.now()));
			if (result.state === "failed") {
				const delivery = enabledWork(session, ctx).s.deliveries?.findLast(d => d.operationId === intent.id);
				const recovery = delivery ? await recoverShipFailure(session, ctx, delivery.id, chain, problem) : "Sin el fallo registrado no hay recuperación.";
				ctx.ui.notify(`Ship ${target.id}: failed. ${result.reason}\nEl merge sigue hecho y la entrega no está verificada. ${recovery}\n${session.status()}`, "warning"); return;
			}
			if (result.state !== "verified" && result.state !== "not-applicable") {
				ctx.ui.notify(`Ship ${target.id}: ${result.state}. ${result.reason}\nEl merge sigue hecho y la entrega no está verificada; un resultado incierto no se repite solo.\n${session.status()}`, "warning"); return;
			}
		}
		await chain?.ensure(); // Sin destinos pendientes sólo se completa: la cadena no pasa sin el sí de continuidad.
		await session.update(ctx, saved => completeShip(saved, session.now()));
	} else { await chain?.ensure(); await session.update(ctx, saved => completeShip(saved, session.now())); }
	const done = enabledWork(session, ctx).s;
	ctx.ui.notify(`${done.completion ? OUTCOMES[done.completion.outcome] : "Ship sin resultado"}\n${session.status()}`, "info");
}
