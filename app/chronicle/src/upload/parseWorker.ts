// Reads a combat log in a Web Worker. Big logs (for example a 165 MB
// WoWCombatLog.txt) cannot be parsed on the Cloudflare Worker: it has only
// 128 MB of memory. The browser has enough memory, so the parser runs here and
// the server only stores the result.
import parseLog from "../../../../worker/parse.js";
import { gunzipBytes, gzipBytes } from "../../../../worker/cproto.js";

interface ParseRequest {
  id: string;
  file: File;
}

const ctx = self as unknown as Worker;

function post(type: string, payload: Record<string, unknown> = {}) {
  ctx.postMessage({ type, ...payload });
}

ctx.onmessage = async (event: MessageEvent<ParseRequest>) => {
  const { id, file } = event.data || ({} as ParseRequest);
  if (!id || !file) return;
  try {
    post("progress", { id, stage: "reading", percent: 3 });
    let bytes = new Uint8Array(await file.arrayBuffer());
    const looksGzip = bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
    if (looksGzip || String(file.name || "").toLowerCase().endsWith(".gz")) {
      try {
        bytes = await gunzipBytes(bytes);
      } catch {
        post("error", {
          id,
          code: "broken",
          message: "The compressed log file is broken.",
          callToAction: "Compress the file again, or pick the original .txt file.",
        });
        return;
      }
    }
    post("progress", { id, stage: "parsing", percent: 12 });
    let text = new TextDecoder("utf-8").decode(bytes);
    bytes = new Uint8Array(0);
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    if (!text.trim()) {
      post("error", { id, code: "empty", message: "The file is empty.", callToAction: "Pick a combat log with fights in it." });
      return;
    }
    const report = parseLog(text, { instanceId: id });
    text = "";
    if (!report || !Array.isArray(report.fights) || !report.fights.length) {
      post("error", {
        id,
        code: "no_fights",
        message: "No fights found in this file.",
        callToAction: "It has no damage or healing events. Fight something in the game and upload the new log.",
      });
      return;
    }
    const chronicle = report.chronicle;
    if (!chronicle || !chronicle.instance) {
      post("error", {
        id,
        code: "parse",
        message: "Could not read this combat log.",
        callToAction: "Check that it is a WoW Forever combat log and try again.",
      });
      return;
    }
    post("progress", { id, stage: "compressing", percent: 60 });
    const types = Object.keys(chronicle.streams || {});
    const streams: { type: string; bytes: Uint8Array }[] = [];
    let i = 0;
    for (const type of types) {
      const out = await gzipBytes(chronicle.streams[type]);
      streams.push({ type, bytes: out });
      i++;
      post("progress", { id, stage: "compressing", percent: 60 + Math.round((i / Math.max(1, types.length)) * 15) });
    }
    post("progress", { id, stage: "uploading", percent: 76 });
    const transfer = streams.map((s) => s.bytes.buffer);
    ctx.postMessage({ type: "done", id, instance: chronicle.instance, streams }, transfer);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    post("error", {
      id,
      code: "parse",
      message: message && message.length < 200 ? message : "Could not read this combat log.",
      callToAction: "Check that it is a WoW Forever combat log and try again.",
    });
  }
};
