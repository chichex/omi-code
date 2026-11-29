// Un push reservado que no se cerró: si nunca reclamó su envío no salió (fallido); si lo reclamó se lee el PR y el ref remoto.
// Jamás se repite un push sin esa lectura, y un HEAD ajeno en el remoto nunca se sobrescribe.
import { setTimeout as sleep } from "node:timers/promises";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { boundedGitHubRunner } from "../harness/lifecycle-github-read.ts";
import { closeUnclaimedPush, reconcileCorrectionPush, PUSH_READ_DELAYS } from "../harness/correction-push.ts";
import { originDestination, readRemoteBranchHead, type RemoteBranch } from "../harness/fixed-git-push.ts";
import { reconcilePushByRemote } from "../harness/push-reconcile.ts";
import { claimedWait, unclaimedWait } from "../harness/lifecycle-unclaimed.ts";
import type { DevelopmentSession } from "./development-session.ts";
import { enabledWork, githubClient } from "./development-lifecycle.ts";

/** Cierra como fallido un push sin envío reclamado. En la sesión que lo reservó (`immediate`) no hay a quién esperar. */
export async function closePushWithoutSend(session: DevelopmentSession, ctx: ExtensionContext, operationId: string, reason: string): Promise<boolean> {
	let closed = false;
	await session.update(ctx, saved => {
		const op = saved.version === 2 && saved.lifecycle.status === "enabled" ? saved.lifecycle.operations.find(o => o.id === operationId) : undefined;
		if (!op || op.status === "confirmed" || op.pushRequest) return saved;
		closed = true; return closeUnclaimedPush(saved, operationId, reason, session.now());
	});
	return closed;
}
/** Un push pending/unknown se cierra leyendo (nunca repitiéndolo). null si no hay nada que cerrar. */
export async function reconcilePendingPush(session: DevelopmentSession, ctx: ExtensionContext): Promise<"accepted" | "failed" | null> {
	const { state, s } = enabledWork(session, ctx), op = s.operations.findLast(o => o.kind === "push" && o.status !== "confirmed");
	if (!op) return null;
	if (!op.pushRequest) {
		const wait = unclaimedWait(s, op, session.owner, Date.parse(session.now()));
		if (wait) throw new Error(wait);
		await closePushWithoutSend(session, ctx, op.id, "reservado sin llegar a reclamar el envío");
		ctx.ui.notify(`El push ${op.id} quedó reservado sin llegar a reclamar el envío: no salió nada. Se cerró como fallido; /omi-work fix lo reintenta.\n${session.status()}`, "info");
		return "failed";
	}
	const inFlight = claimedWait(s, op, session.owner, Date.parse(session.now())); if (inFlight) throw new Error(inFlight);
	const request = op.pushRequest, client = githubClient(session, state), signal = session.lifecycle.signal, runner = session.githubRunner ?? boundedGitHubRunner;
	const readRemote = async (): Promise<RemoteBranch> => {
		try { return await readRemoteBranchHead(state.checkout, await originDestination(state.checkout.root, request.repo, runner, signal), request, runner, signal); }
		catch (error) { return { kind: "unreadable", reason: error instanceof Error ? error.message.slice(0, 200) : "destino no verificado" }; }
	};
	let outcome = "failed" as "accepted" | "failed", foreign: string | undefined, gone = false, closedActivity: string | undefined;
	const result = await reconcilePushByRemote(state, op.id, { signal, at: () => session.now(), readPr: abort => client.json(`repos/${client.repo}/pulls/${request.pr}`, abort), readRemote,
		delays: session.lifecyclePorts.pushReadDelays ?? PUSH_READ_DELAYS, wait: (ms, abort) => sleep(ms, undefined, { signal: abort }) });
	if (result.status === "uncertain") throw new Error(result.reason);
	await session.update(ctx, saved => {
		if (saved.version !== 2 || saved.lifecycle.status !== "enabled" || saved.lifecycle.operations.find(o => o.id === op.id)?.status === "confirmed") throw new Error("El push ya se cerró en otra sesión; mirá /omi-work status.");
		const again = reconcileCorrectionPush(saved, op.id, result.observed, session.now(), result.remote);
		if (again.status === "uncertain") throw new Error(again.reason);
		outcome = again.status; if (again.status === "failed" && again.cause === "foreign-head") foreign = again.head;
		gone = again.status === "failed" && again.cause === "branch-gone"; if (again.status === "failed" && again.cause === "pr-closed") closedActivity = again.state.activity;
		return again.state;
	});
	ctx.ui.notify(outcome === "accepted" ? `El push ya estaba en el PR (HEAD ${request.head.slice(0, 12)}): confirmado por lectura, sin repetirlo. Corré /omi-work review sobre el HEAD nuevo.\n${session.status()}`
		: closedActivity ? `${closedActivity}.\n${session.status()}`
		: gone ? `La rama remota ${request.branch} ya no existe: el PR se cerró o mergeó. El push quedó cerrado como fallido y no se repite. Seguí a mano o cerrá este trabajo con /omi-work stop.\n${session.status()}`
		: foreign ? `El PR avanzó a ${foreign.slice(0, 12)} fuera de OMI (no es tu corrección ni el HEAD anterior). El push quedó cerrado como fallido y no se sobrescribe nada. Seguí a mano en el PR o cerrá este trabajo con /omi-work stop.\n${session.status()}`
		: `El push no llegó: el ref remoto sigue en ${request.beforeHead.slice(0, 12)}. Quedó como fallido; /omi-work fix lo reintenta.\n${session.status()}`, outcome === "accepted" || (!foreign && !gone && !closedActivity) ? "info" : "warning");
	return outcome;
}
