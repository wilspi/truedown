/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:workers";
import { applyD1Migrations, createExecutionContext, waitOnExecutionContext, type D1Migration } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "./api";
import type { AdminMonitor, StatusPage, StatusPageInput } from "../shared/types";

const testEnv = env as Env & { TEST_MIGRATIONS: D1Migration[] };
const adminHeaders = { Authorization: "Bearer test-admin-token", "Content-Type": "application/json" };
const template = (build: string) => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="description" content="A minimal, self-hosted uptime monitor." />
    <title>TrueDown</title>
  </head>
  <body>
    <div id="root"></div>
    <!-- build ${build} -->
  </body>
</html>`;

// Edge-cached HTML is keyed to the template's contents, so changing the build marker acts like a
// deploy: each test starts with a fresh cache, and a test can bump it to see new HTML.
let build = "";
const pageEnv: Env = {
  ...testEnv,
  ASSETS: { fetch: async () => new Response(template(build), { headers: { "Content-Type": "text/html" } }) } as unknown as Fetcher,
};

async function get(url: string): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await app.request(url, {}, pageEnv, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

async function admin<T>(path: string, method: string, body?: unknown): Promise<T> {
  const response = await app.request(path, { method, headers: adminHeaders, body: body === undefined ? undefined : JSON.stringify(body) }, testEnv);
  expect(response.ok).toBe(true);
  return response.json() as Promise<T>;
}

function pageInput(overrides: Partial<StatusPageInput> = {}): StatusPageInput {
  return { slug: "acme-x7k2p9qa", domain: null, title: "Acme services", description: null, enabled: true, monitors: [], ...overrides };
}

function title(html: string): string | undefined {
  return html.match(/<title>(.*?)<\/title>/)?.[1];
}

let billing: AdminMonitor;
let internal: AdminMonitor;

beforeAll(async () => { await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS); });
afterEach(() => vi.restoreAllMocks());
beforeEach(async () => {
  build = crypto.randomUUID();
  await testEnv.DB.batch([testEnv.DB.prepare("DELETE FROM status_pages"), testEnv.DB.prepare("DELETE FROM monitors")]);
  await admin("/api/admin/settings", "PUT", { homepageShowAll: true });
  billing = (await admin<{ monitor: AdminMonitor }>("/api/admin/monitors", "POST", { name: "Billing", url: "https://billing.example.com/health", showOnHomepage: true })).monitor;
  internal = (await admin<{ monitor: AdminMonitor }>("/api/admin/monitors", "POST", { name: "Internal", url: "https://internal.example.com/health", showOnHomepage: false })).monitor;
});

describe("page HTML", () => {
  it("describes a page on its own domain for search engines and link previews", async () => {
    await admin<{ page: StatusPage }>("/api/admin/pages", "POST", pageInput({
      domain: "status.acme.test", monitors: [{ monitorId: internal.id, displayName: "Payments" }],
    }));
    const response = await get("https://status.acme.test/");
    const html = await response.text();

    expect(response.headers.get("X-Robots-Tag")).toBeNull();
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=0, must-revalidate");
    expect(title(html)).toBe("Acme services status");
    expect(html).toContain('<link rel="canonical" href="https://status.acme.test/">');
    expect(html).toContain('<meta name="robots" content="index, follow, max-snippet:-1">');
    expect(html).toContain('<meta name="description" content="Waiting for first checks. Live status and 30-day uptime for Acme services, with 1 service monitored."');
    // The summary inside #root carries the page's display names and nothing from other monitors.
    expect(html).toContain("<h2>Payments</h2>");
    expect(html).toContain("internal.example.com");
    expect(html).not.toContain("Billing");
  });

  it("never indexes page links, while still naming them for link previews", async () => {
    await admin("/api/admin/pages", "POST", pageInput({ monitors: [{ monitorId: billing.id, displayName: null }] }));
    const response = await get("https://monitor.example.com/s/acme-x7k2p9qa");
    const html = await response.text();
    expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    expect(html).toContain('<meta name="robots" content="noindex, nofollow">');
    expect(html).not.toContain('rel="canonical"');
    expect(title(html)).toBe("Acme services status");

    // The React app accepts a trailing slash, so the HTML must too.
    expect(title(await (await get("https://monitor.example.com/s/ACME-x7k2p9qa/")).text())).toBe("Acme services status");

    const missing = await get("https://monitor.example.com/s/no-such-page");
    expect(missing.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    expect(await missing.text()).not.toContain("<main");
  });

  it("hides disabled domain pages and other pages' links on a mapped domain", async () => {
    const { page } = await admin<{ page: StatusPage }>("/api/admin/pages", "POST", pageInput({
      domain: "status.acme.test", monitors: [{ monitorId: internal.id, displayName: null }],
    }));
    await admin("/api/admin/pages", "POST", pageInput({ slug: "other-page1", monitors: [{ monitorId: billing.id, displayName: null }] }));
    const other = await get("https://status.acme.test/s/other-page1");
    expect(other.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    expect(await other.text()).not.toContain("Billing");

    await admin(`/api/admin/pages/${page.id}`, "PUT", pageInput({ domain: "status.acme.test", enabled: false, monitors: page.monitors }));
    build = crypto.randomUUID();
    const disabled = await get("https://status.acme.test/");
    const html = await disabled.text();
    expect(disabled.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    expect(html).not.toContain("Internal");
    expect(html).not.toContain("Billing");
  });

  it("indexes the homepage only while it lists monitors", async () => {
    const listed = await (await get("https://monitor.example.com/")).text();
    expect(title(listed)).toBe("TrueDown Test status");
    expect(listed).toContain("<h2>Billing</h2>");
    expect(listed).not.toContain("Internal");

    await admin("/api/admin/settings", "PUT", { homepageShowAll: false });
    build = crypto.randomUUID();
    const hidden = await get("https://monitor.example.com/");
    const html = await hidden.text();
    expect(hidden.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    expect(title(html)).toBe("TrueDown Test");
    expect(html).not.toContain("Billing");
  });

  it("escapes page text", async () => {
    await admin("/api/admin/pages", "POST", pageInput({
      domain: "status.acme.test", title: `Acme <script>alert("x")</script>`, description: `"Quoted" & <b>bold</b>`,
    }));
    const html = await (await get("https://status.acme.test/")).text();
    // Text content is fully escaped; attribute values only need their quotes escaped to stay inert.
    expect(html).not.toContain("<script>alert");
    expect(html).toContain("<title>Acme &lt;script&gt;");
    expect(html).toContain('<p class="hero-copy hero-description">&quot;Quoted&quot; &amp; &lt;b&gt;bold&lt;/b&gt;</p>');
    expect(html).toContain('content="Waiting for first checks. &quot;Quoted&quot;');
  });

  it("serves cached HTML until the template changes", async () => {
    const { page } = await admin<{ page: StatusPage }>("/api/admin/pages", "POST", pageInput({ domain: "status.acme.test" }));
    expect(title(await (await get("https://status.acme.test/")).text())).toBe("Acme services status");
    await admin(`/api/admin/pages/${page.id}`, "PUT", pageInput({ domain: "status.acme.test", title: "Renamed" }));
    expect(title(await (await get("https://status.acme.test/")).text())).toBe("Acme services status");
    build = crypto.randomUUID();
    expect(title(await (await get("https://status.acme.test/")).text())).toBe("Renamed status");
  });
});

describe("page HTML when D1 fails", () => {
  it("serves the plain app so the status page still loads, without caching or noindexing it", async () => {
    await admin("/api/admin/pages", "POST", pageInput({ domain: "status.acme.test" }));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const prepare = vi.spyOn(testEnv.DB, "prepare").mockImplementation(() => { throw new Error("D1 unavailable"); });

    const failed = await get("https://status.acme.test/");
    expect(failed.status).toBe(200);
    expect(failed.headers.get("X-Robots-Tag")).toBeNull();
    expect(title(await failed.text())).toBe("TrueDown");
    expect(error.mock.calls.map(([line]) => JSON.parse(line as string))).toContainEqual(
      expect.objectContaining({ message: "page_html_failed", path: "/", error: "D1 unavailable" }),
    );

    // Once D1 recovers, the next request gets the full page rather than a cached fallback.
    prepare.mockRestore();
    expect(title(await (await get("https://status.acme.test/")).text())).toBe("Acme services status");
  });
});

describe("robots.txt and sitemap.xml", () => {
  it("lists a sitemap only where the root page is indexable", async () => {
    await admin("/api/admin/pages", "POST", pageInput({ domain: "status.acme.test" }));
    const robots = await (await get("https://status.acme.test/robots.txt")).text();
    expect(robots).toContain("Disallow: /api/");
    expect(robots).toContain("Sitemap: https://status.acme.test/sitemap.xml");
    expect(await (await get("https://status.acme.test/sitemap.xml")).text()).toContain("<loc>https://status.acme.test/</loc>");

    await admin("/api/admin/settings", "PUT", { homepageShowAll: false });
    expect(await (await get("https://monitor.example.com/robots.txt")).text()).not.toContain("Sitemap:");
    expect((await get("https://monitor.example.com/sitemap.xml")).status).toBe(404);
  });
});
