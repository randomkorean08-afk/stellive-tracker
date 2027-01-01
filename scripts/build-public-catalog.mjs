#!/usr/bin/env node
// Build compact public-facing catalog (data/public-catalog.json) containing only listed songs
// and review-queue entries with the minimal fields needed by deriveAll() and the public UI.
// Read-only inputs: data/videos.json, data/overrides.json, data/channels-lock.json.
// Write boundary: writes ONLY data/public-catalog.json (CATALOG_PATH).

import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { CATEGORIES, effective } from "../lib/derive.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VIDEOS_PATH = path.join(ROOT, "data", "videos.json");
const OVERRIDES_PATH = path.join(ROOT, "data", "overrides.json");
const LOCK_PATH = path.join(ROOT, "data", "channels-lock.json");
const CATALOG_PATH = path.join(ROOT, "data", "public-catalog.json");

const MUSIC = new Set(CATEGORIES.filter((c) => c.counted).map((c) => c.key));
const LISTED_ONLY = new Set(CATEGORIES.filter((c) => c.listed && !c.counted).map((c) => c.key));

function trimAuto(rawAuto) {
  if (!rawAuto || typeof rawAuto !== "object") return undefined;
  const auto = {};
  if (rawAuto.category !== undefined) auto.category = rawAuto.category;
  if (rawAuto.members !== undefined) auto.members = rawAuto.members;
  if (rawAuto.reviewRequired === true) auto.reviewRequired = true;
  if (Array.isArray(rawAuto.reviewReasons) && rawAuto.reviewReasons.length > 0) {
    auto.reviewReasons = rawAuto.reviewReasons;
  }
  return auto;
}

function trimEntry(id, v) {
  const entry = {
    videoId: v?.videoId ?? id,
    title: v?.title,
  };
  if (Array.isArray(v?.previousTitles) && v.previousTitles.length > 0) entry.previousTitles = v.previousTitles;
  if (v?.channelKey !== undefined && v.channelKey !== null) entry.channelKey = v.channelKey;
  if (v?.publishedAt !== undefined && v.publishedAt !== null) entry.publishedAt = v.publishedAt;
  if (v?.source !== undefined) entry.source = v.source;
  if (v?.status !== undefined) entry.status = v.status;
  if (v?.isShort !== undefined) entry.isShort = v.isShort;
  if (v?.playlistId !== undefined) entry.playlistId = v.playlistId;
  if (typeof v?.viewCount === "number") entry.viewCount = v.viewCount;
  if (typeof v?.durationSec === "number") entry.durationSec = v.durationSec;
  const auto = trimAuto(v?.auto);
  if (auto !== undefined) entry.auto = auto;
  if (v?.manual !== undefined) entry.manual = v.manual;
  return entry;
}

/**
 * Filter and trim a full videos.json document down to listed songs and review-queue items
 * without altering any derived outputs from deriveAll().
 */
export function buildPublicCatalog({ videos, overrides, channels } = {}) {
  void channels;
  const allVideos = videos?.videos ?? {};
  const ovMap = overrides?.videos ?? {};
  const filteredVideos = {};

  for (const [id, v] of Object.entries(allVideos)) {
    const eff = effective(v, ovMap[id]);
    const counted = MUSIC.has(eff.category) && !eff.excluded && !eff.needsReview;
    const listed = counted || (LISTED_ONLY.has(eff.category) && !eff.excluded && !eff.needsReview);
    const inReviewQueue = !eff.excluded && (eff.needsReview || eff.category === "unknown");
    if (!listed && !inReviewQueue) continue;
    filteredVideos[id] = trimEntry(id, v);
  }

  return {
    schemaVersion: 1,
    updatedAt: videos?.updatedAt ?? null,
    totalCollectedVideos: Object.keys(allVideos).length,
    videos: filteredVideos,
  };
}

const readJson = async (p, fallback) => {
  try {
    return JSON.parse((await readFile(p, "utf8")).replace(/^\uFEFF/, ""));
  } catch (e) {
    if (fallback !== undefined && e?.code === "ENOENT") return fallback;
    throw e;
  }
};

async function main() {
  const [videosRaw, overrides, channels] = await Promise.all([
    readFile(VIDEOS_PATH, "utf8"),
    readJson(OVERRIDES_PATH, { schemaVersion: 1, videos: {} }),
    readJson(LOCK_PATH),
  ]);
  const videos = JSON.parse(videosRaw.replace(/^\uFEFF/, ""));
  const catalog = buildPublicCatalog({ videos, overrides, channels });
  const outText = JSON.stringify(catalog) + "\n";
  await writeFile(CATALOG_PATH, outText, "utf8");

  const rawBytes = Buffer.byteLength(videosRaw, "utf8");
  const outBytes = Buffer.byteLength(outText, "utf8");
  const pct = rawBytes > 0 ? ((outBytes / rawBytes) * 100).toFixed(2) : "0.00";
  const totalCount = catalog.totalCollectedVideos;
  const keptCount = Object.keys(catalog.videos).length;
  console.log(
    `wrote data/public-catalog.json: ${keptCount}/${totalCount} videos, ${outBytes.toLocaleString("en-US")} bytes vs ${rawBytes.toLocaleString("en-US")} bytes (${pct}%)`,
  );
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  main().catch((e) => {
    console.error("fatal:", e?.message ?? String(e));
    process.exit(1);
  });
}
