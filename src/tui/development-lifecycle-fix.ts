// /omi-work fix: correcciones post-PR en el mismo PR. La persona valida el grupo de hallazgos; el agente corrige
// con TDD y todos los D; el push al mismo PR pide su propio sí. Nunca otro PR, force ni push a la base.
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { Value } from "typebox/value";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { WorkflowV2 } from "../harness/model.ts";
import { recipeApprovalHash } from "../harness/state.ts";
import { fixedReviewMaterial } from "../harness/review-material.ts";
import { createLocalReviewCall, localReviewer } from "./development-local-review.ts";
import { assessCorrectionScope, correctionScopeMatches, type CorrectionScopeAssessment } from "./development-correction-scope.ts";
import { inspectCheckout } from "../harness/git.ts";
import { currentCorrection } from "../harness/execution-scope.ts";
import { disposeLifecycleFinding, reserveLifecycleOperation, type EnabledLifecycle } from "../harness/lifecycle-state.ts";
import { preparePostPrCorrection, activatePostPrCorrection, verifyPostPrCorrection } from "../harness/lifecycle-corrections.ts";
import { pushPostPrCorrection, acceptCorrectionPush, settledPushedPr, PUSH_READ_DELAYS } from "../harness/correction-push.ts";
import { readBaseTip } from "../harness/lifecycle-github-land.ts";
import { prBaseSha } from "../harness/pr-base.ts";
import { PullSchema } from "../harness/lifecycle-github-schema.ts";
import { reconcilePendingPush, closePushWithoutSend } from "./development-lifecycle-push-reconcile.ts";
import { currentLifecyclePin } from "../harness/lifecycle-budget.ts";
import type { DevelopmentSession } from "./development-session.ts";
import { currentSubject, decide, enabledWork, githubClient, LifecycleDeclined, newIntent } from "./development-lifecycle.ts";
import type { ChainConsent } from "./development-lifecycle-chain.ts";
import { decideAlone } from "./development-autonomy.ts";
import { findingItem, itemizedDetail } from "../harness/autonomy.ts";
import { decidesAlone } from "../harness/process-rules.ts";
import { closedWithoutCommit, SAME_HEAD_CLOSED, sameHeadClosed } from "../harness/correction-round.ts";
import { noteRefutedFindings, REFUTED_NOTE_RETRY } from "./development-refuted-note.ts";
export { reconcilePendingPush };

/** Los hallazgos que /omi-work fix agrupa: sin una disposición del HEAD actual que los cierre. */
export const pending = (s: EnabledLifecycle) => s.ledger.filter(f => {
	const o = f.observations.at(-1), d = f.dispositions.at(-1);
	return !(d && o && d.subjectId === s.currentSubject && d.observationHash === o.hash && d.observationSequence === f.observations.length && ["corrected", "refuted-with-evidence", "deferred"].includes(d.status));
});
async function ancestor(session: DevelopmentSession, state: WorkflowV2, older: string, newer: string): Promise<boolean> {
	const result = await session.runner.run("git", ["-c", "core.fsmonitor=false", "merge-base", "--is-ancestor", older, newer], { cwd: state.checkout.root, signal: session.lifecycle.signal });
	return result.code === 0;
}
/** Hallazgos ya corregidos y verificados en el HEAD actual que otra Review volvió a observar: los confirma la persona. */
async function confirmCorrected(session: DevelopmentSession, ctx: ExtensionContext, s: EnabledLifecycle, found: EnabledLifecycle["ledger"], chain: ChainConsent | undefined): Promise<boolean> {
	const verification = s.evidence.findLast(e => e.subjectId === s.currentSubject && e.kind === "verification" && e.outcome === "pass");
	const carried = found.filter(f => f.observations.at(-1)?.subjectId === s.currentSubject && f.dispositions.some(d => d.status === "corrected"));
	if (!verification || !carried.length) return false;
	const list = carried.map(f => `· ${f.id}: ${f.observations.at(-1)?.text.slice(0, 200) ?? ""}`).join("\n");
	const title = `Ya corregidos: ${carried.length} hallazgo(s)`, description = `Se corrigieron y verificaron con todos los D en el HEAD actual (${verification.id}); otra Review los volvió a observar.\n${list}\n\nConfirmarlos no gasta otra ronda ni hace push.`;
	if (!(await (chain ? chain.confirmEffect(title, description) : session.confirm(ctx, title, description)))) throw new LifecycleDeclined("No se confirmó nada.");
	await session.update(ctx, saved => {
		if (saved.lifecycle.status !== "enabled") throw new Error("lifecycle deshabilitado");
		let lifecycle = saved.lifecycle;
		for (const f of carried) lifecycle = disposeLifecycleFinding(lifecycle, { findingId: f.id, subjectId: s.currentSubject, observationHash: f.observations.at(-1)!.hash, status: "corrected", evidenceIds: [verification.id], reason: "Corregido y verificado en el HEAD actual; confirmado por la persona", at: session.now() });
		return { ...saved, lifecycle };
	});
	return true;
}
/** Agrupa los hallazgos del HEAD actual, reserva una ronda y abre un paso C nuevo para el agente. */
async function startRound(session: DevelopmentSession, ctx: ExtensionContext, state: WorkflowV2, s: EnabledLifecycle, found: EnabledLifecycle["ledger"], source: "manual" | "chain", chain: ChainConsent | undefined): Promise<void> {
	const origin = session.observationOrigin();
	const assertCurrent = () => {
		session.lifecycle.signal.throwIfAborted(); ctx.signal?.throwIfAborted();
		const now = session.observationOrigin();
		if (!origin || now?.epoch !== origin.epoch || now.id !== origin.id) throw new Error("La sesión cambió durante la evaluación; no se habilitó código.");
	};
	const current = found.filter(f => f.observations.at(-1)?.subjectId === s.currentSubject);
	if (current.length !== found.length) throw new Error("Hay hallazgos de un HEAD anterior: corré /omi-work review sobre el HEAD actual antes de corregir.");
	const config = currentLifecyclePin(s).accepted.block, subject = currentSubject(s);
	if (s.budget.roundsUsed >= config.corrections.maxRounds) throw new Error(`Se agotaron las rondas de corrección (${s.budget.roundsUsed}/${config.corrections.maxRounds}): decide una persona.`);
	const intent = newIntent(s, "correction");
	const list = current.map(f => `· ${f.id} (${f.observations.at(-1)?.severity}): ${f.observations.at(-1)?.text.slice(0, 300) ?? ""}`).join("\n");
	const automatic = source === "chain" && !!config.continuity && config.corrections.mode === "auto";
	let assessment: CorrectionScopeAssessment | undefined; let doubt: { reason: string; authority: string | null } | undefined;
	if (automatic) {
		assessment = await assessLifecycleCorrectionScope(session, ctx);
		assertCurrent();
		// #115: lo que el evaluador no da por seguro es una duda, no un error. Dudas decide: preguntarte, o decidir solo
		// (corregir, la opción recomendada) y anotarlo en el PR.
		if (assessment.status !== "safe") doubt = await correctionDoubt(session, ctx, state, s, current.map(f => f.id), assessment.reason);
		await session.assertUnchanged(state, ctx);
	}
	const safe = assessment?.status === "safe" ? assessment : undefined, decided = doubt?.authority ?? undefined;
	const doubtNotice = doubt && !decided ? `\n\nEl evaluador aislado no la dio por segura: ${doubt.reason}` : "";
	const authorization = await decide(session, ctx, intent, s, `Corregir ${current.length} hallazgo(s) en el PR #${subject.number}`, `${list}${doubtNotice}\n\nRonda ${s.budget.roundsUsed + 1}/${config.corrections.maxRounds} · intentos ${s.budget.attemptsUsed + 1}/${config.budget.maxAttempts}. El agente corrige con rojo, verde, commit y todos los D; el push conserva su permiso independiente.${riskNotice(state)}`, { mode: safe || decided ? "auto" : "ask", chain });
	const decision = safe ? { ...authorization, authorityHash: safe.authorityHash } : decided ? { ...authorization, authorityHash: decided } : authorization;
	assertCurrent();
	await session.update(ctx, saved => {
		assertCurrent();
		if (saved.lifecycle.status !== "enabled") throw new Error("lifecycle deshabilitado");
		if (safe && !correctionScopeMatches(saved, safe)) throw new Error("Cambió receta/pin/sujeto/grupo después de evaluar el alcance; requiere nueva evaluación explícita.");
		let lifecycle = saved.lifecycle; const at = session.now();
		for (const f of current) lifecycle = disposeLifecycleFinding(lifecycle, { findingId: f.id, subjectId: subject.id, observationHash: f.observations.at(-1)!.hash, status: "accepted", evidenceIds: [], reason: safe ? "Evaluador aislado acreditó alcance aprobado y riesgo bajo del grupo actual" : decided ? "OMI decidió corregirlo sola (Dudas: decidir solo); el evaluador no lo dio por seguro" : "Validado por la persona para corregir en el mismo PR", at });
		const scope = safe ? { source: "policy", scopeHash: safe.scopeHash, authorityHash: safe.authorityHash, withinScope: true, risk: "low" }
			: decided ? { source: "decided", scopeHash: recipeApprovalHash(saved), authorityHash: decided, withinScope: true, risk: saved.recipe?.classification.risk ?? "unknown" }
			: { source: "person", scopeHash: recipeApprovalHash(saved), withinScope: true, risk: saved.recipe?.classification.risk ?? "unknown" };
		let next = preparePostPrCorrection({ ...saved, lifecycle }, { operationId: intent.id, findingIds: current.map(f => f.id), scope, at });
		if (next.lifecycle.status !== "enabled") throw new Error("lifecycle deshabilitado");
		next = { ...next, lifecycle: reserveLifecycleOperation(next.lifecycle, intent, decision, session.owner, at) };
		return activatePostPrCorrection(next, intent.id, at);
	});
	// Anotada después de reservar la ronda: anotar antes cambiaría el trabajo durante la autorización.
	// Los ids completos (review:<uuid>:<slug>) no entraban en choice y se cortaban: van como ítems con su nombre corto.
	if (decided && doubt) await decideAlone(session, ctx, { brake: "correction-scope", rule: "dudas", choice: `corregir ${current.length === 1 ? "el hallazgo" : `los ${current.length} hallazgos`} en el mismo PR`, detail: itemizedDetail(doubt.reason, "Hallazgos de la ronda:", current.map(findingItem)) });
}
/** Dudas = decidir solo: la autoridad firmada de esa regla. Preguntarte: sin autoridad (pregunta «Corregir»).
 * Es una ronda post-PR, con la receta ya aprobada: decidir_tras_receta también decide. */
async function correctionDoubt(session: DevelopmentSession, ctx: ExtensionContext, state: WorkflowV2, s: EnabledLifecycle, findings: string[], reason: string): Promise<{ reason: string; authority: string | null }> {
	const policy = await session.foundations.policy(ctx, state), rules = await session.foundations.rules(ctx, state);
	if (!decidesAlone(rules, true)) return { reason, authority: null };
	return { reason, authority: createHash("sha256").update(JSON.stringify({ authority: "dudas-decidir-v1", repo: s.root.repo, pin: s.pinHash, foundations: policy.hash, findings, recipe: recipeApprovalHash(state) })).digest("hex") };
}
// El sí de la persona acepta el riesgo de la receta: que lo vea antes de darlo.
function riskNotice(state: WorkflowV2): string {
	const { risk, riskAreas } = state.recipe?.classification ?? { risk: "unknown", riskAreas: [] };
	if (risk === "low") return "";
	return `\n\nRiesgo ${risk === "high" ? "alto" : "desconocido"} de la receta${riskAreas.length ? ` (${riskAreas.join(", ")})` : ""}: tu sí autoriza la ronda igual. Sólo corrige estos hallazgos, dentro del alcance aprobado.`;
}
/** source chain: lo pide la continuidad; manual: /omi-work fix. `chain`: el sí de continuidad ask pendiente. */
export interface PushOptions { source: "manual" | "chain"; chain?: ChainConsent | undefined }
async function push(session: DevelopmentSession, ctx: ExtensionContext, options: PushOptions): Promise<void> {
	const { state, s } = enabledWork(session, ctx), subject = currentSubject(s), client = githubClient(session, state), signal = session.lifecycle.signal, chain = options.chain;
	const round = s.corrections?.findLast(r => r.status === "verified" && !closedWithoutCommit(r)); if (!round || round.status !== "verified") throw new Error("No hay una corrección verificada para publicar");
	await assertNoForeignHead(client, subject, s, round, signal);
	const intent = newIntent(s, "push");
	// Continuidad no concede push. Consultar Foundations por separado y ligar la decisión a su autoridad.
	// Sólo la cadena con continuity.fix auto o ask sigue push_pr; el comando manual (o fix: manual) pide el sí, como antes.
	const foundations = await session.foundations.policy(ctx, state), fix = currentLifecyclePin(s).accepted.block.continuity?.fix;
	const mode = options.source === "chain" && (fix === "auto" || fix === "ask") ? foundations.politica.push_pr : "ask";
	const authorization = await decide(session, ctx, intent, s, `Push de la corrección al PR #${subject.number}`, `${subject.branch}: ${round.startHead.slice(0, 12)} → ${subject.headSha.slice(0, 12)} · push normal al mismo PR, sin force ni PR nuevo. Después hace falta otra Review del HEAD nuevo.`, { mode, chain });
	const decision = authorization.source === "policy" ? { ...authorization,
		authorityHash: foundations.hash ?? createHash("sha256").update(JSON.stringify({ authority: "foundations-default", repo: s.root.repo, policy: foundations.politica })).digest("hex"),
	} : authorization;
	const reserved = await session.update(ctx, saved => {
		if (saved.lifecycle.status !== "enabled") throw new Error("lifecycle deshabilitado");
		return { ...saved, lifecycle: reserveLifecycleOperation(saved.lifecycle, intent, decision, session.owner, session.now()) };
	});
	const snapshot = async () => { const snap = await inspectCheckout(state.checkout, session.runner, signal); return { head: snap.head, fingerprint: snap.fingerprint, branch: snap.branch, clean: snap.clean, ancestor: await ancestor(session, state, round.startHead, snap.head) }; };
	let result: Awaited<ReturnType<typeof pushPostPrCorrection>>;
	try { result = await pushPostPrCorrection(reserved, intent.id, { ...(session.githubRunner ? { runner: session.githubRunner } : {}), signal, beforePush: async () => {}, ...(session.lifecyclePorts.pushReadDelays ? { readDelays: session.lifecyclePorts.pushReadDelays } : {}),
		repository: abort => client.json(`repos/${client.repo}`, abort), currentPr: abort => client.json(`repos/${client.repo}/pulls/${subject.number}`, abort), snapshot,
		workflowStore: { checkout: state.checkout, issue: state.source.number, operationId: intent.id } }); }
	catch (error) {
		// Una comprobación previa al reclamo falló: el push nunca salió. Se cierra acá, sin dejar un pending sin salida.
		const reason = error instanceof Error ? error.message : "falló antes de enviar";
		const closed = await closePushWithoutSend(session, ctx, intent.id, reason).catch(() => false);
		await session.reload(ctx);
		throw new Error(closed ? `${reason}. El push no salió y quedó cerrado como fallido; cuando se resuelva, /omi-work fix lo reintenta.` : reason);
	}
	await session.reload(ctx);
	if (result.status !== "confirmed") throw new Error(`${result.reason}. No se repite el push.`);
	// El recibo guarda la base que GitHub fijó con el push. Si main se movió y la lectura todavía trae la base anterior,
	// se relee con las mismas esperas del push: un recibo con la base vieja dejaba a Review y Land fallando en cada intento.
	const before = s.subjects.find(x => x.id === round.subjectId), read = () => client.json(`repos/${client.repo}/pulls/${subject.number}`, signal);
	const observed = await settledPushedPr(await read(), before ? prBaseSha(s, before) : subject.baseSha, { signal, delays: session.lifecyclePorts.pushReadDelays ?? PUSH_READ_DELAYS,
		wait: milliseconds => sleep(milliseconds, undefined, { signal }), readPr: read, baseTip: () => readBaseTip(client, subject.base, signal) });
	await session.update(ctx, saved => acceptCorrectionPush(saved, intent.id, observed, session.now()));
	ctx.ui.notify(`Push al mismo PR confirmado. Corré /omi-work review sobre el HEAD nuevo.\n${session.status()}`, "info");
}
/** Antes de pedir el sí y gastar un intento: si el PR avanzó fuera de OMI, no hay nada que empujar encima. */
async function assertNoForeignHead(client: ReturnType<typeof githubClient>, subject: { number: number; branch: string }, s: EnabledLifecycle, round: { status: "verified"; subjectId: string; head: string }, signal: AbortSignal): Promise<void> {
	const before = s.subjects.find(x => x.id === round.subjectId)?.headSha;
	let pull: unknown; try { pull = await client.json(`repos/${client.repo}/pulls/${subject.number}`, signal); } catch { return; } // Sin lectura no hay evidencia; lo decide la comprobación del push.
	if (!Value.Check(PullSchema, pull) || pull.head.ref !== subject.branch || pull.head.sha === before || pull.head.sha === round.head) return;
	throw new Error(`El PR avanzó a ${pull.head.sha.slice(0, 12)} fuera de OMI: no se empuja encima ni se sobrescribe. Seguí a mano en el PR o cerrá este trabajo con /omi-work stop.`);
}
/** Usa sólo el modelo seleccionado y un diff fijo; sin tools/settings/conversación del implementador. */
export async function assessLifecycleCorrectionScope(session: DevelopmentSession, ctx: ExtensionContext): Promise<CorrectionScopeAssessment> {
	const { state, s } = enabledWork(session, ctx), subject = currentSubject(s);
	let reviewer;
	try { reviewer = localReviewer(session, ctx); }
	catch (error) { return { status: "paused", reason: `Alcance automático: ${error instanceof Error ? error.message : "falta modelo compatible"} Requiere persona.` }; }
	try {
		const { model, thinking, maxTokens } = reviewer;
		return await assessCorrectionScope(state, { model: { provider: model.provider, id: model.id, contextWindow: model.contextWindow }, maxTokens,
			signal: AbortSignal.any([session.lifecycle.signal, ...(ctx.signal ? [ctx.signal] : [])]), timeoutSeconds: currentLifecyclePin(s).accepted.block.review.timeoutSeconds,
			snapshot: async signal => { const snap = await inspectCheckout(state.checkout, session.runner, signal); return { head: snap.head, fingerprint: snap.fingerprint, clean: snap.clean }; },
			material: signal => fixedReviewMaterial(state.checkout.root, { repo: subject.repo, pr: subject.number, headSha: subject.headSha, baseSha: subject.baseSha, correlationId: `scope:${s.pinHash}` }, signal),
			call: createLocalReviewCall(ctx.modelRegistry, model, thinking),
		});
	} catch { return { status: "paused", reason: "Evaluación aislada de alcance falló/cancelada; requiere persona. No se habilitó código." }; }
}
/** Verifica la corrección terminada en PR (o toma la ya verificada) y la publica en el mismo PR. No abre rondas. */
export async function pushLifecycleCorrection(session: DevelopmentSession, ctx: ExtensionContext, options: PushOptions): Promise<void> {
	if (await reconcilePendingPush(session, ctx)) return;
	const { state, s } = enabledWork(session, ctx); const round = currentCorrection(state);
	if (round?.status === "coding" && state.phase === "pr") {
		const snap = await inspectCheckout(state.checkout, session.runner, session.lifecycle.signal), subject = currentSubject(s);
		const input = { id: `pr:${subject.number}:${snap.head}`, repo: subject.repo, number: subject.number, branch: subject.branch, base: subject.base, headSha: snap.head, baseSha: subject.baseSha, contentHash: snap.fingerprint, mergedSha: null };
		const observedGit = { clean: snap.clean, ancestor: await ancestor(session, state, round.startHead, snap.head) };
		// Lo refutado no deja pasar más que Al rendirse; sin poder leer la regla, espera a una persona.
		const giveUp = (await session.foundations.rules(ctx, state).catch(() => undefined))?.rendirse;
		await session.update(ctx, saved => verifyPostPrCorrection(saved, round.operationId, input, observedGit, session.now(), giveUp));
		// Lo que el corrector refutó queda anotado en el PR antes del push: es cierto con o sin push.
		await noteRefutedFindings(session, ctx, { operationId: round.operationId, retry: REFUTED_NOTE_RETRY });
	} else if (round?.status !== "verified") throw new Error("No hay una corrección verificada para publicar");
	await push(session, ctx, options);
}
/** true si quedó una ronda activa para el agente (el host la continúa con el turno). */
export async function fixLifecycle(session: DevelopmentSession, ctx: ExtensionContext, options: { source: "manual" | "chain"; chain?: ChainConsent | undefined } = { source: "manual" }): Promise<boolean> {
	if (await reconcilePendingPush(session, ctx)) return false;
	const { state, s } = enabledWork(session, ctx); const round = currentCorrection(state);
	if (round?.status === "coding" && state.phase !== "pr") throw new Error("La corrección sigue en curso: el agente termina el paso con rojo, verde, commit y verified; después /omi-work fix verifica y pide el push.");
	if (round?.status === "coding" || round?.status === "verified") { await pushLifecycleCorrection(session, ctx, options); return false; }
	if (round) throw new Error(`Ronda de corrección ${round.status} sin reserva vigente: reconciliar antes de otra.`);
	if (s.stage !== "review") throw new Error(`Las correcciones parten de Review; ahora: ${s.stage}.`);
	// Antes de preguntar «Corregir»: sobre el HEAD de una ronda cerrada sin commit no se puede abrir otra.
	if (sameHeadClosed(s.corrections?.at(-1), s.currentSubject)) throw new Error(SAME_HEAD_CLOSED);
	const found = pending(s);
	if (!found.length) { ctx.ui.notify("No hay hallazgos pendientes para corregir.", "info"); return false; }
	// Auto no transforma hallazgos repetidos en un permiso humano implícito ni abre un diálogo de disposición.
	const automatic = options.source === "chain" && !!currentLifecyclePin(s).accepted.block.continuity && currentLifecyclePin(s).accepted.block.corrections.mode === "auto";
	if (!automatic && await confirmCorrected(session, ctx, s, found, options.chain)) {
		const after = enabledWork(session, ctx), left = pending(after.s), block = currentLifecyclePin(after.s).accepted.block, { maxRounds } = block.corrections;
		// En la cadena, confirmar ya es progreso: los que quedan siguen en una ronda, con el mismo sí de continuidad y el
		// propio de «Corregir». Sin rondas, vuelve al selector, que pausa por rondas.
		if (options.source === "chain" && left.length && after.s.budget.roundsUsed < maxRounds) {
			await startRound(session, ctx, after.state, after.s, left, "chain", options.chain);
			ctx.ui.notify(`Ronda de corrección autorizada para los ${left.length} hallazgo(s) que quedan: el agente sigue con el paso nuevo.\n${session.status()}`, "info");
			return true;
		}
		// A mano, la cadena que sigue abre la ronda sólo si la elige: fix en auto o ask y la Review de este HEAD observada en esta
		// sesión. Recargada la sesión, pausa: el aviso pide el comando, como la pausa.
		const selection = session.continuity.preview(after.state, block);
		const next = selection.kind === "action" && selection.action === "fix" ? `la continuidad de fix (${selection.mode}) sigue con su corrección.` : "/omi-work fix para corregirlos.";
		ctx.ui.notify(!left.length ? `Sin hallazgos pendientes.\n${session.status()}` : after.s.budget.roundsUsed < maxRounds ? `Quedan ${left.length} hallazgo(s): ${next}`
			: `Quedan ${left.length} hallazgo(s) y se agotaron las rondas de corrección (${after.s.budget.roundsUsed}/${maxRounds}): decide una persona.`, "info");
		return false;
	}
	await startRound(session, ctx, state, s, found, options.source, options.chain);
	ctx.ui.notify(`Ronda de corrección autorizada: el agente sigue con el paso nuevo.\n${session.status()}`, "info");
	return true;
}
