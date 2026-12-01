// COMMENTED/PENDING no retiran CHANGES_REQUESTED; tampoco acreditan por sí mismos una aprobación actual.
// `standing`: la última opinión de cada persona (APPROVED, CHANGES_REQUESTED o DISMISSED) en cualquier commit. Un push
// no retira un CHANGES_REQUESTED: lo retira un APPROVED posterior o descartarlo (queda DISMISSED).
// `forHead`: la última opinión de cada persona sobre el HEAD. Un APPROVED de un commit viejo no retira la del HEAD.
import type { Static } from "typebox";
import type { ReviewSchema } from "./lifecycle-github-schema.ts";
type GitHubReview = Static<typeof ReviewSchema>;
/** El permiso en el repo de quien dejó una review, como lo devuelve `collaborators/<login>/permission`. */
export interface GitHubReviewerPermission { login: string; permission: string }
const WRITERS = ["admin", "maintain", "write"];
function effectiveGitHubReviews(reviews: GitHubReview[], head: string) {
 const latest = new Map<string, GitHubReview>(), forHead = new Map<string, GitHubReview>(), standing = new Map<string, GitHubReview>();
 for (const review of reviews) {
  if (review.submitted_at !== null && !Number.isFinite(Date.parse(review.submitted_at))) return { valid: false, latest, forHead, standing };
  if (!["APPROVED", "CHANGES_REQUESTED", "DISMISSED", "COMMENTED", "PENDING"].includes(review.state)) return { valid: false, latest, forHead, standing };
  const login = review.user?.login.toLowerCase(); if (!login) continue;
  const previous = latest.get(login), current = forHead.get(login), opinion = standing.get(login);
  if (!previous || review.id > previous.id) latest.set(login, review);
  if (["COMMENTED", "PENDING"].includes(review.state)) continue;
  if (!opinion || review.id > opinion.id) standing.set(login, review);
  if (review.commit_id === head && (!current || review.id > current.id)) forHead.set(login, review);
 }
 return { valid: true, latest, forHead, standing };
}
/** El criterio común de Review y Land (#118): sólo cuenta quien puede escribir en el repo (admin, maintain o write).
 * `changesRequested`: el CHANGES_REQUESTED de cada una de esas personas que sea su última opinión, en cualquier commit,
 * o su última sobre el HEAD.
 * `approvers` (en minúsculas): las que aprobaron el HEAD con su última review.
 * Ej.: ada (write) pidió cambios sobre abc1234 y después hubo un push: sigue en changesRequested. mallory (read) pidió
 * cambios: no cuenta, como en GitHub, donde el «Request changes» de alguien sin escritura no bloquea el merge. */
export function githubReviewVerdict(reviews: GitHubReview[], permissions: readonly GitHubReviewerPermission[], head: string) {
 const { valid, latest, forHead, standing } = effectiveGitHubReviews(reviews, head);
 const writer = (login: string) => permissions.some(p => p.login.toLowerCase() === login && WRITERS.includes(p.permission));
 // Quien opinó sobre el HEAD también está en standing.
 const changesRequested = [...standing.keys()].filter(writer).flatMap(login => [standing.get(login), forHead.get(login)].find(review => review?.state === "CHANGES_REQUESTED") ?? []);
 const approvers = [...latest].filter(([login, review]) => writer(login) && review.state === "APPROVED" && review.commit_id === head && review.submitted_at !== null).map(([login]) => login);
 return { valid, changesRequested, approvers };
}
