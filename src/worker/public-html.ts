import { Hono, type Context } from "hono";
import { pageSlugFromPath } from "../shared/routes";
import { formatUptime, overallMessage, safeHost, statusLabel, statusPageTitle } from "../shared/status-copy";
import type { PublicStatusResponse } from "../shared/types";
import { getPublicStatus, hasHomepageMonitors } from "./status";
import { errorMessage, log } from "./log";
import { findEnabledPage, findPageByDomain } from "./status-pages";

/**
 * Server-side HTML for the public pages. The React app renders everything in the browser, so
 * without this, crawlers, link previews and AI assistants that don't run JavaScript would see an
 * empty `<div id="root">` with a generic title. This fills in the title, description, canonical
 * URL and indexing rules, and puts a plain summary of the current status inside `#root`, which
 * React replaces when it loads.
 */

/** How long the edge keeps generated HTML, so a traffic spike during an outage doesn't multiply D1 reads. */
const EDGE_CACHE_SECONDS = 30;
const DESCRIPTION_LIMIT = 160;

interface PageMeta {
  title: string;
  description: string;
  /** Absolute URL search engines should index; null when the page must not be indexed. */
  canonical: string | null;
  status: PublicStatusResponse | null;
}

type HtmlContext = Context<{ Bindings: Env }>;

export const publicHtml = new Hono<{ Bindings: Env }>();

publicHtml.get("/", (c) =>
  renderPage(c, async (url, now) => {
    const domainPage = await findPageByDomain(c.env, url.hostname);
    if (domainPage) {
      if (domainPage.enabled !== 1) return hiddenMeta(c.env.SITE_NAME);
      const status = await getPublicStatus(c.env, now, {
        kind: "page",
        pageId: domainPage.id,
        title: domainPage.title,
        description: domainPage.description,
        customDomain: true,
      });
      return describe(status, `${url.origin}/`);
    }
    const status = await getPublicStatus(c.env, now);
    // A homepage that shows no monitors has nothing worth indexing.
    if (!status.listed || status.monitors.length === 0) return hiddenMeta(c.env.SITE_NAME);
    return describe(status, `${url.origin}/`);
  }),
);

// Page links are unlisted: they get a useful title for link previews but are never indexed.
// Any other path under /s/ is what the React app treats as the homepage, so it gets no details.
publicHtml.get("/s/*", (c) =>
  renderPage(c, async (url, now) => {
    const slug = pageSlugFromPath(url.pathname);
    // A page's own domain serves only that page, never other pages' links.
    if (!slug || (await findPageByDomain(c.env, url.hostname))) return hiddenMeta(c.env.SITE_NAME);
    const page = await findEnabledPage(c.env, slug);
    if (!page) return hiddenMeta(c.env.SITE_NAME);
    const status = await getPublicStatus(c.env, now, {
      kind: "page",
      pageId: page.id,
      title: page.title,
      description: page.description,
      customDomain: false,
    });
    return describe(status, null);
  }),
);

publicHtml.get("/robots.txt", async (c) => {
  const url = new URL(c.req.url);
  const lines = ["User-agent: *", "Allow: /", "Disallow: /api/"];
  if (await isRootIndexable(c.env, url.hostname)) lines.push("", `Sitemap: ${url.origin}/sitemap.xml`);
  return c.text(`${lines.join("\n")}\n`, 200, { "Cache-Control": "public, max-age=300" });
});

publicHtml.get("/sitemap.xml", async (c) => {
  const url = new URL(c.req.url);
  if (!(await isRootIndexable(c.env, url.hostname))) return c.text("Not found.", 404);
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>${escapeHtml(`${url.origin}/`)}</loc><changefreq>always</changefreq></url>
</urlset>
`;
  return c.body(xml, 200, { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "public, max-age=300" });
});

/** Whether `/` on this hostname is a page meant for search engines. Mirrors the `/` route without loading status. */
async function isRootIndexable(env: Env, hostname: string): Promise<boolean> {
  const domainPage = await findPageByDomain(env, hostname);
  return domainPage ? domainPage.enabled === 1 : hasHomepageMonitors(env);
}

async function renderPage(
  c: HtmlContext,
  resolve: (url: URL, now: number) => Promise<PageMeta>,
): Promise<Response> {
  const url = new URL(c.req.url);
  const template = await c.env.ASSETS.fetch(new Request(new URL("/", url)));
  if (!template.ok) return template;
  const templateHtml = await template.text();

  // Keyed by the template's contents, so a deploy never serves HTML that names old asset files.
  const cacheKey = new Request(`${url.origin}${url.pathname}?template=${await sha256(templateHtml)}`);
  const cache = await caches.open("public-html");
  const cached = await cache.match(cacheKey);
  if (cached) return forBrowser(cached);

  let meta: PageMeta;
  try {
    meta = await resolve(url, Math.floor(Date.now() / 1000));
  } catch (error) {
    // The status page must load even when D1 is failing, which is when people need it most. The
    // plain template is what was served before this file existed: the app loads and reports the
    // data error itself. It is not cached, and not marked noindex, so a crawler visiting
    // mid-incident cannot drop the page from search.
    log.error("page_html_failed", { path: url.pathname, error: errorMessage(error) });
    return forBrowser(htmlResponse(templateHtml));
  }

  const html = await rewrite(templateHtml, meta).text();
  const response = htmlResponse(html);
  if (!meta.canonical) response.headers.set("X-Robots-Tag", "noindex, nofollow");
  const stored = new Response(html, response);
  stored.headers.set("Cache-Control", `public, max-age=${EDGE_CACHE_SECONDS}`);
  c.executionCtx.waitUntil(cache.put(cacheKey, stored));
  return forBrowser(response);
}

function htmlResponse(html: string): Response {
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Browsers always revalidate, as they did for the static file: the HTML names hashed asset files that change on deploy. */
function forBrowser(response: Response): Response {
  const copy = new Response(response.body, response);
  copy.headers.set("Cache-Control", "public, max-age=0, must-revalidate");
  return copy;
}

function rewrite(template: string, meta: PageMeta): Response {
  const snapshot = meta.status ? statusSnapshot(meta.status) : null;
  return new HTMLRewriter()
    .on("title", { element: (element) => { element.setInnerContent(meta.title); } })
    .on('meta[name="description"]', { element: (element) => { element.setAttribute("content", meta.description); } })
    .on("head", { element: (element) => { element.append(headTags(meta), { html: true }); } })
    .on("div#root", { element: (element) => { if (snapshot) element.setInnerContent(snapshot, { html: true }); } })
    .transform(htmlResponse(template));
}

function headTags(meta: PageMeta): string {
  const tags = [
    `<meta name="robots" content="${meta.canonical ? "index, follow, max-snippet:-1" : "noindex, nofollow"}">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:title" content="${escapeHtml(meta.title)}">`,
    `<meta property="og:description" content="${escapeHtml(meta.description)}">`,
    `<meta name="twitter:card" content="summary">`,
  ];
  if (meta.canonical) {
    tags.push(`<link rel="canonical" href="${escapeHtml(meta.canonical)}">`, `<meta property="og:url" content="${escapeHtml(meta.canonical)}">`);
  }
  return tags.map((tag) => `\n    ${tag}`).join("") + "\n  ";
}

function describe(status: PublicStatusResponse, canonical: string | null): PageMeta {
  const count = status.monitors.length;
  const summary = status.description
    ?? `Live status and 30-day uptime for ${status.siteName}, with ${count} service${count === 1 ? "" : "s"} monitored.`;
  return {
    title: statusPageTitle(status.siteName),
    description: truncate(`${overallMessage(status.overallStatus)}. ${summary}`, DESCRIPTION_LIMIT),
    canonical,
    status,
  };
}

function hiddenMeta(siteName: string): PageMeta {
  return { title: siteName, description: "Status pages are shared privately.", canonical: null, status: null };
}

/** The same facts the React page shows first, as plain HTML for clients that don't run JavaScript. */
function statusSnapshot(status: PublicStatusResponse): string {
  const count = status.monitors.length;
  const updated = new Date(status.generatedAt * 1000).toISOString();
  const monitors = status.monitors.map((monitor) => `
        <article class="monitor-card">
          <h2>${escapeHtml(monitor.name)}</h2>
          <p>${escapeHtml(safeHost(monitor.url))}</p>
          <p>${escapeHtml(statusLabel(monitor.status))} · ${escapeHtml(formatUptime(monitor.uptime30d))} 30-day uptime</p>
        </article>`).join("");
  return `
      <main class="shell">
        <section class="hero">
          <p class="eyebrow">System status</p>
          <h1>${escapeHtml(overallMessage(status.overallStatus))}</h1>
          ${status.description ? `<p class="hero-copy hero-description">${escapeHtml(status.description)}</p>` : ""}
          <p class="hero-copy">${count} service${count === 1 ? "" : "s"} monitored from Cloudflare's network.</p>
        </section>
        <section class="monitor-list" aria-label="Monitored services">${monitors}
        </section>
        <p class="hero-copy">Updated <time datetime="${updated}">${updated.replace("T", " ").slice(0, 16)} UTC</time></p>
      </main>
    `;
}

function truncate(value: string, limit: number): string {
  if (value.length <= limit) return value;
  const cut = value.slice(0, limit - 1);
  return `${cut.slice(0, cut.lastIndexOf(" ") > limit * 0.6 ? cut.lastIndexOf(" ") : cut.length).trimEnd()}…`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
