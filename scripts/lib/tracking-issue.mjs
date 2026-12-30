// Safe find-or-create of a bot-owned tracking issue (issue #792).
//
// Defect class: identifying "our" issue by GitHub full-text search and then doing a
// destructive write (body overwrite) to whatever matched. GitHub search drops HTML
// comment syntax and matches words loosely, so the first hit can be any human issue
// (it clobbered epic #303). This module makes that impossible by construction:
//   - candidates come from a dedicated LABEL (never full-text search), and
//   - a candidate is only ever edited when its body STARTS with the exact marker AND
//     its author is the workflow bot. Anything else is "not found" → create anew.
// Every caller that finds-then-edits an issue must go through `upsertTrackingIssue`.

/** Logins the GitHub Actions token posts as (REST vs. `gh --json` spellings). */
export const DEFAULT_BOT_LOGINS = Object.freeze(["github-actions[bot]", "app/github-actions", "github-actions"]);

/** True only for an issue we authored: bot author AND body starting with `marker`. */
export function isOwnedTrackingIssue(issue, { marker, botLogins = DEFAULT_BOT_LOGINS }) {
	if (!issue || typeof issue.body !== "string" || typeof marker !== "string" || marker === "") return false;
	const login = issue.author?.login;
	if (typeof login !== "string" || !botLogins.includes(login)) return false;
	return issue.body.startsWith(marker);
}

/**
 * Find the owned open tracking issue (by label, then verified) and update it in place,
 * or create a new labelled one. `gh(args)` returns stdout or `null` on failure.
 * Returns `{ action: "updated", number } | { action: "created", url } | { action: "failed" }`.
 */
export function upsertTrackingIssue(gh, { marker, label, title, body, botLogins = DEFAULT_BOT_LOGINS }) {
	if (!body.startsWith(marker)) throw new Error("tracking issue body must start with its marker");
	const listed = gh(["issue", "list", "--state", "open", "--label", label, "--json", "number,author,body", "--limit", "100"]);
	let candidates = [];
	if (listed) {
		try {
			const parsed = JSON.parse(listed);
			if (Array.isArray(parsed)) candidates = parsed;
		} catch {
			candidates = [];
		}
	}
	const owned = candidates.find((i) => isOwnedTrackingIssue(i, { marker, botLogins }));
	if (owned && Number.isInteger(owned.number)) {
		return gh(["issue", "edit", String(owned.number), "--body", body]) !== null
			? { action: "updated", number: owned.number }
			: { action: "failed" };
	}
	// Ensure the label exists (idempotent; `--force` updates instead of failing).
	gh(["label", "create", label, "--force", "--color", "B60205", "--description", "Bot-owned tracking issue"]);
	const url = gh(["issue", "create", "--title", title, "--label", label, "--body", body]);
	return url ? { action: "created", url } : { action: "failed" };
}
