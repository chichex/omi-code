// El issue del arreglo de un fix-forward (#115): su marcador y su búsqueda en GitHub. El marcador identifica el fallo
// (PR, merge y destino): antes de abrir el issue se busca, así un fallo repetido o un recibo que no se pudo guardar
// encuentran el que ya está y no abren otro.
import { Type } from "typebox";
import type { GitHubReadClient } from "./lifecycle-github-read.ts";

/** La primera línea del cuerpo. Ej.: «<!-- omi-development:fix-forward pr=42 merge=ffff… target=prod -->». */
export function fixForwardMarker(pr: number, mergeSha: string, targetId: string): string {
	return `<!-- omi-development:fix-forward pr=${pr} merge=${mergeSha} target=${targetId} -->`;
}
// La lista de issues de GitHub incluye PRs (con `pull_request`); body puede faltar o ser null.
const IssueSchema = Type.Object({ html_url: Type.String({ maxLength: 512 }), body: Type.Optional(Type.Union([Type.Null(), Type.String()])),
	user: Type.Union([Type.Null(), Type.Object({ login: Type.String() })]), pull_request: Type.Optional(Type.Unknown()) });
/** La URL del issue que abrió la cuenta de `gh` (la de OMI) con ese marcador desde `since`, o null si no hay. El de otra
 * cuenta no cuenta: cualquiera puede copiar el marcador. Lanza si GitHub no deja leer: sin saberlo, no se abre otro. */
export async function findFixForwardIssue(client: GitHubReadClient, marker: string, since: string, signal: AbortSignal): Promise<string | null> {
	const login = await client.login(signal), query = new URLSearchParams({ state: "all", creator: login, since });
	const issues = await client.collection(`repos/${client.repo}/issues?${query}`, IssueSchema, signal);
	const own = issues.find((issue) => !issue.pull_request && issue.user?.login.toLowerCase() === login.toLowerCase() && issue.body?.split(/\r?\n/, 1)[0] === marker);
	return own?.html_url ?? null;
}
