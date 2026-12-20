// Warcraft Logs import: the browser asks our server for small event pages (the
// Cloudflare Worker can only make 50 requests per call), builds the report here,
// then sends the parsed log to /api/v1/raidlogs/logs/upload-parsed.
import { buildReportFromWcl } from "./wclBuild.js";
import { buildChronicleFromWcl } from "./wclToChronicle";
import { LogUploadError, newLogId, uploadParsedChronicle } from "./uploadInBrowser";

const WCL_DATA_TYPES = ["DamageDone", "DamageTaken", "Healing", "Casts", "Deaths", "DeathsEnemies"];

/** Pull the report code out of a pasted Warcraft Logs link (or a bare code). */
export function extractWclCode(input: string): string | null {
  const raw = String(input || "").trim();
  if (!raw) return null;
  const urlMatch = raw.match(/warcraftlogs\.com\/reports\/([A-Za-z0-9]{8,24})/i);
  if (urlMatch) return urlMatch[1];
  return /^[A-Za-z0-9]{8,24}$/.test(raw) ? raw : null;
}

async function postJson<T>(url: string, body: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    throw new LogUploadError("Could not reach the server.", "network", "Check your connection, then try again.");
  }
  if (!res.ok) {
    let message = `Request failed (${res.status}).`;
    try {
      const data = await res.json();
      if (data && typeof data.error === "string") message = data.error;
      else if (data && typeof data.message === "string") message = data.message;
    } catch {
      /* keep the generic message */
    }
    if (res.status === 503) message = "Warcraft Logs import is not turned on for this site yet.";
    throw new LogUploadError(message, "wcl");
  }
  return (await res.json()) as T;
}

export async function importWclReport(
  codeInput: string,
  opts: { unlisted: boolean; onProgress?: (text: string) => void },
): Promise<{ log_id: string }> {
  const raw = String(codeInput || "").trim();
  const code = extractWclCode(raw) || raw;
  if (!code) {
    throw new LogUploadError("Paste a Warcraft Logs report link or code, for example forever.warcraftlogs.com/reports/AbCd1234.");
  }
  opts.onProgress?.("Reading the report from Warcraft Logs...");
  const meta = await postJson<{ report: Record<string, any> }>("/api/wcl/import/meta", { code });
  const report = meta?.report;
  if (!report) throw new LogUploadError("No public Warcraft Logs report was found with that code.");

  const allFights: any[] = (report.fights || []).filter((f: any) => f && f.endTime - f.startTime >= 1000);
  let fights: any[] = allFights.filter((f: any) => Number(f.encounterID) > 0);
  if (!fights.length) {
    fights = [...allFights].sort((a, b) => b.endTime - b.startTime - (a.endTime - a.startTime)).slice(0, 8);
  }
  fights = fights.slice(0, 24).sort((a, b) => a.startTime - b.startTime);
  if (!fights.length) throw new LogUploadError("This Warcraft Logs report has no fights to import.");

  const reportEnd = Math.max(Number(report.endTime) || 0, ...fights.map((f: any) => Number(f.endTime) || 0)) + 1000;
  const eventsByFight: Record<string, Record<string, any[]>> = {};
  for (let fi = 0; fi < fights.length; fi++) {
    const fight = fights[fi];
    eventsByFight[fight.id] = {};
    for (const dataType of WCL_DATA_TYPES) {
      opts.onProgress?.(`Reading pull ${fi + 1} of ${fights.length} from Warcraft Logs...`);
      const events: any[] = [];
      let start = Number(fight.startTime) || 0;
      for (let guard = 0; guard < 500; guard++) {
        const page = await postJson<{ events: any[]; next: number | null }>("/api/wcl/import/events", {
          code,
          fightID: fight.id,
          dataType,
          startTime: start,
          endTime: reportEnd,
        });
        if (Array.isArray(page.events)) for (const ev of page.events) events.push(ev);
        const next = Number(page.next);
        if (page.next == null || !Number.isFinite(next) || next <= start) break;
        start = next;
      }
      eventsByFight[fight.id][dataType] = events;
    }
  }

  opts.onProgress?.("Building the fights and replay...");
  const legacy = buildReportFromWcl({ code, report, eventsByFight });
  if (!legacy || !Array.isArray(legacy.fights) || !legacy.fights.length) {
    throw new LogUploadError("This Warcraft Logs report has no fights to import.");
  }
  const id = newLogId();
  const { instance, streams } = await buildChronicleFromWcl(legacy, id);
  instance.versions = { ...(instance.versions || {}), build: "Warcraft Logs" };
  opts.onProgress?.("Uploading the report...");
  await uploadParsedChronicle(id, instance, streams, { unlisted: opts.unlisted });
  return { log_id: id };
}
