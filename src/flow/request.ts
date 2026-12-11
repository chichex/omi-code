// Qué se le pide a `/omi-flow` (#145): un issue (`#N`, `N` o su link de GitHub) o el texto de un pedido. Antes, el link de un
// issue no se reconocía: se tomaba como pedido y creaba otro issue con el link de título y de cuerpo (#141, #144).

import { terminalSafe } from "./terminal.ts";

/** issue: toma ese issue; `repo` viene del link y tiene que ser el de la sesión. text: el pedido, que crea el issue al terminar `disambiguation`. `chat`: el
 * pedido es la conversación de la sesión (`/omi-flow` sin texto y sin flujo pausado) y `title` sale de ella. */
export type FlowRequest = { issue: number; repo?: string } | { text: string; chat?: true; title?: string };

// El link entero, con o sin esquema y www. Después del número vale cualquier sufijo: `/`, `#issuecomment-…`, `?…`, `/files`.
const LINK = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+)\/(issues|pull)\/(\d+)(?:[/?#]\S*)?$/i;

// Lo que queda pegado al copiar un link de una oración, de Slack o de Markdown: `<…>`, `(…)`, `….` o `…,`.
const unwrap = (token: string) => token.replace(/^[<([]+/, "").replace(/[>)\].,;:!?]+$/, "");
// Un link en Markdown, `[texto](url)`, aunque el texto tenga espacios: vale la url.
const MARKDOWN = /^\[[^\]]*\]\((\S+)\)[.,;:!?]*$/;

/** undefined: sin argumento. Un link de PR no es un pedido: falla y dice qué usar. Un texto con un link adentro es un pedido,
 * pero un link de GitHub solo que no es de un issue falla: crearía un issue con el link de título (#141, #144). */
export function parseFlowRequest(input: string): FlowRequest | undefined {
	const text = input.trim();
	if (!text) return undefined;
	const markdown = MARKDOWN.exec(text)?.[1], spaced = !markdown && /\s/.test(text), token = spaced ? text : unwrap(markdown ?? text);
	const number = /^#?(\d+)$/.exec(token)?.[1];
	if (number) return { issue: Number(number) };
	const link = LINK.exec(token);
	// Sin espacios y con un link de GitHub en cualquier parte, no es un pedido escrito: es un link que no se reconoció.
	if (!link && !spaced && /github\.com\//i.test(token)) throw new Error(`No reconozco ${terminalSafe(token)} como el link de un issue. /omi-flow toma #N o un link como https://github.com/owner/repo/issues/N.`);
	if (!link) return { text };
	const [, owner, name, kind, n] = link;
	if (kind!.toLowerCase() === "pull") throw new Error(`El link es del PR #${n}: /omi-flow toma issues. Usá el issue que cierra el PR, por ejemplo /omi-flow #N.`);
	return { issue: Number(n), repo: `${owner}/${name}` };
}

/** Dueño y repo de GitHub no distinguen mayúsculas. */
export const sameRepo = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** El link es de otro repo: no se crea ni se retoma nada. */
export function assertSameRepo(request: FlowRequest, repo: string): void {
	if ("issue" in request && request.repo && !sameRepo(request.repo, repo)) throw new Error(`El link es de ${request.repo}, y OMI Flow trabaja en ${repo}, el repo de esta sesión. Usá un issue de ${repo}.`);
}
