// Shared status pages live at /s/<link>, with or without a trailing slash. The React app and the
// Worker both use this, so they always agree on which paths are page links.
const PAGE_PATH = /^\/s\/([a-z0-9-]+)\/?$/i;

/** The page link in a path, lowercased, or null when the path is not a page link. */
export function pageSlugFromPath(pathname: string): string | null {
  return PAGE_PATH.exec(pathname)?.[1]?.toLowerCase() ?? null;
}
