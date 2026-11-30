/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:workers";
import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "./api";
import type { AdminMonitor, PublicStatusResponse, StatusPage, StatusPageInput } from "../shared/types";

const testEnv = env as Env & { TEST_MIGRATIONS: D1Migration[] };
const adminHeaders = { Authorization: "Bearer test-admin-token", "Content-Type": "application/json" };
const hour = Math.floor(Date.now() / 3_600_000) * 3600;

function call(path: string, init: RequestInit = {}): Promise<Response> {
  return Promise.resolve(app.request(path, init, testEnv));
}

async function admin<T>(path: string, method: string, body?: unknown): Promise<{ status: number; body: T }> {
  const response = await call(path, { method, headers: adminHeaders, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: response.status === 204 ? (null as T) : await response.json() as T };
}

async function createMonitor(name: string, showOnHomepage: boolean): Promise<AdminMonitor> {
  const { body } = await admin<{ monitor: AdminMonitor }>("/api/admin/monitors", "POST", {
    name, url: `https://${name.toLowerCase()}.example.com/health`, showOnHomepage,
  });
  return body.monitor;
}

async function setHomepage(homepageShowAll: boolean): Promise<void> {
  expect((await admin("/api/admin/settings", "PUT", { homepageShowAll })).status).toBe(200);
}

async function publicStatus(path = "/api/status"): Promise<PublicStatusResponse> {
  const response = await call(path);
  expect(response.status).toBe(200);
  return response.json();
}

function pageInput(overrides: Partial<StatusPageInput> = {}): StatusPageInput {
  return { slug: "acme-x7k2p9qa", domain: null, title: "Acme services", description: "For Acme", enabled: true, monitors: [], ...overrides };
}

let billing: AdminMonitor;
let internal: AdminMonitor;

beforeAll(async () => { await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS); });
beforeEach(async () => {
  await testEnv.DB.batch([
    testEnv.DB.prepare("DELETE FROM status_pages"),
    testEnv.DB.prepare("DELETE FROM monitors"),
  ]);
  await setHomepage(true);
  billing = await createMonitor("Billing", true);
  internal = await createMonitor("Internal", false);
});

afterEach(() => vi.restoreAllMocks());

describe("request logging", () => {
  it("logs only requests that did not succeed", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await call("/api/status");
    expect(warn).not.toHaveBeenCalled();
    await call("/api/missing");
    expect(warn.mock.calls.map(([line]) => JSON.parse(line as string))).toEqual([
      expect.objectContaining({ message: "api_request_failed", method: "GET", path: "/api/missing", status: 404 }),
    ]);
  });
});

describe("homepage visibility", () => {
  it("lists only monitors marked for the homepage, and new monitors default to hidden", async () => {
    const created = await createMonitor("Default", false);
    expect(created.showOnHomepage).toBe(false);
    const status = await publicStatus();
    expect(status.listed).toBe(true);
    expect(status.monitors.map((monitor) => monitor.name)).toEqual(["Billing"]);
    expect((await call(`/api/status/monitors/${internal.id}/checks?hour=${hour}`)).status).toBe(404);
    expect((await call(`/api/status/monitors/${billing.id}/checks?hour=${hour}`)).status).toBe(200);
  });

  it("hides every monitor and its details when the homepage toggle is off", async () => {
    await setHomepage(false);
    const status = await publicStatus();
    expect(status).toMatchObject({ listed: false, monitors: [] });
    expect((await call(`/api/status/monitors/${billing.id}/checks?hour=${hour}`)).status).toBe(404);
  });
});

describe("status pages", () => {
  it("shows only the page's monitors under their display names", async () => {
    const { status, body } = await admin<{ page: StatusPage }>("/api/admin/pages", "POST", pageInput({
      monitors: [{ monitorId: internal.id, displayName: "Payments" }],
    }));
    expect(status).toBe(201);
    expect(body.page.monitors).toEqual([{ monitorId: internal.id, displayName: "Payments" }]);

    const response = await call("/api/pages/acme-x7k2p9qa");
    expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    const page = await response.json() as PublicStatusResponse;
    expect(page).toMatchObject({ siteName: "Acme services", description: "For Acme", listed: true });
    expect(page.monitors.map((monitor) => monitor.name)).toEqual(["Payments"]);
    expect(JSON.stringify(page)).not.toContain("Billing");

    const details = await call(`/api/pages/acme-x7k2p9qa/monitors/${internal.id}/checks?hour=${hour}`);
    expect(await details.json()).toMatchObject({ monitorName: "Payments" });
    expect((await call(`/api/pages/acme-x7k2p9qa/monitors/${billing.id}/checks?hour=${hour}`)).status).toBe(404);
  });

  it("stops serving disabled pages and old links", async () => {
    const { body } = await admin<{ page: StatusPage }>("/api/admin/pages", "POST", pageInput({ monitors: [{ monitorId: billing.id, displayName: null }] }));
    await admin(`/api/admin/pages/${body.page.id}`, "PUT", pageInput({ slug: "acme-newlink1", monitors: body.page.monitors }));
    expect((await call("/api/pages/acme-x7k2p9qa")).status).toBe(404);
    expect((await call("/api/pages/acme-newlink1")).status).toBe(200);

    await admin(`/api/admin/pages/${body.page.id}`, "PUT", pageInput({ slug: "acme-newlink1", enabled: false, monitors: body.page.monitors }));
    expect((await call("/api/pages/acme-newlink1")).status).toBe(404);
    expect((await call(`/api/pages/acme-newlink1/monitors/${billing.id}/checks?hour=${hour}`)).status).toBe(404);
  });

  it("validates links and monitors", async () => {
    await admin("/api/admin/pages", "POST", pageInput());
    expect((await admin("/api/admin/pages", "POST", pageInput())).status).toBe(409);
    for (const slug of ["ab", "Has Space", "-acme", "acme--x", "admin"]) {
      expect((await admin("/api/admin/pages", "POST", pageInput({ slug }))).status).toBe(400);
    }
    expect((await admin("/api/admin/pages", "POST", pageInput({ slug: "other-page", monitors: [{ monitorId: "missing", displayName: null }] }))).status).toBe(400);
    expect((await call("/api/admin/pages")).status).toBe(401);
  });

  it("reports page counts and removes deleted monitors from pages", async () => {
    await admin("/api/admin/pages", "POST", pageInput({ monitors: [{ monitorId: billing.id, displayName: null }, { monitorId: internal.id, displayName: null }] }));
    const { body } = await admin<{ monitors: AdminMonitor[] }>("/api/admin/monitors", "GET");
    expect(body.monitors.map((monitor) => monitor.pageCount)).toEqual([1, 1]);

    await admin(`/api/admin/monitors/${internal.id}`, "DELETE");
    const page = await publicStatus("/api/pages/acme-x7k2p9qa");
    expect(page.monitors.map((monitor) => monitor.name)).toEqual(["Billing"]);
  });
});

describe("status page domains", () => {
  const domain = "status.acme.test";
  const onDomain = (path: string, init: RequestInit = {}) => call(`https://${domain}${path}`, init);

  async function createDomainPage(overrides: Partial<StatusPageInput> = {}): Promise<StatusPage> {
    const { status, body } = await admin<{ page: StatusPage }>("/api/admin/pages", "POST", pageInput({
      domain, monitors: [{ monitorId: internal.id, displayName: "Payments" }], ...overrides,
    }));
    expect(status).toBe(201);
    return body.page;
  }

  it("serves the mapped page as the root status of its domain", async () => {
    const page = await createDomainPage({ domain: "https://Status.Acme.test./" });
    expect(page.domain).toBe(domain);

    const response = await onDomain("/api/status");
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Robots-Tag")).toBeNull();
    const status = await response.json() as PublicStatusResponse;
    expect(status).toMatchObject({ siteName: "Acme services", customDomain: true });
    expect(status.monitors.map((monitor) => monitor.name)).toEqual(["Payments"]);

    expect(await (await onDomain(`/api/status/monitors/${internal.id}/checks?hour=${hour}`)).json()).toMatchObject({ monitorName: "Payments" });
    expect((await onDomain(`/api/status/monitors/${billing.id}/checks?hour=${hour}`)).status).toBe(404);

    // The page's link and the homepage keep working on the main address.
    expect((await publicStatus("/api/pages/acme-x7k2p9qa")).customDomain).toBe(false);
    expect((await publicStatus()).monitors.map((monitor) => monitor.name)).toEqual(["Billing"]);
  });

  it("exposes nothing else on a mapped domain", async () => {
    await createDomainPage();
    await admin("/api/admin/pages", "POST", pageInput({ slug: "other-page1", monitors: [{ monitorId: billing.id, displayName: null }] }));
    expect((await onDomain("/api/pages/other-page1")).status).toBe(404);
    expect((await onDomain("/api/admin/pages", { headers: adminHeaders })).status).toBe(404);
    expect((await onDomain("/api/admin/monitors", { headers: adminHeaders })).status).toBe(404);
  });

  it("does not fall back to the homepage when the page is disabled or unmapped", async () => {
    const page = await createDomainPage();
    await admin(`/api/admin/pages/${page.id}`, "PUT", pageInput({ domain, enabled: false, monitors: page.monitors }));
    expect((await onDomain("/api/status")).status).toBe(404);
    expect((await onDomain(`/api/status/monitors/${internal.id}/checks?hour=${hour}`)).status).toBe(404);

    await admin(`/api/admin/pages/${page.id}`, "PUT", pageInput({ domain: null, monitors: page.monitors }));
    // Unmapped hostnames behave like any other address of this Worker.
    expect((await onDomain("/api/status")).status).toBe(200);
    expect((await call("/api/pages/acme-x7k2p9qa")).status).toBe(200);
  });

  it("skips the page lookup on the main address once mapped domains are cached", async () => {
    await createDomainPage();
    await call("/api/status");
    const prepare = vi.spyOn(testEnv.DB, "prepare");
    await call("/api/status");
    expect(prepare.mock.calls.some(([sql]) => sql.includes("status_pages"))).toBe(false);
  });

  it("confirms cached domains against D1, so removed mappings stop at once", async () => {
    await createDomainPage();
    expect((await onDomain("/api/status")).status).toBe(200);
    // Bypass the API so the per-isolate cache still lists the domain.
    await testEnv.DB.prepare("UPDATE status_pages SET domain = NULL").run();
    expect((await publicStatus(`https://${domain}/api/status`)).customDomain).toBe(false);
  });

  it("validates domains", async () => {
    await createDomainPage();
    expect((await admin("/api/admin/pages", "POST", pageInput({ slug: "other-page1", domain }))).status).toBe(409);
    for (const bad of ["localhost", "status.acme.test:8443", "-bad.example.com", "a..b.com", "status.x.workers.dev"]) {
      expect((await admin("/api/admin/pages", "POST", pageInput({ slug: "other-page1", domain: bad }))).status).toBe(400);
    }
    // Mapping the address you manage from would lock the admin area out of it.
    const self = await call("https://admin.example.com/api/admin/pages", {
      method: "POST", headers: adminHeaders, body: JSON.stringify(pageInput({ slug: "other-page1", domain: "admin.example.com" })),
    });
    expect(self.status).toBe(400);
  });
});
