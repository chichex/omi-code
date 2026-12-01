// Cuántas veces corre un lente sobre el mismo contenido. Puro; Verificar lo consulta antes de registrar un veredicto.
import type { Review, Workflow } from "./model.ts";
import { executionReviews } from "./execution-scope.ts";
import { unacceptedBlockers } from "./security-blockers.ts";
// Por lente y contenido: hasta 3 veredictos (pass/fail) y 10 corridas en total, contando
// cancelaciones y errores del proveedor (unknown), que no gastan veredictos.
const MAX_LENS_VERDICTS = 3; const MAX_LENS_RUNS = 10;
// Un lente que falló no se vuelve a tirar sobre el mismo contenido, salvo que un refuter
// posterior apruebe: el aviso no se borra tirándolo de nuevo, y el blocker de security sin aceptar sigue bloqueando aunque el refuter apruebe.
export function lensRunBlock(state: Workflow, lens: Review["lens"], fingerprint: string): string {
 const same = (r: Review) => r.lens === lens && r.fingerprint === fingerprint;
 const runs = executionReviews(state).filter(same); const last = runs.at(-1);
 if (last?.verdict === "fail") {
  const after = state.reviews.slice(state.reviews.lastIndexOf(last) + 1);
  const holds = lens === "security" && unacceptedBlockers(state, last).length > 0;
  if (lens === "refuter" || holds || !after.some(r => r.lens === "refuter" && r.fingerprint === fingerprint && r.verdict === "pass")) return holds ? "El lente de seguridad ya falló sobre este contenido con un blocker y bloquea Verificar; corregí el cambio con retry; si no aplica, pausá para que una persona decida con /omi-work accept-risk" : `El lente ${lens} ya falló sobre este contenido; queda como aviso y no bloquea Verificar`;
 }
 if (runs.filter(r => r.verdict !== "unknown").length >= MAX_LENS_VERDICTS || runs.length >= MAX_LENS_RUNS) return `Se agotaron los intentos del lente ${lens} sobre este contenido`;
 return "";
}
