// Collector core logic (script-side; pure functions + small fetch helpers with injectable fetch).
// Write boundary: this module never touches the filesystem. Only scripts/fetch-videos.mjs writes
// data/videos.json. Contract: docs/schema.md sections 1, 2, 8.

import { normalizeVideoId } from "./video-id.mjs";
import { classify, titleHasToken } from "./classify.mjs";

export const UA = "stellive-vocal-tracker/1.0 (+RSS and oEmbed status checker)";
const ENTRY_KEY_ORDER = [
  "videoId", "title", "previousTitles", "channelKey", "seenOnChannels", "publishedAt", "source",
  "firstSeenAt", "lastSeenInFeedAt", "status", "statusCheckedAt", "failStreak", "isShort", "durationSec", "playlistId", "viewCount", "viewCountAt", "auto", "manual",
];
const AUTO_KEY_ORDER = ["category", "members", "matchedRules", "reviewRequired", "reviewReasons"];

// ---------------------------------------------------------------- Atom parsing

export function decodeEntities(s) {
  return String(s)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (m, g) => {
      if (g[0] === "#") {
        const cp = g[1] === "x" || g[1] === "X" ? parseInt(g.slice(2), 16) : parseInt(g.slice(1), 10);
        try { return String.fromCodePoint(cp); } catch { return m; }
      }
      return { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[g];
    });
}

/** Dependency-free Atom parser for YouTube feeds. Entries with an invalid ID are dropped. */
export function parseAtomFeed(xml) {
  return parseEntries(xml, false);
}

function parseEntries(xml, withOwner) {
  const out = [];
  const entryRe = /<entry\b[^>]*>([\s\S]*?)<\/entry>/g;
  let m;
  while ((m = entryRe.exec(String(xml))) !== null) {
    const body = m[1];
    const idRaw = /<yt:videoId>([\s\S]*?)<\/yt:videoId>/.exec(body)?.[1];
    const videoId = normalizeVideoId(decodeEntities(idRaw ?? "").trim());
    if (!videoId) continue;
    const title = /<title\b[^>]*>([\s\S]*?)<\/title>/.exec(body)?.[1];
    const published = /<published>([\s\S]*?)<\/published>/.exec(body)?.[1];
    out.push({
      videoId,
      title: decodeEntities(title ?? "").trim(),
      publishedAt: published ? decodeEntities(published).trim() : null,
      ...(withOwner ? { ownerChannelId: entryOwnerChannelId(body) } : {}),
    });
  }
  return out;
}

/** Owner channel of an Atom <entry> body: <yt:channelId>, else the <author><uri>/channel/UC...</uri>. */
function entryOwnerChannelId(body) {
  const direct = /<yt:channelId>\s*(UC[\w-]{22})\s*<\/yt:channelId>/.exec(body)?.[1];
  if (direct) return direct;
  const uri = /<author>[\s\S]*?<uri>([\s\S]*?)<\/uri>/.exec(body)?.[1];
  return /\/channel\/(UC[\w-]{22})(?![\w-])/.exec(decodeEntities(uri ?? ""))?.[1] ?? null;
}

/** Playlist feed (youtube.com/feeds/videos.xml?playlist_id=...): parseAtomFeed + the video's owner channel (or null). */
export function parsePlaylistFeed(xml) {
  return parseEntries(xml, true);
}

// ---------------------------------------------------------------- playlists (data/playlists.json -> 방송노래)

/**
 * Parse one playlistItems.list?part=snippet,contentDetails,status response.
 * Private / deleted items are dropped. publishedAt = when the VIDEO was published (not when it was added to the playlist).
 * @returns {{entries:{videoId:string,title:string,publishedAt:string|null,ownerChannelId:string|null}[], skipped:number, nextPageToken:string}}
 */
export function parsePlaylistItemsPage(json) {
  const entries = [];
  let skipped = 0; // private / deleted / unusable items (they still count in playlists.list itemCount)
  for (const it of json?.items ?? []) {
    const videoId = normalizeVideoId(it?.contentDetails?.videoId ?? it?.snippet?.resourceId?.videoId ?? "");
    const title = it?.snippet?.title ?? "";
    if (!videoId || title === "Private video" || title === "Deleted video") { skipped++; continue; }
    if (it?.status?.privacyStatus === "private") { skipped++; continue; }
    entries.push({
      videoId, title,
      publishedAt: it?.contentDetails?.videoPublishedAt ?? null,
      ownerChannelId: it?.snippet?.videoOwnerChannelId ?? null,
    });
  }
  return { entries, skipped, nextPageToken: json?.nextPageToken ?? "" };
}

/** Replace every occurrence of the API key (raw or URL-encoded) in an error message with "[REDACTED]". */
export function redactKey(message, apiKey) {
  let out = String(message ?? "");
  if (!apiKey) return out;
  for (const k of new Set([String(apiKey), encodeURIComponent(String(apiKey))])) out = out.split(k).join("[REDACTED]");
  return out;
}

/** Format a non-200 YouTube Data API HTTP response with reason/message when available (never leaking apiKey). */
export async function formatYoutubeApiError(prefix, res, apiKey = "") {
  const base = `${prefix} HTTP ${res?.status}`;
  let parsed = null;
  try {
    if (typeof res?.text === "function") {
      const raw = await res.text();
      if (typeof raw === "string") {
        try { parsed = JSON.parse(raw); } catch { /* ignore non-JSON body */ }
      } else if (raw && typeof raw === "object") {
        parsed = raw;
      }
    }
    if (parsed === null && !res?.bodyUsed && typeof res?.json === "function") {
      const j = await res.json();
      if (j && typeof j === "object") parsed = j;
    }
  } catch { /* ignore body read errors */ }

  const reason = typeof parsed?.error?.errors?.[0]?.reason === "string"
    ? parsed.error.errors[0].reason.trim()
    : "";
  const message = typeof parsed?.error?.message === "string"
    ? parsed.error.message.replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim()
    : "";
  const detail = reason && message ? `${reason}: ${message}` : reason || message;
  if (!detail) return base;

  const trimmedKey = String(apiKey ?? "").trim();
  const safeDetail = (trimmedKey ? redactKey(redactKey(detail, apiKey), trimmedKey) : detail).slice(0, 160);
  return `${base} (${safeDetail})`;
}

/**
 * playlistItems.list with pagination (50 items / page = 1 quota unit per page). Never includes the URL (key) in errors.
 * @returns {Promise<{entries:object[], pages:number, skipped:number}>} skipped = private/deleted items seen
 */
export async function fetchPlaylistViaApi(playlistId, apiKey, { fetchImpl = fetch, sleepMs = 0, maxPages = 100 } = {}) {
  const key = String(apiKey ?? "").trim();
  const entries = [];
  let pageToken = "";
  let pages = 0;
  let skipped = 0;
  try {
    while (pages < maxPages) {
      const url =
        "https://www.googleapis.com/youtube/v3/playlistItems?part=snippet,contentDetails,status&maxResults=50" +
        `&playlistId=${encodeURIComponent(playlistId)}&key=${encodeURIComponent(key)}` +
        (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : "");
      const res = await httpGet(url, { fetchImpl });
      pages++;
      if (res.status !== 200) throw new Error(await formatYoutubeApiError("playlistItems", res, key));
      const page = parsePlaylistItemsPage(await res.json());
      entries.push(...page.entries);
      skipped += page.skipped;
      pageToken = page.nextPageToken;
      if (!pageToken) break;
      if (sleepMs) await new Promise((r) => setTimeout(r, sleepMs));
    }
  } catch (e) {
    throw Object.assign(new Error(redactKey(e?.message ?? e, key)), { pages });
  }
  return { entries, pages, skipped };
}

/**
 * Parse one playlists.list?part=contentDetails,snippet response -> { [playlistId]: { itemCount: number|null, title: string } }.
 * An id that is invalid / private / deleted is simply absent from the response.
 */
export function parsePlaylistsListResponse(json) {
  const out = {};
  for (const it of json?.items ?? []) {
    if (typeof it?.id !== "string" || !it.id) continue;
    const n = it?.contentDetails?.itemCount;
    out[it.id] = { itemCount: typeof n === "number" && Number.isFinite(n) ? n : null, title: String(it?.snippet?.title ?? "") };
  }
  return out;
}

/**
 * playlists.list?id=a,b,c (up to 50 ids per call = 1 quota unit per call). Never includes the URL (key) in errors.
 * @returns {Promise<{meta:Record<string,{itemCount:number|null,title:string}>, calls:number}>}
 */
export async function fetchPlaylistsMeta(playlistIds, apiKey, { fetchImpl = fetch } = {}) {
  const key = String(apiKey ?? "").trim();
  const ids = [...new Set(playlistIds ?? [])];
  const meta = {};
  let calls = 0;
  try {
    for (let i = 0; i < ids.length; i += 50) {
      const chunk = ids.slice(i, i + 50);
      const url =
        "https://www.googleapis.com/youtube/v3/playlists?part=contentDetails,snippet" + // no maxResults: unsupported together with id
        `&id=${chunk.map(encodeURIComponent).join(",")}&key=${encodeURIComponent(key)}`;
      const res = await httpGet(url, { fetchImpl });
      calls++;
      if (res.status !== 200) throw new Error(await formatYoutubeApiError("playlists.list", res, key));
      Object.assign(meta, parsePlaylistsListResponse(await res.json()));
    }
  } catch (e) {
    throw Object.assign(new Error(redactKey(e?.message ?? e, key)), { calls });
  }
  return { meta, calls };
}

/**
 * Coverage row for one playlist (pure). via: "api" | "rss" | "failed".
 * returned = distinct videos returned this run; skipped = private/deleted items the API listed but did not return.
 * status: "ok" (also when the total is unknown, e.g. no key), "gap" (total known and returned + skipped < total), "error" (collection failed).
 */
export function coverageRow({ playlistId, member, via, returned, skipped = 0, meta }) {
  const total = meta?.itemCount ?? null;
  let status = "ok";
  if (via === "failed") status = "error";
  else if (total !== null && returned + skipped < total) status = "gap";
  return { playlistId, member, title: meta?.title ?? "", total, via, returned, skipped, status };
}

/** One log line per playlist: "collected N / total M" (never contains a URL or key). inCatalog = how many returned ids are in videos.json. */
export function formatCoverageLine(row, inCatalog = null) {
  const label = `${row.playlistId} (${row.member})${row.title ? ` "${row.title}"` : ""}`;
  if (row.status === "error") return `ERROR coverage ${label}: collection failed (0 / ${row.total ?? "?"})`;
  const head = `coverage ${label}: collected ${row.returned} / total ${row.total ?? "?"} via ${row.via}`;
  const extra = [];
  if (row.skipped) extra.push(`${row.skipped} private/deleted skipped`);
  if (inCatalog !== null) extra.push(`${inCatalog} in videos.json`);
  const tail = extra.length ? ` (${extra.join(", ")})` : "";
  if (row.status !== "gap") return head + tail;
  const missing = row.total === null ? "" : ` GAP: ${row.total - row.returned - row.skipped} missing`;
  return `WARN ${head}${tail}${missing}${row.via === "rss" ? " (RSS limit ~15 items)" : ""}`;
}

/** Playlist RSS fallback (newest ~15 items, no API key). */
export async function fetchPlaylistViaRss(playlistId, { fetchImpl = fetch } = {}) {
  const res = await httpGet(`https://www.youtube.com/feeds/videos.xml?playlist_id=${encodeURIComponent(playlistId)}`, { fetchImpl });
  if (res.status !== 200) throw new Error(`playlist RSS HTTP ${res.status}`);
  return parsePlaylistFeed(await res.text());
}

/** Split data/playlists.json entries into usable ones and per-entry error messages (does not judge ID length: HTTP decides). */
export function validatePlaylists(cfg, lock) {
  const memberKeys = new Set((lock?.channels ?? []).filter((c) => c.type === "member").map((c) => c.key));
  const valid = [];
  const errors = [];
  const seen = new Set();
  for (const p of cfg?.playlists ?? []) {
    const id = typeof p?.playlistId === "string" ? p.playlistId.trim() : "";
    if (!/^PL[\w-]+$/.test(id)) { errors.push(`${id || "(empty)"}: invalid playlistId`); continue; }
    if (!memberKeys.has(p.member)) { errors.push(`${id}: unknown member "${p.member}"`); continue; }
    if (seen.has(id)) { errors.push(`${id}: duplicate playlistId`); continue; }
    seen.add(id);
    valid.push({ playlistId: id, member: p.member });
  }
  return { valid, errors };
}

/**
 * Fetch every playlist; a failing playlist is logged as one `ERROR playlist ...` line and never aborts the others.
 * With apiKey: one playlists.list call per 50 ids first (itemCount + title -> coverage rows; an id it does not return is
 * logged as ERROR), then playlistItems.list for EVERY playlist (a failed API call falls back to the RSS feed with a WARN
 * line); without a key: RSS only.
 * @returns {Promise<{incoming:object[], errors:string[], pages:number, metaCalls:number, ok:number, coverage:object[]}>}
 *   pages = playlistItems quota units, metaCalls = playlists.list quota units, coverage = one coverageRow per playlist
 */
export async function collectPlaylists(playlists, { apiKey = "", fetchImpl = fetch, sleepMs = 0, log = console.log } = {}) {
  const key = String(apiKey ?? "").trim();
  const incoming = [];
  const errors = [];
  const coverage = [];
  let pages = 0;
  let metaCalls = 0;
  let ok = 0;
  let meta = null; // null = totals unavailable (no key, or playlists.list failed)
  if (key && (playlists ?? []).length) {
    try {
      const r = await fetchPlaylistsMeta(playlists.map((p) => p.playlistId), key, { fetchImpl });
      meta = r.meta;
      metaCalls = r.calls;
    } catch (e) {
      metaCalls = e.calls ?? 0;
      log(`WARN playlists.list failed: ${redactKey(e?.message ?? e, key)}; coverage totals unavailable`);
    }
  }
  for (const p of playlists ?? []) {
    const pm = meta ? meta[p.playlistId] ?? null : null;
    if (meta && !pm) {
      const msg = "not returned by playlists.list (invalid, private or deleted playlist)";
      errors.push(`${p.playlistId} (${p.member}): ${msg}`);
      log(`ERROR playlist ${p.playlistId} (${p.member}): ${msg}`);
    }
    let entries = null;
    let via = "";
    let skipped = 0;
    let failure = "";
    if (key) {
      try {
        const r = await fetchPlaylistViaApi(p.playlistId, key, { fetchImpl, sleepMs });
        pages += r.pages;
        entries = r.entries;
        skipped = r.skipped;
        via = "api";
      } catch (e) {
        pages += e.pages ?? 0;
        failure = redactKey(e?.message ?? e, key);
        log(`WARN playlist ${p.playlistId} (${p.member}): ${failure}; trying RSS fallback`);
      }
    }
    if (!entries) {
      try {
        entries = await fetchPlaylistViaRss(p.playlistId, { fetchImpl });
        via = "rss";
      } catch (e) {
        const msg = `${failure ? `${failure}; ` : ""}${redactKey(e?.message ?? e, key)}`;
        errors.push(`${p.playlistId} (${p.member}): ${msg}`);
        log(`ERROR playlist ${p.playlistId} (${p.member}): ${msg}`);
        coverage.push(coverageRow({ playlistId: p.playlistId, member: p.member, via: "failed", returned: 0, meta: pm }));
        if (sleepMs) await new Promise((r) => setTimeout(r, sleepMs));
        continue;
      }
    }
    ok++;
    coverage.push(coverageRow({ playlistId: p.playlistId, member: p.member, via, returned: new Set(entries.map((e) => e.videoId)).size, skipped, meta: pm }));
    for (const e of entries) incoming.push({ ...e, playlistId: p.playlistId, member: p.member });
    if (sleepMs) await new Promise((r) => setTimeout(r, sleepMs));
  }
  return { incoming, errors, pages, metaCalls, ok, coverage };
}

/**
 * Merge playlist entries into the videos map (call AFTER mergeEntries of the official channels).
 * - Video ID already in `existing`: untouched (category/members/auto/overrides/ratings never change because of a playlist).
 * - New video whose owner is a locked official channel: channelKey set, classified exactly like an official upload.
 * - New fan/clipper upload: fixed stream_song, members = detected title members (if any), else the playlist member(s).
 * Never deletes. Returns the ids it added.
 */
export function mergePlaylistEntries(existing, incoming, lock, now) {
  const videos = { ...(existing ?? {}) };
  const ownerKey = new Map((lock?.channels ?? []).filter((c) => c.channelId && c.collect !== "none").map((c) => [c.channelId, c.key]));
  // collect:"none" channels (e.g. the auto-generated Topic channel) are intentionally never collected: skip their videos entirely
  const uncollected = new Set((lock?.channels ?? []).filter((c) => c.channelId && c.collect === "none").map((c) => c.channelId));
  const groups = new Map();
  for (const inc of incoming ?? []) {
    const id = normalizeVideoId(inc?.videoId);
    if (!id || id in videos) continue;
    if (inc.ownerChannelId && uncollected.has(inc.ownerChannelId)) continue;
    const g = groups.get(id) ?? { first: { ...inc, videoId: id }, members: [] };
    if (inc.member && !g.members.includes(inc.member)) g.members.push(inc.member);
    groups.set(id, g);
  }
  const added = [];
  for (const [id, { first, members }] of groups) {
    const key = first.ownerChannelId ? ownerKey.get(first.ownerChannelId) ?? null : null;
    const entry = {
      videoId: id,
      title: first.title ?? "",
      previousTitles: [],
      channelKey: key,
      seenOnChannels: key ? [key] : [],
      publishedAt: first.publishedAt ?? null,
      source: "playlist",
      playlistId: first.playlistId,
      firstSeenAt: now,
      lastSeenInFeedAt: now,
      status: "unverified",
      statusCheckedAt: null,
      failStreak: 0,
    };
    videos[id] = key ? reclassify(entry, lock) : { ...entry, auto: playlistAuto(entry, members, lock) };
    added.push(id);
  }
  return { videos, added };
}

// ---------------------------------------------------------------- merge

const uniq = (a) => [...new Set(a)];
const dayOf = (iso) => (typeof iso === "string" ? iso.slice(0, 10) : null);

function playlistMemberById(playlists, playlistId) {
  if (!playlistId) return null;
  const list = Array.isArray(playlists) ? playlists : playlists?.playlists;
  if (!Array.isArray(list)) return null;
  const target = String(playlistId).trim();
  for (const p of list) {
    const id = typeof p?.playlistId === "string" ? p.playlistId.trim() : "";
    if (id === target && typeof p?.member === "string" && p.member) return p.member;
  }
  return null;
}

/**
 * Fan/clipper upload found in a member's playlist (data/playlists.json) -> fixed 방송노래.
 * Members = StelLive member(s) named in the title when at least one is detected (the playlist's member
 * is NOT added when absent from the title), otherwise the playlist's member(s) (lock order).
 * Shorts and full singing-stream VODs keep their exclusion (the title is still checked by classify()).
 * @param {string[]} playlistMembers member keys of every playlist the video was seen in
 */
export function playlistAuto(entry, playlistMembers, lock) {
  const r = classify({ title: entry.title, channelKey: null, publishedAt: entry.publishedAt, isShort: entry.isShort ?? null }, lock);
  if (r.category === "excluded_short" || r.category === "excluded_stream") return r;
  const order = new Map((lock?.channels ?? []).map((c, i) => [c.key, i]));
  const rawMembers = r.members.length > 0 ? r.members : (playlistMembers ?? []);
  const members = uniq(rawMembers).sort((a, b) => (order.get(a) ?? 1e9) - (order.get(b) ?? 1e9));
  // Not auto-promoted: an official-looking (MV/OST/live-stage) or whole-stream-looking upload waits for the curator.
  const reviewReasons = [];
  if (r.category === "original" || r.category === "live_special") reviewReasons.push("playlist_official_candidate");
  if (titleHasToken(entry.title, ["방송"]) && titleHasToken(entry.title, ["풀버전"])) reviewReasons.push("playlist_full_stream_candidate");
  return { category: "stream_song", members, matchedRules: ["P01-playlist-song"], reviewRequired: reviewReasons.length > 0, reviewReasons };
}

export function reclassify(entry, lock, opts = {}) {
  if (entry.source === "manual" && entry.auto) return entry; // manually added clip: fixed category/members
  if (entry.source === "playlist" && !entry.channelKey && entry.auto) {
    // fan upload from a member playlist: fixed 방송노래; when playlists config is supplied (reclassify-all),
    // recompute via playlistAuto using the member mapped to entry.playlistId (unknown playlistId stays unchanged).
    // (A playlist video whose owner is an official channel has channelKey set and is classified normally.)
    const member = playlistMemberById(opts?.playlists ?? opts, entry.playlistId);
    if (member) {
      // Title naming no member must preserve any multi-playlist union already stored on the entry.
      const fallbackMembers = uniq([...(entry.auto?.members ?? []), member]);
      return { ...entry, auto: playlistAuto(entry, fallbackMembers, lock) };
    }
    if (entry.isShort === true && entry.auto.category !== "excluded_short") {
      return { ...entry, auto: { ...entry.auto, category: "excluded_short", matchedRules: ["R05-short-format"], reviewRequired: false, reviewReasons: [] } };
    }
    return entry;
  }
  const r = classify({ title: entry.title, channelKey: entry.channelKey ?? null, publishedAt: entry.publishedAt, isShort: entry.isShort ?? null }, lock);
  return { ...entry, auto: r };
}

function fingerprint(e) {
  // fields whose change counts as "updated" (lastSeenInFeedAt is bookkeeping only)
  return JSON.stringify([e.title, e.previousTitles, e.channelKey, e.seenOnChannels, e.publishedAt, e.auto]);
}

/**
 * Merge feed entries into an ID-keyed object. Never deletes. Never touches ratings.
 * @param {Record<string,object>} existing
 * @param {{videoId:string,title:string,channelKey?:string|null,publishedAt?:string|null,source?:string}[]} incoming
 * @returns {{videos:Record<string,object>, added:string[], updated:string[]}}
 */
/**
 * Merge incoming feed/backfill entries. New IDs are classified once. Existing videos keep their stored
 * classification unless their title/channel changed (or reclassifyAll is set after a rule change).
 */
export function mergeEntries(existing, incoming, lock, now, { reclassifyAll = false, playlists = null } = {}) {
  const videos = {};
  const reclassifyOpts = reclassifyAll && playlists ? { playlists } : undefined;
  for (const [id, v] of Object.entries(existing ?? {})) videos[id] = reclassifyAll ? reclassify(structuredClone(v), lock, reclassifyOpts) : structuredClone(v);
  const added = [];

  for (const inc of incoming ?? []) {
    const id = normalizeVideoId(inc.videoId);
    if (!id) continue;
    const ch = inc.channelKey ?? null;
    const cur = videos[id];
    if (!cur) {
      videos[id] = reclassify(
        {
          videoId: id,
          title: inc.title ?? "",
          previousTitles: [],
          channelKey: ch,
          seenOnChannels: ch ? [ch] : [],
          publishedAt: inc.publishedAt ?? null,
          source: inc.source ?? "rss",
          firstSeenAt: now,
          lastSeenInFeedAt: inc.source === "backfill" ? null : now,
          status: "unverified",
          statusCheckedAt: null,
          failStreak: 0,
        },
        lock,
      );
      added.push(id);
      continue;
    }
    let next = { ...cur };
    if (inc.title && inc.title !== cur.title) {
      next.previousTitles = uniq([...(cur.previousTitles ?? []), cur.title]);
      next.title = inc.title;
    }
    if (ch) next.seenOnChannels = uniq([...(cur.seenOnChannels ?? []), ch]);
    if (!cur.channelKey && ch) next.channelKey = ch;
    if (inc.source !== "backfill" && dayOf(cur.lastSeenInFeedAt) !== dayOf(now)) next.lastSeenInFeedAt = now;
    const relevant = next.title !== cur.title || next.channelKey !== cur.channelKey;
    videos[id] = relevant || reclassifyAll ? reclassify(next, lock, reclassifyOpts) : next;
  }

  const updated = [];
  for (const id of Object.keys(existing ?? {})) {
    if (!(id in videos)) continue;
    if (fingerprint(videos[id]) !== fingerprint(existing[id])) updated.push(id);
  }
  return { videos, added, updated };
}

// ---------------------------------------------------------------- status check

/**
 * result: {code:number} | {error:string}. 200 -> active; 404 -> deleted after 2; 401/403 -> private after 2;
 * anything else (network, 5xx, 429...) -> no change at all.
 */
export function applyStatusResult(entry, result, now) {
  const code = result?.code;
  if (code === 200) return { ...entry, status: "active", failStreak: 0, statusCheckedAt: now };
  if (code === 404 || code === 401 || code === 403) {
    const failStreak = (entry.failStreak ?? 0) + 1;
    const next = { ...entry, failStreak, statusCheckedAt: now };
    if (failStreak >= 2) next.status = code === 404 ? "deleted" : "private";
    return next;
  }
  return entry;
}

/** Oldest statusCheckedAt first (null first). Healthy entries checked within recheckHours are skipped. */
/**
 * oEmbed status targets: music videos only (override category first, not excluded), never videos already
 * judged deleted/private. Unchecked first, then oldest check beyond the recheck window.
 */
export function pickStatusTargets(videos, { limit = 60, now, recheckHours = 24, overrides = {} } = {}) {
  const nowMs = Date.parse(now);
  const cutoff = nowMs - recheckHours * 3600 * 1000;
  const MUSIC = new Set(["solo_cover", "collab_cover", "live_special", "original", "stream_song"]);
  return Object.values(videos)
    .filter((v) => MUSIC.has(overrides?.[v.videoId]?.category ?? v.auto?.category) && overrides?.[v.videoId]?.exclude !== true)
    .filter((v) => v.status !== "deleted" && v.status !== "private")
    .filter((v) => {
      if (!v.statusCheckedAt) return true;
      const pending = (v.failStreak ?? 0) > 0 && v.status !== "deleted" && v.status !== "private";
      return pending || Date.parse(v.statusCheckedAt) <= cutoff;
    })
    .sort((a, b) => {
      const ta = a.statusCheckedAt ? Date.parse(a.statusCheckedAt) : -Infinity;
      const tb = b.statusCheckedAt ? Date.parse(b.statusCheckedAt) : -Infinity;
      if (ta !== tb) return ta < tb ? -1 : 1;
      return a.videoId < b.videoId ? -1 : 1;
    })
    .slice(0, limit)
    .map((v) => v.videoId);
}

/** Map an oEmbed author_url (handle or /channel/UC... form) to a locked channel key. */
export function channelKeyFromAuthorUrl(authorUrl, lock) {
  if (typeof authorUrl !== "string") return null;
  let path;
  try { path = decodeURIComponent(new URL(authorUrl).pathname); } catch { return null; }
  const seg = path.split("/").filter(Boolean);
  for (const c of lock?.channels ?? []) {
    if (c.handle) {
      const h = String(c.handle).replace(/^@/, "").toLowerCase();
      if (seg[0] && seg[0].startsWith("@") && seg[0].slice(1).toLowerCase() === h) return c.key;
    }
    if (c.channelId && seg[0] === "channel" && seg[1] === c.channelId) return c.key;
  }
  return null;
}

/** Apply a status result and, on a 200 with a known author, fill a null channelKey. */
export function applyStatusAndAuthor(entry, result, lock, now) {
  let next = applyStatusResult(entry, result, now);
  if (result?.code === 200 && !next.channelKey) {
    const key = channelKeyFromAuthorUrl(result.authorUrl, lock);
    if (key) next = reclassify({ ...next, channelKey: key, seenOnChannels: uniq([...(next.seenOnChannels ?? []), key]) }, lock);
  }
  return next;
}

// ---------------------------------------------------------------- network helpers

export async function httpGet(url, { fetchImpl = fetch, timeoutMs = 15000 } = {}) {
  return fetchImpl(url, {
    headers: { "User-Agent": UA, Accept: "*/*" },
    signal: AbortSignal.timeout(timeoutMs),
    redirect: "follow",
  });
}

/** @returns {Promise<{code:number, authorName?:string, authorUrl?:string}|{error:string}>} */
export async function checkOembed(videoId, opts = {}) {
  const url = `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${videoId}&format=json`;
  try {
    const res = await httpGet(url, opts);
    if (res.status === 200) {
      let j = {};
      try { j = await res.json(); } catch { /* ignore body problems */ }
      return { code: 200, authorName: j.author_name, authorUrl: j.author_url };
    }
    return { code: res.status };
  } catch (e) {
    return { error: String(e?.message ?? e) };
  }
}

// ---------------------------------------------------------------- Shorts format check (no API key needed)

const SHORT_CHECK = new Set(["solo_cover", "collab_cover", "live_special", "original", "stream_song", "unknown"]);

/** youtube.com/shorts/<id>: 200 = Shorts, 3xx (redirect to /watch) = regular video, anything else = unknown (null). */
export async function checkShortFormat(videoId, { fetchImpl = fetch, timeoutMs = 15000 } = {}) {
  try {
    const res = await fetchImpl(`https://www.youtube.com/shorts/${videoId}`, {
      headers: { "User-Agent": UA, Accept: "*/*" }, signal: AbortSignal.timeout(timeoutMs), redirect: "manual",
    });
    if (res.status === 200) return true;
    if (res.status >= 300 && res.status < 400) return false;
    return null;
  } catch { return null; }
}

/** Videos never format-checked whose category (override first) is music or unknown. */
export function pickShortTargets(videos, { overrides = {}, limit = 500 } = {}) {
  return Object.values(videos ?? {})
    .filter((v) => v.isShort === undefined || v.isShort === null)
    .filter((v) => SHORT_CHECK.has(overrides?.[v.videoId]?.category ?? v.auto?.category))
    .filter((v) => v.status !== "deleted" && v.status !== "private")
    .map((v) => v.videoId)
    .sort()
    .slice(0, limit);
}

/** Record the verified format and reclassify (a Short becomes excluded_short via R05). null = leave unchecked. */
export function applyShortFormat(entry, isShort, lock) {
  if (isShort !== true && isShort !== false) return entry;
  return reclassify({ ...entry, isShort }, lock);
}

// ---------------------------------------------------------------- manual clips (scripts/add-clip.mjs)

/** Build a videos.json entry for a manually added stream-song clip (any channel). Members/category are fixed. */
export function buildManualClip({ videoId, title, members, song = null, authorName = null, authorUrl = null, publishedAt = null, note = null }, now) {
  const id = normalizeVideoId(videoId);
  if (!id) throw new Error("invalid video id");
  if (!Array.isArray(members) || !members.length) throw new Error("at least one member is required");
  return {
    videoId: id, title: title ?? "", previousTitles: [], channelKey: null, seenOnChannels: [], publishedAt,
    source: "manual", firstSeenAt: now, lastSeenInFeedAt: null, status: "active", statusCheckedAt: now, failStreak: 0,
    auto: { category: "stream_song", members: [...members], matchedRules: ["M01-manual-clip"], reviewRequired: false, reviewReasons: [] },
    manual: { song, uploader: authorName, uploaderUrl: authorUrl, note, addedAt: now },
  };
}

// ---------------------------------------------------------------- view counts (YouTube Data API videos.list)

const VIEW_MUSIC = new Set(["solo_cover", "collab_cover", "live_special", "original", "stream_song"]);

/** Parse an ISO-8601 YouTube duration (e.g. PT3M45S, PT1H2M3S, P1DT2H, PT0S) into integer seconds, or null. */
export function parseIsoDuration(iso) {
  if (typeof iso !== "string") return null;
  const m = /^P(?:(\d+)D)?(?:T(?=\d)(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(iso.trim());
  if (!m || (m[1] === undefined && m[2] === undefined && m[3] === undefined && m[4] === undefined)) return null;
  const days = m[1] ? Number(m[1]) : 0;
  const hours = m[2] ? Number(m[2]) : 0;
  const mins = m[3] ? Number(m[3]) : 0;
  const secs = m[4] ? Number(m[4]) : 0;
  const total = days * 86400 + hours * 3600 + mins * 60 + secs;
  return Number.isFinite(total) && total >= 0 ? total : null;
}

/** Parse a videos.list?part=statistics,contentDetails response -> { viewCounts, durations }. */
export function parseVideoDetails(json) {
  const viewCounts = {};
  const durations = {};
  for (const it of json?.items ?? []) {
    const id = normalizeVideoId(it?.id ?? "");
    if (!id) continue;
    const rawView = it?.statistics?.viewCount;
    if (rawView !== undefined && rawView !== null && String(rawView).trim() !== "") {
      const n = Number(rawView);
      if (Number.isFinite(n) && n >= 0) viewCounts[id] = n;
    }
    const dur = parseIsoDuration(it?.contentDetails?.duration);
    if (dur !== null) durations[id] = dur;
  }
  return { viewCounts, durations };
}

/** Parse a videos.list?part=statistics response -> { videoId: number }. Hidden/missing counts are skipped. */
export function parseVideoStats(json) {
  const out = {};
  for (const it of json?.items ?? []) {
    const id = normalizeVideoId(it?.id ?? "");
    const n = Number(it?.statistics?.viewCount);
    if (id && Number.isFinite(n) && n >= 0) out[id] = n;
  }
  return out;
}

/**
 * Every listed song video (official music incl. 단체곡, plus 방송노래) whose view count is missing or older than
 * refreshHours (default 55 min; 0 = all), never-fetched first then oldest.
 * Category = override category if present, else auto. Deleted/private videos are skipped.
 */
// 45 min: hourly cron start times jitter, so a 55-min cooldown could skip every other hour
export const VIEW_REFRESH_HOURS = 45 / 60;
export function pickViewTargets(videos, { overrides = {}, now, refreshHours = VIEW_REFRESH_HOURS, limit = 1000 } = {}) {
  const cut = Date.parse(now) - refreshHours * 3600e3;
  return Object.values(videos ?? {})
    .filter((v) => VIEW_MUSIC.has(overrides?.[v.videoId]?.category ?? v.auto?.category))
    .filter((v) => overrides?.[v.videoId]?.exclude !== true && v.status !== "deleted" && v.status !== "private")
    // not shown until reviewed -> no hourly view refresh (keeps unreviewed search candidates out of the churn)
    .filter((v) => !v.auto?.reviewRequired || overrides?.[v.videoId]?.reviewed === true)
    .filter((v) => !v.viewCountAt || Date.parse(v.viewCountAt) <= cut)
    .sort((a, b) => (a.viewCountAt ? Date.parse(a.viewCountAt) : 0) - (b.viewCountAt ? Date.parse(b.viewCountAt) : 0) || (a.videoId < b.videoId ? -1 : 1))
    .slice(0, limit)
    .map((v) => v.videoId);
}

/** Return a new videos map with viewCount/viewCountAt set from viewCounts and durationSec set from durations. */
export function applyVideoDetails(videos, details, now) {
  const out = { ...videos };
  const viewCounts = details?.viewCounts ?? {};
  const durations = details?.durations ?? {};
  for (const [id, n] of Object.entries(viewCounts)) {
    if (out[id]) out[id] = { ...out[id], viewCount: n, viewCountAt: now };
  }
  for (const [id, dur] of Object.entries(durations)) {
    if (out[id]) out[id] = { ...out[id], durationSec: dur };
  }
  return out;
}

/** Return a new videos map with viewCount/viewCountAt set for ids present in stats. */
export function applyViewCounts(videos, stats, now) {
  const out = { ...videos };
  for (const [id, n] of Object.entries(stats ?? {})) if (out[id]) out[id] = { ...out[id], viewCount: n, viewCountAt: now };
  return out;
}

// ---------------------------------------------------------------- serialization

function canonicalEntry(e) {
  const out = {};
  for (const k of ENTRY_KEY_ORDER) {
    if (!(k in e)) continue;
    if (k === "auto" && e.auto) {
      const a = {};
      for (const ak of AUTO_KEY_ORDER) if (ak in e.auto) a[ak] = e.auto[ak];
      for (const ak of Object.keys(e.auto)) if (!(ak in a)) a[ak] = e.auto[ak];
      out.auto = a;
    } else out[k] = e[k];
  }
  for (const k of Object.keys(e)) if (!(k in out)) out[k] = e[k];
  return out;
}

export function sortedVideoIds(videos) {
  const ts = (v) => {
    const t = Date.parse(v.publishedAt ?? "");
    return Number.isNaN(t) ? -Infinity : t;
  };
  return Object.keys(videos).sort((a, b) => {
    const ta = ts(videos[a]);
    const tb = ts(videos[b]);
    if (ta !== tb) return ta < tb ? 1 : -1;
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

/** Semantic equality of the videos maps (key order and formatting ignored). */
export function videosEqual(a, b) {
  const ka = Object.keys(a ?? {});
  const kb = Object.keys(b ?? {});
  if (ka.length !== kb.length) return false;
  return ka.every((k) => k in b && JSON.stringify(canonicalEntry(a[k])) === JSON.stringify(canonicalEntry(b[k])));
}

/**
 * Build the file text. Preserves other top-level keys (e.g. _note) in their original order.
 * updatedAt is refreshed only when `changed` is true.
 */
export function serializeVideosDoc(prevDoc, videos, { now, changed }) {
  const prev = prevDoc ?? { schemaVersion: 1 };
  const doc = {};
  for (const k of Object.keys(prev)) doc[k] = prev[k];
  if (!("schemaVersion" in doc)) doc.schemaVersion = 1;
  if (changed || !("updatedAt" in doc)) doc.updatedAt = changed ? now : prev.updatedAt ?? now;
  const sorted = {};
  for (const id of sortedVideoIds(videos)) sorted[id] = canonicalEntry(videos[id]);
  doc.videos = sorted;
  return JSON.stringify(doc, null, 2) + "\n";
}
