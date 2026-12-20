// Turns a report built by wclBuild.js (Warcraft Logs events) into the Chronicle
// instance JSON and gzipped event streams the site shows in the log pages.
import { buildChronicle } from "../../../../worker/chronicle.js";
import { gzipBytes } from "../../../../worker/cproto.js";
import type { ParsedStream } from "./uploadInBrowser";

type AnyRecord = Record<string, any>;

export async function buildChronicleFromWcl(
  report: AnyRecord,
  id: string,
): Promise<{ instance: AnyRecord; streams: ParsedStream[] }> {
  const allPlayers = (report.players || []).map((p: AnyRecord) => ({ guid: p.guid, name: p.name }));
  const chrons: AnyRecord[] = [];

  for (let fi = 0; fi < (report.fights || []).length; fi++) {
    const fight = report.fights[fi];
    const replay = fight.replay || {};
    const units: AnyRecord[] = replay.units || [];
    const spells: string[] = replay.spells || [];
    const spellIds: number[] = replay.spellIds || [];
    const start = Number(fight.startTime) || 0;
    const dur = Math.max(1, Number(fight.durationMs) || 0);
    const end = start + dur;
    const mapId = Number(fight.zoneId) || 0;
    const fe: AnyRecord[] = [];
    const rawDeaths: AnyRecord[] = [];
    const enemyDeaths: AnyRecord[] = [];

    const unitGuid = (idx: number): string | null => {
      if (!Number.isFinite(idx) || idx < 0) return null;
      const u = units[idx];
      return u && u.guid ? String(u.guid) : null;
    };

    for (const ev of replay.events || []) {
      const tRel = Number(ev[0]) || 0;
      const code = Number(ev[1]);
      const src = unitGuid(Number(ev[2]));
      const dst = unitGuid(Number(ev[3]));
      const amount = Number(ev[4]) || 0;
      const spellName = spells[Number(ev[5])] || "";
      const spellId = Number(spellIds[Number(ev[5])]) || 0;
      const crit = Number(ev[6]) === 1;
      const t = start + tRel;
      if (code === 0) {
        if (!src || !dst) continue;
        fe.push({
          t,
          kind: "dmg",
          src,
          dst,
          spellId,
          spellName: spellName || "Melee",
          school: 0,
          amount,
          crit,
          periodic: false,
        });
      } else if (code === 1) {
        if (!src || !dst) continue;
        fe.push({
          t,
          kind: "heal",
          src,
          dst,
          spellId,
          spellName: spellName || "Heal",
          school: 0,
          amount,
          crit,
          periodic: false,
        });
      } else if (code === 4) {
        if (!src || !spellName) continue;
        fe.push({ t, kind: "cast", src, dst: dst || null, spellId, spellName, school: 0 });
      } else if (code === 2) {
        // Enemy deaths (flag 0); player deaths come from fight.deaths below.
        if (!dst || crit) continue;
        enemyDeaths.push({ t: tRel, guid: dst, killerGuid: src || null, ability: spellName || null });
      }
    }

    for (const d of fight.deaths || []) {
      if (!d || !d.guid) continue;
      rawDeaths.push({
        t: Number(d.t) || 0,
        guid: d.guid,
        killerGuid: null,
        ability: d.ability || null,
        amount: Number(d.amount) || 0,
      });
    }

    // Position and health snapshots from the replay tracks.
    // tracks: unit index -> [tRel, px, py, ...]; hpTracks: [tRel, hp, mhp, ...].
    const snaps = new Map<string, { ig: string; tRel: number; px?: number; py?: number; hp?: number; mhp?: number }>();
    const snapAt = (guid: string, tRel: number) => {
      const key = `${guid}|${tRel}`;
      let s = snaps.get(key);
      if (!s) {
        s = { ig: guid, tRel };
        snaps.set(key, s);
      }
      return s;
    };
    for (const [idx, arr] of Object.entries(replay.tracks || {})) {
      const guid = unitGuid(Number(idx));
      if (!guid || !Array.isArray(arr)) continue;
      for (let i = 0; i + 2 < arr.length; i += 3) {
        const tRel = Number(arr[i]);
        const px = Number(arr[i + 1]);
        const py = Number(arr[i + 2]);
        if (!Number.isFinite(tRel) || !Number.isFinite(px) || !Number.isFinite(py)) continue;
        const s = snapAt(guid, tRel);
        s.px = px;
        s.py = py;
      }
    }
    for (const [idx, arr] of Object.entries(replay.hpTracks || {})) {
      const guid = unitGuid(Number(idx));
      if (!guid || !Array.isArray(arr)) continue;
      for (let i = 0; i + 2 < arr.length; i += 3) {
        const tRel = Number(arr[i]);
        const hp = Number(arr[i + 1]);
        const mhp = Number(arr[i + 2]);
        if (!Number.isFinite(tRel) || !Number.isFinite(mhp) || mhp <= 0) continue;
        const s = snapAt(guid, tRel);
        s.hp = Math.max(0, hp);
        s.mhp = mhp;
      }
    }
    for (const s of snaps.values()) {
      if (s.px == null || s.py == null) continue;
      fe.push({
        t: start + s.tRel,
        kind: "snap",
        ig: s.ig,
        px: s.px,
        py: s.py,
        hp: s.hp ?? null,
        mhp: s.mhp ?? null,
        mapId,
        facing: null,
      });
    }

    chrons.push({
      id: "f" + (fi + 1),
      name: fight.name || "Encounter",
      isBoss: fight.kind === "boss",
      status: fight.status || (fight.kind === "boss" ? "kill" : "clear"),
      start,
      end,
      mapId,
      units: units.map((u: AnyRecord) => ({
        guid: u.guid,
        name: u.name,
        kind: u.kind === "creature" ? "creature" : "player",
        pet: !!u.pet,
        boss: !!u.boss,
      })),
      ownerOf: new Map(),
      unitNames: new Map(),
      primaryGuid: replay.primaryGuid || null,
      players: allPlayers,
      fe,
      xe: [],
      cs: [],
      rawDeaths,
      enemyDeaths,
    });
  }

  const built = buildChronicle(report, chrons, id);
  const streams: ParsedStream[] = [];
  for (const [type, bytes] of Object.entries(built.streams || {})) {
    streams.push({ type, bytes: await gzipBytes(bytes as Uint8Array) });
  }
  return { instance: built.instance as AnyRecord, streams };
}
