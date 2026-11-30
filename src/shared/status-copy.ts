import type { MonitorStatus } from "./types";

// Status wording shared by the React page and the Worker's server-rendered HTML, so both say the same thing.

export function overallMessage(status?: MonitorStatus): string {
  if (status === "up") return "All systems operational";
  if (status === "down") return "Some systems are unavailable";
  if (status === "verifying" || status === "recovering") return "We’re verifying service health";
  if (status === "paused") return "Monitoring is paused";
  return "Waiting for first checks";
}

/** Browser and search title for a status page, e.g. "Tripiton status". */
export function statusPageTitle(siteName: string): string {
  return /\bstatus$/i.test(siteName.trim()) ? siteName : `${siteName} status`;
}

export function statusLabel(status: MonitorStatus): string {
  return status.charAt(0).toUpperCase() + status.slice(1);
}

export function formatUptime(value: number | null): string {
  return value === null ? "—" : `${value.toFixed(value >= 99 ? 3 : 2)}%`;
}

export function safeHost(value: string): string {
  try {
    return new URL(value).host;
  } catch {
    return value;
  }
}
