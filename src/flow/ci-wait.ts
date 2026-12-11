// La espera del CI del step `merge` (#137): mira los checks del HEAD del PR cada 20 s, hasta 30 min. Sólo lee: el merge lo
// decide quien llama. Reescrita para OMI Flow sobre la idea de land-wait.ts del harness viejo (#128), sin importar nada de él.
import { setTimeout as sleep } from "node:timers/promises";
import type { Check } from "./github.ts";

/** Cada cuánto se mira, hasta cuándo, cuánto se espera a que aparezca algún check y cuántas lecturas fallidas seguidas se
 * toleran (GitHub falla de a ratos; la siguiente corta). Los tests pasan un reloj falso; `now` es monotónico.
 * `workflowMs` y `workflowFindMs` son de los lentes de workflow de `pr` (#174, workflow-lens.ts), que miran el mismo reloj: hasta cuándo se espera cada run desde su disparo y cuánto
 * de eso se le da para aparecer en la lista de runs. También acotan cada operación de GitHub de ese lente: una que no responde no deja la ronda esperando. */
export interface CiPolicy { pollMs: number; limitMs: number; noChecksMs: number; tolerated: number; workflowMs: number; workflowFindMs: number; now: () => number; sleep: (milliseconds: number, signal: AbortSignal) => Promise<void> }
export const CI_POLICY: CiPolicy = {
	pollMs: 20_000, limitMs: 30 * 60_000, noChecksMs: 60_000, tolerated: 2, workflowMs: 25 * 60_000, workflowFindMs: 2 * 60_000,
	now: () => performance.now(), sleep: (milliseconds, signal) => sleep(milliseconds, undefined, { signal }),
};

/** passed: todos en verde. none: el PR no tiene checks (pasó `noChecksMs` sin que aparezca ninguno). failed: alguno en rojo.
 * expired: se venció el plazo con checks en curso. stopped: el PR dejó de esperar el CI (se mergeó, se cerró o cambió de HEAD). */
export type CiOutcome = "passed" | "none" | "failed" | "expired" | "stopped";
/** `names`: los checks en rojo (failed) o los que siguen en curso (expired). */
export interface CiResult<T> { pull: T; outcome: CiOutcome; names: string[] }
export interface CiPorts<T> {
	signal: AbortSignal;
	read: () => Promise<T>;
	/** El PR ya no espera el CI: la espera termina con `stopped` y quien llama ve qué pasó. */
	stop: (pull: T) => boolean;
	/** Qué se espera y cuánto va. Ej.: «`CI / tests` en curso», «2 min de 30». */
	progress: (waiting: string, elapsed: string) => void;
}

export const minutes = (milliseconds: number) => Math.floor(milliseconds / 60_000);
// Los nombres vienen de GitHub: sin backticks. Hasta 4, y «y N más».
const quote = (name: string) => `\`${name.replace(/`/g, "'")}\``;
export function listed(names: readonly string[]): string {
	const unique = [...new Set(names)], shown = unique.slice(0, 4).map(quote);
	if (unique.length > 4) return `${shown.join(", ")} y ${unique.length - 4} más`;
	return shown.length > 1 ? `${shown.slice(0, -1).join(", ")} y ${shown.at(-1)}` : shown.join("");
}
const named = (checks: readonly Check[], state: Check["state"]) => checks.filter((check) => check.state === state).map((check) => check.name);

/** Lee el PR hasta que el CI decida. Un check en rojo corta enseguida: esperar no lo arregla. Una lectura que falla no corta
 * la espera; más de `tolerated` seguidas, sí, con el error de la última. Cancelar no es una lectura fallida: corta. */
export async function waitForCi<T extends { checks: readonly Check[] }>(policy: CiPolicy, ports: CiPorts<T>): Promise<CiResult<T>> {
	const started = policy.now(), deadline = started + policy.limitMs;
	let failures = 0;
	for (;;) {
		ports.signal.throwIfAborted();
		let pull: T | undefined;
		try { pull = await ports.read(); failures = 0; }
		catch (error) { ports.signal.throwIfAborted(); if (++failures > policy.tolerated) throw error; }
		const now = policy.now();
		if (pull) {
			if (ports.stop(pull)) return { pull, outcome: "stopped", names: [] };
			const failed = named(pull.checks, "failed"), pending = named(pull.checks, "pending");
			if (failed.length) return { pull, outcome: "failed", names: failed };
			if (pull.checks.length && !pending.length) return { pull, outcome: "passed", names: [] };
			if (!pull.checks.length && now - started >= policy.noChecksMs) return { pull, outcome: "none", names: [] };
			if (now >= deadline) return { pull, outcome: "expired", names: pending };
			ports.progress(pending.length ? `${listed(pending)} en curso` : "que GitHub informe los checks", `${minutes(now - started)} min de ${minutes(policy.limitMs)}`);
		}
		await policy.sleep(Math.max(0, Math.min(policy.pollMs, deadline - now)), ports.signal);
	}
}
