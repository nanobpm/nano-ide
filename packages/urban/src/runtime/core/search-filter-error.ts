/** A search filter the runtime refuses to send because it would silently widen the query
 *  (issue #725): a legacy key/id selector given as a blank (empty or whitespace-only) string.
 *  Historically such a selector was trimmed and DROPPED, so `processInstanceKey: " "` meant
 *  "no filter" and could broaden a search to every row. It now fails closed: the search throws
 *  this error, and an API delegate that lets it escape is answered with HTTP 400 (`status`). */
export class SearchFilterValidationError extends TypeError {
  /** The HTTP status a caller-facing surface answers this error with (a client input fault). */
  readonly status = 400;
  readonly code = "INVALID_SEARCH_FILTER";
  /** The offending filter property. */
  readonly field: string;

  constructor(operation: string, field: string) {
    super(`${operation}: search filter \`${field}\` must not be blank (a blank selector would match everything)`);
    this.name = "SearchFilterValidationError";
    this.field = field;
  }
}

/** True for a {@link SearchFilterValidationError} — by `instanceof`, or structurally (its `code`,
 *  `status` and string `field`) so an error thrown by another loaded copy of Urban (a duplicate
 *  dependency or a different module realm) is still recognised and answered with 400. */
export function isSearchFilterValidationError(e: unknown): e is SearchFilterValidationError {
  if (e instanceof SearchFilterValidationError) return true;
  return (
    typeof e === "object" &&
    e !== null &&
    Reflect.get(e, "code") === "INVALID_SEARCH_FILTER" &&
    Reflect.get(e, "status") === 400 &&
    typeof Reflect.get(e, "field") === "string"
  );
}
