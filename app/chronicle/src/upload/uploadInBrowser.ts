// Parses a combat log in the browser and sends the parsed log to the server.
// The server (Cloudflare Worker) only has 128 MB of memory, so it cannot unpack
// or parse big logs. The browser has enough memory for a full raid log.

export interface ParsedStream {
  type: string;
  bytes: Uint8Array;
}

export interface ParsedLog {
  id: string;
  instance: Record<string, unknown>;
  streams: ParsedStream[];
}

export interface UploadedLog {
  log_id: string;
  cleanup?: boolean;
}

export class LogUploadError extends Error {
  code?: string;
  callToAction?: string;

  constructor(message: string, code?: string, callToAction?: string) {
    super(message);
    this.name = "LogUploadError";
    this.code = code;
    this.callToAction = callToAction;
  }
}

const STAGE_TEXT: Record<string, string> = {
  reading: "Reading the log...",
  parsing: "Reading the fights...",
  compressing: "Preparing the replay data...",
  uploading: "Uploading...",
};

export function stageLabel(stage: string): string {
  return STAGE_TEXT[stage] || "Working...";
}

/** 12 random hex characters, the same log id shape the server makes. */
export function newLogId(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let s = "";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s;
}

export async function parseLogInBrowser(
  file: File,
  opts: { id?: string; onProgress?: (percent: number, stage: string) => void } = {},
): Promise<ParsedLog> {
  const id = opts.id || newLogId();
  return new Promise<ParsedLog>((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(new URL("./parseWorker.ts", import.meta.url), { type: "module" });
    } catch {
      reject(
        new LogUploadError(
          "This browser cannot read big logs.",
          "worker",
          "Use a newer browser, or split the log into smaller files and upload them one by one.",
        ),
      );
      return;
    }
    let finished = false;
    const finish = () => {
      finished = true;
      try {
        worker.terminate();
      } catch {
        /* ignore */
      }
    };
    worker.onmessage = (event: MessageEvent) => {
      const msg = event.data || {};
      if (msg.id !== id) return;
      if (msg.type === "progress") {
        opts.onProgress?.(Number(msg.percent) || 0, String(msg.stage || ""));
        return;
      }
      if (msg.type === "error") {
        finish();
        reject(
          new LogUploadError(
            msg.message || "Could not read this combat log.",
            msg.code,
            msg.callToAction || "Check that it is a WoW Forever combat log and try again.",
          ),
        );
        return;
      }
      if (msg.type === "done") {
        finish();
        resolve({ id, instance: msg.instance, streams: msg.streams });
      }
    };
    worker.onerror = () => {
      if (finished) return;
      finish();
      reject(
        new LogUploadError(
          "Could not read this combat log in the browser.",
          "parse",
          "Close other tabs to free memory, or split the log into smaller files and upload them one by one.",
        ),
      );
    };
    worker.postMessage({ id, file });
  });
}

/** Largest single piece of the split upload. */
const MAX_PART_BYTES = 90 * 1024 * 1024;

async function requestJson<T>(url: string, init: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch {
    throw new LogUploadError("Upload failed - network error.", "network", "Check your connection, then try the upload again.");
  }
  let data: Record<string, unknown> | null = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  const d = data as { message?: string; error?: string; call_to_action?: string } | null;
  if (!res.ok) {
    throw new LogUploadError(
      d?.message || d?.error || `Upload failed (${res.status}).`,
      "server",
      d?.call_to_action || "Try the upload again in a moment.",
    );
  }
  return data as T;
}

/**
 * Sends a parsed log in pieces: first the instance JSON, then each event stream
 * on its own request, then a finish call that links every piece into one log.
 * This keeps each request small, so a 200 MB log uploads safely.
 */
export async function uploadParsedChronicle(
  id: string,
  instance: Record<string, unknown> | object,
  streams: ParsedStream[],
  opts: { unlisted: boolean; fileName?: string; onProgress?: (percent: number, stage: string) => void } = { unlisted: false },
): Promise<UploadedLog> {
  let total = 0;
  for (const s of streams) {
    if (s.bytes.byteLength > MAX_PART_BYTES) {
      throw new LogUploadError(
        "Part of this log is too large to upload.",
        "too_large",
        "Split the log into smaller files and upload them one by one.",
      );
    }
    total += s.bytes.byteLength;
  }
  const unlisted = opts.unlisted ? "true" : "false";
  opts.onProgress?.(76, "uploading");
  const init = await requestJson<{ log_id?: string }>(`/api/v1/raidlogs/logs/upload-parsed/init?unlisted=${unlisted}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ instance, file_name: opts.fileName || undefined }),
  });
  const logId = String(init?.log_id || id);
  let sent = 0;
  for (const s of streams) {
    await requestJson(`/api/v1/raidlogs/logs/upload-parsed/stream?log_id=${encodeURIComponent(logId)}&type=${encodeURIComponent(s.type)}`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: new Blob([s.bytes as BlobPart], { type: "application/octet-stream" }),
    });
    sent += s.bytes.byteLength;
    const pct = total > 0 ? 76 + Math.round((sent / total) * 22) : 98;
    opts.onProgress?.(pct, "uploading");
  }
  const done = await requestJson<{ log_id?: string; cleanup?: boolean }>(`/api/v1/raidlogs/logs/upload-parsed/finish?log_id=${encodeURIComponent(logId)}`, {
    method: "POST",
  });
  opts.onProgress?.(100, "uploading");
  return { log_id: String(done?.log_id || logId), cleanup: done?.cleanup };
}

/** Parse the file in a Web Worker, then upload the parsed log and event streams. */
export async function uploadLogInBrowser(
  file: File,
  opts: { unlisted: boolean; onProgress?: (percent: number, stage: string) => void },
): Promise<UploadedLog> {
  opts.onProgress?.(1, "reading");
  const parsed = await parseLogInBrowser(file, { onProgress: opts.onProgress });
  return uploadParsedChronicle(parsed.id, parsed.instance, parsed.streams, {
    unlisted: opts.unlisted,
    fileName: file.name || "WoWCombatLog.txt",
    onProgress: opts.onProgress,
  });
}
