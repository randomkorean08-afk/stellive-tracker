// Pure derived analytics helpers for timelines, cross-member covers, recent activity,
// and qualitative song strengths (browser + Node safe, zero Node imports).
import { RUBRIC_ITEMS, blendRubric, isGroupSong } from "./derive.mjs";
import { songTokens, sameSong } from "./clip-dedupe.mjs";

const OFFICIAL_CATEGORIES = new Set(["solo_cover", "collab_cover", "live_special", "original"]);
const isNum = (x) => typeof x === "number" && Number.isFinite(x);
const hasAllRubricItems = (items) => !!items && RUBRIC_ITEMS.every((it) => isNum(items[it.key]));

function sumRubric(items) {
  if (!items) return null;
  const SCALE = 1e6;
  let total = 0;
  for (const it of RUBRIC_ITEMS) {
    const v = items[it.key];
    if (!isNum(v)) return null;
    total += Math.round(v * SCALE);
  }
  return total / SCALE;
}

function halfYearPeriod(publishedAt) {
  const m = String(publishedAt ?? "").trim().match(/^(\d{4})-(\d{2})/);
  if (!m) return null;
  const month = Number(m[2]);
  if (month < 1 || month > 12) return null;
  return `${m[1]}-${month <= 6 ? "H1" : "H2"}`;
}

const cmpDateDesc = (aDate, bDate, aId, bId) => {
  const pa = aDate ?? "";
  const pb = bDate ?? "";
  if (pa !== pb) return pa < pb ? 1 : -1;
  return aId < bId ? -1 : aId > bId ? 1 : 0;
};

/**
 * Compute half-year AI vocal trajectory for a single member.
 * Returns null if fewer than 2 half-year periods have valid AI-scored eligible songs.
 * Never exposes per-song numeric scores.
 */
export function computeMemberTimeline(memberKey, { videoRows, aiScores, ratings, aiCalibration } = {}) {
  void ratings;
  if (!memberKey || !Array.isArray(videoRows) || !aiScores?.videos) return null;

  const activePromptVersion = aiScores.promptVersion ?? null;
  const byPeriod = new Map();
  for (const r of videoRows) {
    if (!r || !r.counted) continue;
    const group = r.groupSong ?? isGroupSong(r.members);
    if (group || r.status === "deleted" || r.status === "private") continue;
    if (!Array.isArray(r.members) || !r.members.includes(memberKey)) continue;

    const period = halfYearPeriod(r.publishedAt);
    if (!period) continue;

    const ai = aiScores.videos[r.videoId];
    if (!ai || ai.skipped) continue;
    const memEntry = ai.members?.[memberKey];
    const items = memEntry?.items;
    if (!hasAllRubricItems(items)) continue;
    if (activePromptVersion !== null) {
      const ver = memEntry.promptVersion ?? ai.promptVersion;
      if (ver !== activePromptVersion && ver !== "import-v1") continue;
    }

    let arr = byPeriod.get(period);
    if (!arr) {
      arr = [];
      byPeriod.set(period, arr);
    }
    arr.push(items);
  }

  const keys = [...byPeriod.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (keys.length < 2) return null;

  const periods = [];
  let totalSongs = 0;
  for (const period of keys) {
    const periodItems = byPeriod.get(period);
    const blended = blendRubric(null, periodItems, 5, aiCalibration ?? null);
    const total = sumRubric(blended);
    if (total === null) continue;
    const prev = periods.length > 0 ? periods[periods.length - 1].total : null;
    periods.push({
      period,
      n: periodItems.length,
      total,
      deltaFromPrev: prev === null ? null : total - prev,
    });
    totalSongs += periodItems.length;
  }

  if (periods.length < 2) return null;
  const firstPeriod = periods[0].period;
  const lastPeriod = periods[periods.length - 1].period;
  const delta = periods[periods.length - 1].total - periods[0].total;
  return { periods, delta, firstPeriod, lastPeriod, totalSongs };
}

/**
 * Cluster listed non-group songs by normalized song tokens across separate videos
 * (anchored clustering so chains do not merge unrelated songs) and return the most-covered songs.
 */
export function computeMostCoveredSongs(videoRows, { aliasesOf = () => [], minMembers = 2, limit = 8 } = {}) {
  if (!Array.isArray(videoRows) || limit <= 0) return [];

  const seen = new Set();
  const candidates = [];
  for (const r of videoRows) {
    if (!r || !r.videoId || seen.has(r.videoId)) continue;
    if (!r.listed || (r.groupSong ?? isGroupSong(r.members))) continue;
    seen.add(r.videoId);

    const aliases = (r.members ?? []).flatMap((m) => aliasesOf(m) ?? []);
    const tok = songTokens(r.title, aliases);
    if (!tok.length) continue;
    candidates.push({ r, tok });
  }

  candidates.sort((a, b) => {
    const oa = a.r.category !== "stream_song" ? 0 : 1;
    const ob = b.r.category !== "stream_song" ? 0 : 1;
    if (oa !== ob) return oa - ob;
    const pa = a.r.publishedAt ?? "9999";
    const pb = b.r.publishedAt ?? "9999";
    if (pa !== pb) return pa < pb ? -1 : 1;
    return a.r.videoId < b.r.videoId ? -1 : a.r.videoId > b.r.videoId ? 1 : 0;
  });

  const clusters = [];
  for (const item of candidates) {
    const found = clusters.find((c) => sameSong(c.anchorTok, item.tok));
    if (found) found.rows.push(item.r);
    else clusters.push({ anchorTok: item.tok, rows: [item.r] });
  }

  const out = [];
  for (const c of clusters) {
    if (c.rows.length < 2) continue;
    const memberSet = new Set();
    const freq = new Map();
    for (const r of c.rows) {
      for (const m of r.members ?? []) memberSet.add(m);
      const t = String(r.title ?? "").trim();
      if (t) freq.set(t, (freq.get(t) ?? 0) + 1);
    }
    const memberKeys = [...memberSet].sort();
    if (memberKeys.length < minMembers) continue;

    const titles = [...freq.keys()].sort((a, b) => {
      const ga = a.length >= 2 ? 0 : 1;
      const gb = b.length >= 2 ? 0 : 1;
      if (ga !== gb) return ga - gb;
      if (a.length !== b.length) return a.length - b.length;
      const fa = freq.get(a) ?? 0;
      const fb = freq.get(b) ?? 0;
      if (fa !== fb) return fb - fa;
      return a < b ? -1 : a > b ? 1 : 0;
    });
    const title = titles[0] ?? String(c.rows[0].title ?? "");

    const sampleRow = [...c.rows].sort((a, b) => {
      const oa = a.category !== "stream_song" ? 0 : 1;
      const ob = b.category !== "stream_song" ? 0 : 1;
      if (oa !== ob) return oa - ob;
      return cmpDateDesc(a.publishedAt, b.publishedAt, a.videoId, b.videoId);
    })[0];

    out.push({
      title,
      memberKeys,
      videoCount: c.rows.length,
      sampleVideoId: sampleRow.videoId,
    });
  }

  out.sort((a, b) => {
    if (a.memberKeys.length !== b.memberKeys.length) return b.memberKeys.length - a.memberKeys.length;
    if (a.videoCount !== b.videoCount) return b.videoCount - a.videoCount;
    return a.title < b.title ? -1 : a.title > b.title ? 1 : 0;
  });

  return out.slice(0, limit);
}

/**
 * Compute newest listed official uploads and newest non-skipped AI evaluations.
 * Returns zero numeric scores.
 */
export function computeRecentActivity({ videoRows, aiScores, limit = 6 } = {}) {
  if (limit <= 0) return { recentUploads: [], recentEvaluations: [] };
  const rows = Array.isArray(videoRows) ? videoRows : [];

  const recentUploads = rows
    .filter((r) => r && r.listed && OFFICIAL_CATEGORIES.has(r.category))
    .sort((a, b) => cmpDateDesc(a.publishedAt, b.publishedAt, a.videoId, b.videoId))
    .slice(0, limit)
    .map((r) => ({
      videoId: r.videoId,
      title: r.title,
      category: r.category,
      members: [...(r.members ?? [])],
      publishedAt: r.publishedAt ?? null,
    }));

  const rowById = new Map(rows.filter((r) => r && r.listed).map((r) => [r.videoId, r]));
  const evals = [];
  for (const [videoId, entry] of Object.entries(aiScores?.videos ?? {})) {
    const row = rowById.get(videoId);
    if (!row || !entry || entry.skipped || !entry.scoredAt) continue;
    const hasValidMember = Object.values(entry.members ?? {}).some((m) => hasAllRubricItems(m?.items));
    if (!hasValidMember) continue;
    evals.push({
      videoId,
      title: row.title,
      category: row.category,
      members: [...(row.members ?? [])],
      scoredAt: entry.scoredAt,
      model: entry.model ?? null,
    });
  }
  evals.sort((a, b) => cmpDateDesc(a.scoredAt, b.scoredAt, a.videoId, b.videoId));

  return {
    recentUploads,
    recentEvaluations: evals.slice(0, limit),
  };
}

/**
 * Return the top `count` qualitative rubric item labels for a song's 10-item scores.
 * Pure strings, zero numbers. Returns [] if items are invalid.
 */
export function topStrengthsForSong(items, count = 2) {
  if (!hasAllRubricItems(items) || count <= 0) return [];
  const ranked = RUBRIC_ITEMS.map((it, idx) => ({
    label: it.label,
    ratio: items[it.key] / it.max,
    idx,
  })).sort((a, b) => {
    if (b.ratio !== a.ratio) return b.ratio - a.ratio;
    return a.idx - b.idx;
  });
  return ranked.slice(0, count).map((r) => r.label);
}
