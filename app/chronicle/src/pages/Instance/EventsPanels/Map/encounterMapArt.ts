import type { WowMapRenderedInstance } from "@/pages/Technical/mapGallery";

/**
 * Hyjal Summit's published map art stops south of the Rootspire's top platform
 * (the Pinnacle of the Dream), about 8,000 yards north of the rest of the raid.
 * Its logs place The Wild King at x ≈ -4790, y ≈ 14,272. This calibrated 2D
 * render gives that arena its own map in the 3D view and the 2D fallback.
 */
export const WILD_KING_ARENA_RENDER: WowMapRenderedInstance = {
  path: "/c/maps/hyjal-wild-king.png",
  width: 1024,
  height: 1024,
  source: "Uncle Bone Logs",
  bounds: { minX: -4849.5, maxX: -4729.5, minY: 14212, maxY: 14332 },
};

export interface EncounterMapArtContext {
  mapId?: number;
  encounterName?: string;
  enemyEntries?: readonly number[];
  coordinateSpace?: string;
  wholeRun: boolean;
}

/** Encounter-specific 2D render for arenas outside the published instance map bounds. */
export function encounterMapArt(context: EncounterMapArtContext): WowMapRenderedInstance | null {
  if (context.wholeRun || context.coordinateSpace !== "world" || context.mapId !== 2981) return null;
  const name = context.encounterName?.trim().toLowerCase();
  const wildKing = context.enemyEntries?.includes(250079)
    || name === "the wild king" || name === "valdrus blackthorne";
  return wildKing ? WILD_KING_ARENA_RENDER : null;
}
