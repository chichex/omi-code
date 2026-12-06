// Severidad de los hallazgos de las Reviews de OMI (GHA y local): qué severidad no abre ronda post-PR y con qué criterio
// la elige el reviewer. Fija, sin perilla: en las corridas reales los 35 hallazgos post-PR fueron low, gastaban las 2
// rondas y ninguna llegaba al merge. Sin criterio en el prompt, el reviewer marcaba todo low.
export type ReviewSeverity = "low" | "medium" | "high" | "critical" | "unknown";

/** No abren ronda: quedan diferidos al ingerir la Review y anotados en el PR. unknown sí abre: no se sabe cuánto pesa. */
export const DEFERRED_SEVERITIES: readonly ReviewSeverity[] = ["low"];

/** El motivo del diferido, tal cual queda en el ledger y en /omi-progress. */
export const DEFERRED_SEVERITY_REASON = "Severidad baja: queda anotado en el PR y no abre ronda";

/** Va en el system prompt del reviewer GHA y del local, y en las instrucciones del material. Sólo texto: el schema de
 * salida (omi-review-v1) no cambia. Cada nivel con un ejemplo, para que no dependa del gusto del modelo. */
export const SEVERITY_CRITERIA = [
 "Severidad de cada hallazgo, con este criterio; no la infles ni la desinfles:",
 "- critical: seguridad, pérdida de datos, o un merge o una entrega indebidos. Ej.: un token que queda escrito en un log; un merge que se saltea el check requerido.",
 "- high: bug en el camino principal, o un caso de la receta que no se cumple. Ej.: el comando principal falla con la entrada de siempre.",
 "- medium: bug en un caso borde, o un contrato o una documentación que contradice al código de forma que engaña. Ej.: con la lista vacía devuelve undefined; la doc dice que reintenta y el código no.",
 "- low: redacción, estilo, nombres o sugerencias. Ej.: renombrar una variable; un comentario poco claro.",
 "- unknown: sólo si no alcanza la información para juzgarlo.",
 "Un hallazgo low no se corrige: queda anotado en el PR y no abre una ronda de corrección. Por eso un bug no es low, y una sugerencia no sube a medium.",
].join("\n");
