// Lo que el bloque Land lee de GitHub, a pedido y sólo con GETs: los métodos de merge que permite la rama y los
// checks que corrieron en el último PR mergeado. Un fallo es «no se pudo leer» (null), nunca una lista vacía.
import type { Runner } from "../core/exec.ts";
import { GitHubReadClient } from "../harness/lifecycle-github-read.ts";
import { readGitHubProtection } from "../harness/lifecycle-github-protection.ts";
import { CheckRunSchema } from "../harness/lifecycle-github-schema.ts";
import type { LandMethod, ProcessFacts, RequiredCheck } from "./development-process-draft.ts";

const SHA = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
/** El head del último PR mergeado contra `base`, por `gh pr list`; null si no hay o no se pudo leer. */
async function lastMergedHead(runner: Runner, cwd: string, repo: string, base: string, signal: AbortSignal): Promise<string | null> {
	const result = await runner.run("gh", ["pr", "list", "--repo", repo, "--state", "merged", "--base", base, "--limit", "1", "--json", "headRefOid"], { cwd, signal });
	if (result.code !== 0) return null;
	const value: unknown = JSON.parse(result.stdout);
	const head = Array.isArray(value) && value[0] && typeof value[0] === "object" && "headRefOid" in value[0] ? value[0].headRefOid : undefined;
	return typeof head === "string" && SHA.test(head) ? head : null;
}

export function processGitHub(options: { repo: string; cwd: string; base: string | null; runner: Runner; signal: () => AbortSignal }): ProcessFacts["github"] {
	let methods: Promise<LandMethod[] | null> | undefined, checks: Promise<RequiredCheck[] | null> | undefined;
	const client = () => new GitHubReadClient({ repo: options.repo, cwd: options.cwd, runner: options.runner });
	return {
		methods: () => methods ??= (async () => {
			if (!options.base) return null;
			const protection = await readGitHubProtection(client(), options.base, [], options.signal());
			return protection.status === "known" && protection.allowedMethods?.length ? protection.allowedMethods : null;
		})().catch(() => null),
		checks: () => checks ??= (async () => {
			if (!options.base) return null;
			const signal = options.signal(), head = await lastMergedHead(options.runner, options.cwd, options.repo, options.base, signal);
			if (!head) return [];
			const runs = await client().collection(`repos/${options.repo}/commits/${head}/check-runs`, CheckRunSchema, signal, "check_runs");
			const seen = new Map<string, RequiredCheck>();
			for (const run of runs) if (run.app) seen.set(JSON.stringify([run.name, run.app.id]), { context: run.name, appId: run.app.id });
			return [...seen.values()].sort((a, b) => a.context.localeCompare(b.context));
		})().catch(() => null),
	};
}
