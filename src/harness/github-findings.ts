// Qué comentarios de GitHub son hallazgos de la Review por personas, y con qué texto. La Review y la relectura de
// Land usan estas mismas funciones: Land no puede exigir disposición para algo que la Review no tomó como hallazgo.
import { createHash } from "node:crypto";

/** Tope del texto de un hallazgo: el ledger (FindingInputSchema.text) y los hechos Land (LandFindingSchema.body). */
export const MAX_FINDING_TEXT = 4000;

// El marcador va solo en la primera línea y cerrado. Por ejemplo: «<!-- omi-development:autonomy id=autonomy:1 -->».
const OMI_MARKER = /^\s*<!--\s*omi-development:[^\n]*?-->/;

/** true si el cuerpo lo publicó OMI: empieza con su marcador. Lo que decidió sola, una pausa o cualquier nota futura. */
export function omiAuthored(body: string): boolean { return OMI_MARKER.test(body); }

/** Un comentario es hallazgo si lo escribió uno de los revisores configurados (sin distinguir mayúsculas) y no es
 * una nota de OMI. Sin revisores (Review local o GHA), ningún comentario de GitHub es hallazgo. Un comentario suelto
 * no frena Land: para frenar se usa «Request changes», que Land mira de quien puede escribir en el repo, esté o no
 * entre los revisores (githubReviewVerdict).
 * Ej.: con ["ada"], cuenta el de «Ada»; no el de «mallory» ni la nota de OMI, aunque la publique el autor del PR. */
export function reviewerFinding(reviewers: readonly string[], login: string | null, body: string): boolean {
 const author = login?.toLowerCase();
 return !!author && reviewers.some(reviewer => reviewer.toLowerCase() === author) && !omiAuthored(body);
}

/** El cuerpo tal cual si entra en el tope; si no, recortado y dicho en el texto. El largo y el sha256 del cuerpo
 * completo van en la nota: el mismo comentario da siempre el mismo texto (y el mismo hash en el ledger), y una
 * edición después del corte también cambia el texto, así no se tapa con la disposición vieja.
 * Ej.: 10000 caracteres → «<primeros ~3940>\n… (recortado: 10000 caracteres; sha256 0a1b2c3d4e5f6a7b)». */
export function findingText(body: string): string {
 if (body.length <= MAX_FINDING_TEXT) return body;
 const digest = createHash("sha256").update(body).digest("hex").slice(0, 16);
 const note = `\n… (recortado: ${body.length} caracteres; sha256 ${digest})`;
 let cut = MAX_FINDING_TEXT - note.length;
 // No partir un par sustituto (un emoji, por ejemplo): quedaría un carácter roto al final.
 const last = body.charCodeAt(cut - 1); if (last >= 0xd800 && last <= 0xdbff) cut--;
 return body.slice(0, cut) + note;
}
