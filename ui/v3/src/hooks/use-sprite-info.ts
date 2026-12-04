import { useState, useEffect } from "react";

export interface SpriteInfo {
  url: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

const MAX_SPRITE_CACHE = 300;
const spriteCache = new Map<string, SpriteInfo[] | null>();
const inflightSprites = new Map<string, Promise<SpriteInfo[] | null>>();

function cacheSprites(url: string, value: SpriteInfo[] | null) {
  if (spriteCache.has(url)) spriteCache.delete(url);
  spriteCache.set(url, value);
  if (spriteCache.size > MAX_SPRITE_CACHE) {
    const oldest = spriteCache.keys().next().value;
    if (oldest !== undefined) spriteCache.delete(oldest);
  }
}

function loadSprites(vttUrl: string): Promise<SpriteInfo[] | null> {
  const inflight = inflightSprites.get(vttUrl);
  if (inflight) return inflight;
  const promise = fetch(vttUrl)
    .then((res) => {
      if (!res.ok) throw new Error(`VTT fetch failed: ${res.status}`);
      return res.text();
    })
    .then((text) => {
      const parsed = parseVTT(text, vttUrl);
      const result = parsed.length > 0 ? parsed : null;
      cacheSprites(vttUrl, result);
      return result;
    })
    .catch(() => null)
    .finally(() => {
      inflightSprites.delete(vttUrl);
    });
  inflightSprites.set(vttUrl, promise);
  return promise;
}

/**
 * Fetches and parses a WebVTT sprite sheet file with bounded LRU caching and
 * in-flight request deduplication.
 * Returns an array of SpriteInfo entries, one per cue.
 * Uses native fetch + manual VTT parsing — no videojs-vtt.js needed.
 *
 * Expected cue payload format:
 *   https://example.com/sprite.jpg#xywh=0,0,160,90
 */
export function useSpriteInfo(vttUrl: string | undefined): SpriteInfo[] | null {
  const [sprites, setSprites] = useState<SpriteInfo[] | null>(() =>
    vttUrl && spriteCache.has(vttUrl)
      ? (spriteCache.get(vttUrl) ?? null)
      : null,
  );

  useEffect(() => {
    if (!vttUrl) {
      setSprites(null);
      return;
    }

    if (spriteCache.has(vttUrl)) {
      const cached = spriteCache.get(vttUrl) ?? null;
      // Touch entry for LRU ordering.
      cacheSprites(vttUrl, cached);
      setSprites(cached);
      return;
    }

    let cancelled = false;
    void loadSprites(vttUrl).then((result) => {
      if (!cancelled) setSprites(result);
    });

    return () => {
      cancelled = true;
    };
  }, [vttUrl]);

  return sprites;
}

// xywh fragment: #xywh=x,y,w,h
const XYWH_RE = /#xywh=(\d+),(\d+),(\d+),(\d+)$/;

function parseVTT(text: string, baseUrl: string): SpriteInfo[] {
  // Resolve the base for relative URLs — strip the filename from the VTT URL
  const base = baseUrl.replace(/\/[^/]*$/, "/");

  const results: SpriteInfo[] = [];
  // Split into cue blocks (separated by blank lines)
  const blocks = text.split(/\n\s*\n/);

  for (const block of blocks) {
    const lines = block.trim().split("\n");
    // Find the line containing --> (timecode line), then the payload is the next line(s)
    const timecodeIdx = lines.findIndex((l) => l.includes("-->"));
    if (timecodeIdx === -1) continue;

    const payloadLines = lines.slice(timecodeIdx + 1);
    for (const payload of payloadLines) {
      const trimmed = payload.trim();
      if (!trimmed) continue;

      const match = XYWH_RE.exec(trimmed);
      if (!match?.[1] || !match[2] || !match[3] || !match[4]) continue;

      const rawUrl = trimmed.slice(0, trimmed.length - match[0].length);
      // Resolve relative URLs against the VTT file's directory
      const url = rawUrl.startsWith("http") ? rawUrl : base + rawUrl;

      results.push({
        url,
        x: parseInt(match[1], 10),
        y: parseInt(match[2], 10),
        w: parseInt(match[3], 10),
        h: parseInt(match[4], 10),
      });
    }
  }

  return results;
}
