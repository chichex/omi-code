// Ship con la entrega fallida (#115): se conecta «Si la entrega falla» del destino. Frenar pausa con el motivo; fix-forward
// abre el issue del arreglo (un PR nuevo que pasa por todo el proceso), con su permiso: ask pregunta, auto avisa.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { stopShipRecovery } from "../harness/recovery-plan.ts";
import { shipRecoveryStep } from "../harness/ship-recovery-step.ts";
import type { DevelopmentSession } from "./development-session.ts";
import type { ChainConsent } from "./development-lifecycle-chain.ts";
import { enabledWork, lifecycleRepo } from "./development-lifecycle.ts";

const GH_ENV = { GH_HOST: "github.com", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" };
/** Devuelve el texto para la persona. El lifecycle queda en pausa: el merge está hecho y la entrega no. */
export async function recoverShipFailure(session: DevelopmentSession, ctx: ExtensionContext, deliveryId: string, chain: ChainConsent | undefined): Promise<string> {
	const { state } = enabledWork(session, ctx), step = shipRecoveryStep(state, deliveryId);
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
