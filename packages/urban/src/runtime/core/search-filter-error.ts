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

export function isSearchFilterValidationError(e: unknown): e is SearchFilterValidationError {
  return e instanceof SearchFilterValidationError;
}
