// Qué comentarios de GitHub son hallazgos de la Review por personas. La Review y la relectura de Land usan esta
// misma función: Land no puede exigir disposición para algo que la Review no tomó como hallazgo.

// El marcador va solo en la primera línea y cerrado. Por ejemplo: «<!-- omi-development:autonomy id=autonomy:1 -->».
const OMI_MARKER = /^\s*<!--\s*omi-development:[^\n]*?-->/;

/** true si el cuerpo lo publicó OMI: empieza con su marcador. Lo que decidió sola, una pausa o cualquier nota futura. */
export function omiAuthored(body: string): boolean { return OMI_MARKER.test(body); }

/** Un comentario es hallazgo si lo escribió uno de los revisores configurados (sin distinguir mayúsculas) y no es
 * una nota de OMI. Sin revisores (Review local o GHA), ningún comentario de GitHub es hallazgo.
 * Ej.: con ["ada"], cuenta el de «Ada»; no el de «mallory» ni la nota de OMI, aunque la publique el autor del PR. */
export function reviewerFinding(reviewers: readonly string[], login: string | null, body: string): boolean {
 const author = login?.toLowerCase();
 return !!author && reviewers.some(reviewer => reviewer.toLowerCase() === author) && !omiAuthored(body);
}
