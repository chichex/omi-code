export const FEEDBACK_REPO = "chichex/omi-code";
export const FEEDBACK_REPO_ID = "R_kgDOVklDQA";
export const FEEDBACK_PATH = "/v1/feedback";
export const FEEDBACK_MEDIA_TYPE = "text/plain; charset=utf-8";

const ISSUE_PREFIX = `https://github.com/${FEEDBACK_REPO}/issues/`;
export function isFeedbackIssueUrl(value: unknown): value is string {
	if (typeof value !== "string" || !value.startsWith(ISSUE_PREFIX)) return false;
	const number = value.slice(ISSUE_PREFIX.length);
	return /^[1-9]\d{0,11}$/.test(number) && !/\D/.test(number);
}
