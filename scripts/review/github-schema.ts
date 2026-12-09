// Vistas externas mínimas de GitHub para el workflow de Claude Review: campos relevantes validados, extras de API tolerados.
import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";
import { GitHubReadError } from "./github-read.ts";
export const id = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
export const text = (maxLength = 1000) => Type.String({ minLength: 1, maxLength });
export const sha = Type.String({ pattern: "^[a-f0-9]{40}(?:[a-f0-9]{24})?$" });
export const PullSchema = Type.Object({ number: id, state: text(), draft: Type.Boolean(), head: Type.Object({ sha, ref: text(128), repo: Type.Union([Type.Null(), Type.Object({ full_name: text(200) })]) }),
	base: Type.Object({ sha, ref: text(128), repo: Type.Object({ full_name: text(200) }) }), merged: Type.Boolean(), merged_at: Type.Optional(Type.Union([Type.String({ maxLength: 100 }), Type.Null()])), merge_commit_sha: Type.Union([sha, Type.Null()]) });
export function githubChecked<S extends TSchema>(schema: S, value: unknown): Static<S> {
	if (!Value.Check(schema, value)) throw new GitHubReadError("GitHub devolvió datos incompletos o fuera del contrato"); return value;
}
