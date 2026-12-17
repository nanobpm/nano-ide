// Page layout knobs (nano-ide#699): the page-width cap and the `appView` height mode.
//
// Single source of truth for the accepted values. The browser runtime only reflects them
// (a `data-page-width` attribute the shell CSS keys on, and the appView `height` prop), so
// an unknown value degrades to today's default there; `urban check` (collectPageIssues /
// the manifest validator) is where an unknown value is rejected.
//
// `@nanobpm/nano-app-schema` already owns `page.layout` as an OBJECT (`{ mobile }`), so the
// width lives at `page.layout.width` (not a bare `layout` string, which would collide with
// the schema's shape). The app-wide default is `surfaces.pages.pageWidth`, a runtime-side
// setting until the schema owns it (like `network`, see validate.ts).

import { isRecord } from "./guards.ts";

/** The page-width caps: `narrow` = 64rem (the default), `wide` = 96rem, `full` = uncapped. */
export const PAGE_WIDTHS = ["narrow", "wide", "full"] as const;
export type PageWidth = (typeof PAGE_WIDTHS)[number];
/** The default page width — today's 64rem cap, kept for back-compat. */
export const PAGE_WIDTH_DEFAULT: PageWidth = "narrow";

/** Narrowing guard: is `value` a known {@link PageWidth}? */
export function isPageWidth(value: unknown): value is PageWidth {
  return PAGE_WIDTHS.some((w) => w === value);
}

/** The `appView` `height` value that sizes the frame to its embed's content. */
export const APP_VIEW_HEIGHT_CONTENT = "content";

/**
 * A fixed CSS length accepted for `appView.height` (e.g. `"32rem"`, `"480px"`, `"60vh"`).
 * Percentages are rejected: the `.pc-appview` section has no definite height, so a `%`
 * height would resolve to `auto` and collapse the iframe to its 150px default.
 */
const CSS_LENGTH = /^\d+(\.\d+)?(px|rem|em|vh|svh|lvh|dvh)$/;

/** Is `value` a valid `appView.height` — `"content"` or a positive CSS length? */
export function isAppViewHeight(value: unknown): value is string {
  return value === APP_VIEW_HEIGHT_CONTENT || (typeof value === "string" && CSS_LENGTH.test(value));
}

export interface PageIssue {
  path: string;
  message: string;
}

const widthList = PAGE_WIDTHS.map((w) => `"${w}"`).join(", ");

/** Validate a manifest's `surfaces.pages.pageWidth` (the app-wide default). */
export function collectPageWidthDefaultIssues(pages: unknown): PageIssue[] {
  if (!isRecord(pages) || !("pageWidth" in pages) || isPageWidth(pages.pageWidth)) return [];
  return [{ path: "surfaces.pages.pageWidth", message: `must be one of: ${widthList}` }];
}

/**
 * Validate the layout knobs of one parsed `*.page.json` document: `layout.width` and every
 * `appView` node's `height` (and its mutual exclusion with `fill`), in both `nodes` and the
 * Tier-2 `mobile.nodes` variant. `at` prefixes every issue path (e.g. the page file).
 */
export function collectPageIssues(doc: unknown, at: string): PageIssue[] {
  if (!isRecord(doc)) return [{ path: at, message: "page must be a JSON object" }];
  const issues: PageIssue[] = [];
  const layout = doc.layout;
  if (layout !== undefined) {
    if (!isRecord(layout)) {
      issues.push({ path: `${at}: layout`, message: "must be an object" });
    } else if ("width" in layout && !isPageWidth(layout.width)) {
      issues.push({ path: `${at}: layout.width`, message: `must be one of: ${widthList}` });
    }
  }
  const lists: Array<[string, unknown]> = [["nodes", doc.nodes]];
  if (isRecord(doc.mobile)) lists.push(["mobile.nodes", doc.mobile.nodes]);
  for (const [key, list] of lists) {
    if (!Array.isArray(list)) continue;
    list.forEach((n, i) => {
      if (!isRecord(n) || n.type !== "appView" || !isRecord(n.props)) return;
      const props = n.props;
      const p = `${at}: ${key}[${i}].props`;
      if ("height" in props && !isAppViewHeight(props.height)) {
        issues.push({ path: `${p}.height`, message: `must be "${APP_VIEW_HEIGHT_CONTENT}" or a CSS length (e.g. "32rem")` });
      }
      if ("height" in props && props.fill === true) {
        issues.push({ path: p, message: "`height` and `fill` are mutually exclusive — set one" });
      }
    });
  }
  return issues;
}
