import { test } from "node:test";
import assert from "node:assert/strict";
import { readJson } from "./load.mjs";
import { RUBRIC_ITEMS, deriveAll, computeAiCalibration } from "../lib/derive.mjs";
import {
  computeMemberTimeline,
  computeMostCoveredSongs,
  computeRecentActivity,
  topStrengthsForSong,
} from "../lib/analytics.mjs";

const channels = readJson("data/channels-lock.json");
const videos = readJson("data/videos.json");
const overrides = readJson("data/overrides.json");
const ratings = readJson("data/ratings.json");
const baseline = readJson("data/baseline/baseline-2026-11-17.json");
const realAiScores = readJson("data/ai-scores.json");

const mkItems = (base) => Object.fromEntries(
  RUBRIC_ITEMS.map((it) => [it.key, Math.min(it.max, Math.max(0, (base * it.max) / 10))]),
);

class FakeNode {}
class FakeText extends FakeNode { constructor(t) { super(); this.text = String(t); } get textContent() { return this.text; } }
class FakeEl extends FakeNode {
  constructor(tag, ns = "http://www.w3.org/1999/xhtml") {
    super(); this.tag = tag; this.children = []; this.attrs = {}; this.namespaceURI = ns;
  }
  append(...xs) { for (const x of xs) this.children.push(x instanceof FakeNode ? x : new FakeText(x)); }
  setAttribute(k, v) { this.attrs[k] = v; }
  addEventListener() {}
  get textContent() { return this.children.map((c) => c.textContent).join(""); }
}
const all = (el, pred, out = []) => { if (pred(el)) out.push(el); for (const c of el.children ?? []) all(c, pred, out); return out; };
const hasClass = (el, cls) => el instanceof FakeEl && String(el.attrs.class ?? "").split(/\s+/).includes(cls);

function setupDom() {
  globalThis.Node = FakeNode;
  globalThis.document = {
    createElement: (t) => new FakeEl(t),
    createElementNS: (ns, t) => new FakeEl(t, ns),
    createTextNode: (t) => new FakeText(t),
  };
}

test("computeMemberTimeline: half-year grouping, exclusions, calibration, <2 periods -> null, and zero per-song scores", () => {
  const videoRows = [
    { videoId: "v1", counted: true, groupSong: false, status: "active", members: ["m1"], publishedAt: "2024-03-10T00:00:00Z" },
    { videoId: "v2", counted: true, groupSong: false, status: "active", members: ["m1"], publishedAt: "2024-06-20T00:00:00Z" },
    { videoId: "v3", counted: true, groupSong: false, status: "active", members: ["m1"], publishedAt: "2024-08-05T00:00:00Z" },
    { videoId: "v4", counted: true, groupSong: false, status: "active", members: ["m1"], publishedAt: "2025-02-01T00:00:00Z" },
    // Ignored rows:
    { videoId: "vDel", counted: true, groupSong: false, status: "deleted", members: ["m1"], publishedAt: "2025-09-01T00:00:00Z" },
    { videoId: "vPriv", counted: true, groupSong: false, status: "private", members: ["m1"], publishedAt: "2025-10-01T00:00:00Z" },
    { videoId: "vGrp", counted: true, groupSong: true, status: "active", members: ["m1", "m2", "m3"], publishedAt: "2025-11-01T00:00:00Z" },
    { videoId: "vStream", counted: false, groupSong: false, status: "active", members: ["m1"], publishedAt: "2025-12-01T00:00:00Z" },
    { videoId: "vSkip", counted: true, groupSong: false, status: "active", members: ["m1"], publishedAt: "2026-01-01T00:00:00Z" },
  ];
  const aiScores = {
    videos: {
      v1: { scoredAt: "2026-01-01T00:00:00Z", members: { m1: { items: mkItems(7.0) } } },
      v2: { scoredAt: "2026-01-01T00:00:00Z", members: { m1: { items: mkItems(9.0) } } }, // 2024-H1 avg = 80
      v3: { scoredAt: "2026-01-01T00:00:00Z", members: { m1: { items: mkItems(8.5) } } }, // 2024-H2 = 85
      v4: { scoredAt: "2026-01-01T00:00:00Z", members: { m1: { items: mkItems(9.0) } } }, // 2025-H1 = 90
      vDel: { scoredAt: "2026-01-01T00:00:00Z", members: { m1: { items: mkItems(1.0) } } },
      vPriv: { scoredAt: "2026-01-01T00:00:00Z", members: { m1: { items: mkItems(1.0) } } },
      vGrp: { scoredAt: "2026-01-01T00:00:00Z", members: { m1: { items: mkItems(1.0) } } },
      vStream: { scoredAt: "2026-01-01T00:00:00Z", members: { m1: { items: mkItems(1.0) } } },
      vSkip: { scoredAt: "2026-01-01T00:00:00Z", skipped: "not_singing", members: { m1: { items: mkItems(1.0) } } },
    },
  };

  const tl = computeMemberTimeline("m1", { videoRows, aiScores, ratings: null, aiCalibration: null });
  assert.ok(tl);
  assert.equal(tl.firstPeriod, "2024-H1");
  assert.equal(tl.lastPeriod, "2025-H1");
  assert.equal(tl.totalSongs, 4);
  assert.ok(Math.abs(tl.delta - 10) < 1e-6);
  assert.deepEqual(
    tl.periods.map((p) => ({ period: p.period, n: p.n, total: Math.round(p.total * 10) / 10, deltaFromPrev: p.deltaFromPrev })),
    [
      { period: "2024-H1", n: 2, total: 80, deltaFromPrev: null },
      { period: "2024-H2", n: 1, total: 85, deltaFromPrev: 5 },
      { period: "2025-H1", n: 1, total: 90, deltaFromPrev: 5 },
    ],
  );
  // Zero per-song score arrays exposed
  for (const p of tl.periods) assert.equal("songs" in p, false);

  // < 2 periods -> null
  assert.equal(computeMemberTimeline("m1", { videoRows: [videoRows[0], videoRows[1]], aiScores }), null);
  assert.equal(computeMemberTimeline("m2", { videoRows, aiScores }), null);

  // Real data test
  const d = deriveAll({ channels, videos, overrides, ratings, baseline, aiScores: realAiScores });
  const lizeTl = computeMemberTimeline("akane-lize", { videoRows: d.videoRows, aiScores: realAiScores, ratings });
  assert.ok(lizeTl && lizeTl.periods.length >= 2);
  assert.ok(lizeTl.totalSongs >= lizeTl.periods.length);
});

test("computeMemberTimeline filters by active promptVersion while keeping import-v1 entries", () => {
  const videoRows = [
    { videoId: "p1", counted: true, groupSong: false, status: "active", members: ["m1"], publishedAt: "2024-03-01T00:00:00Z" },
    { videoId: "p2", counted: true, groupSong: false, status: "active", members: ["m1"], publishedAt: "2024-09-01T00:00:00Z" },
    { videoId: "pOld", counted: true, groupSong: false, status: "active", members: ["m1"], publishedAt: "2025-03-01T00:00:00Z" },
    { videoId: "pImp", counted: true, groupSong: false, status: "active", members: ["m1"], publishedAt: "2025-09-01T00:00:00Z" },
  ];
  const aiScores = {
    promptVersion: 3,
    videos: {
      p1: { promptVersion: 3, scoredAt: "2026-01-01T00:00:00Z", members: { m1: { items: mkItems(8.0) } } },
      p2: { promptVersion: 2, scoredAt: "2026-01-01T00:00:00Z", members: { m1: { promptVersion: 3, items: mkItems(8.5) } } },
      pOld: { promptVersion: 2, scoredAt: "2026-01-01T00:00:00Z", members: { m1: { items: mkItems(5.0) } } },
      pImp: { promptVersion: "import-v1", scoredAt: "2026-01-01T00:00:00Z", members: { m1: { items: mkItems(9.0) } } },
    },
  };
  const tl = computeMemberTimeline("m1", { videoRows, aiScores, ratings: null, aiCalibration: null });
  assert.ok(tl);
  assert.deepEqual(
    tl.periods.map((p) => p.period),
    ["2024-H1", "2024-H2", "2025-H2"],
  );
  assert.equal(tl.totalSongs, 3);
});

test("computeMostCoveredSongs: anchored clustering, clean title, official sampleVideoId preference, and real data", () => {
  const rows = [
    { videoId: "s1", title: "만찬가 / 멤버A 노래클립", category: "stream_song", members: ["mA"], listed: true, groupSong: false, publishedAt: "2025-02-01" },
    { videoId: "s2", title: "만찬가 (晩餐歌) - 멤버B Cover", category: "solo_cover", members: ["mB"], listed: true, groupSong: false, publishedAt: "2024-12-01" },
    { videoId: "s3", title: "만찬가", category: "stream_song", members: ["mC"], listed: true, groupSong: false, publishedAt: "2025-03-01" },
    // Same song 2nd official cover newer than s2 -> should win sampleVideoId
    { videoId: "s4", title: "만찬가 Cover 멤버A", category: "solo_cover", members: ["mA"], listed: true, groupSong: false, publishedAt: "2025-04-01" },
    // Unlisted or group song or single-member-only song excluded
    { videoId: "g1", title: "단체곡 테스트", category: "original", members: ["mA", "mB", "mC"], listed: true, groupSong: true, publishedAt: "2025-01-01" },
    { videoId: "u1", title: "제외된곡", category: "solo_cover", members: ["mA"], listed: false, groupSong: false, publishedAt: "2025-01-01" },
    { videoId: "u2", title: "제외된곡", category: "solo_cover", members: ["mB"], listed: false, groupSong: false, publishedAt: "2025-01-02" },
    { videoId: "soloOnly1", title: "혼자부른노래", category: "solo_cover", members: ["mA"], listed: true, groupSong: false, publishedAt: "2025-01-01" },
    { videoId: "soloOnly2", title: "혼자부른노래", category: "stream_song", members: ["mA"], listed: true, groupSong: false, publishedAt: "2025-01-02" },
    // Empty-token title skipped
    { videoId: "empty1", title: "노래방송 클립", category: "stream_song", members: ["mA"], listed: true, groupSong: false, publishedAt: "2025-01-01" },
    { videoId: "empty2", title: "노래방송 커버", category: "stream_song", members: ["mB"], listed: true, groupSong: false, publishedAt: "2025-01-02" },
  ];
  const aliases = { mA: ["멤버A"], mB: ["멤버B"], mC: ["멤버C"] };
  const res = computeMostCoveredSongs(rows, { aliasesOf: (k) => aliases[k] ?? [], minMembers: 2, limit: 8 });
  assert.equal(res.length, 1);
  assert.equal(res[0].title, "만찬가");
  assert.deepEqual(res[0].memberKeys, ["mA", "mB", "mC"]);
  assert.equal(res[0].videoCount, 4);
  assert.equal(res[0].sampleVideoId, "s4");

  // Real data test
  const d = deriveAll({ channels, videos, overrides, ratings, baseline, aiScores: realAiScores });
  const aliasesOf = (k) => {
    const ch = channels.channels.find((x) => x.key === k);
    return ch ? [ch.displayName, ...(ch.aliases ?? [])] : [];
  };
  const realCovered = computeMostCoveredSongs(d.videoRows, { aliasesOf, minMembers: 2, limit: 8 });
  assert.ok(realCovered.length > 0 && realCovered.length <= 8);
  for (const item of realCovered) {
    assert.ok(item.memberKeys.length >= 2 && item.videoCount >= 2);
    assert.ok(item.title.length > 0 && item.sampleVideoId);
  }
});

test("computeRecentActivity: recentUploads (official only) and recentEvaluations (zero numeric scores)", () => {
  const videoRows = [
    { videoId: "st1", title: "Stream Song", category: "stream_song", members: ["m1"], listed: true, publishedAt: "2026-12-30" },
    { videoId: "off1", title: "Official Old", category: "solo_cover", members: ["m1"], listed: true, publishedAt: "2026-12-01" },
    { videoId: "off2", title: "Official New", category: "original", members: ["m2"], listed: true, publishedAt: "2026-12-20" },
    { videoId: "un1", title: "Unlisted", category: "solo_cover", members: ["m1"], listed: false, publishedAt: "2026-12-31" },
  ];
  const aiScores = {
    videos: {
      st1: { scoredAt: "2026-12-31T00:00:00Z", model: "gemini-flash-latest", members: { m1: { items: mkItems(9) } } },
      off1: { scoredAt: "2026-12-29T00:00:00Z", model: "gemini-flash-latest", members: { m1: { items: mkItems(8) } } },
      off2: { scoredAt: "2026-12-30T00:00:00Z", skipped: "not_singing", members: {} },
      un1: { scoredAt: "2026-12-31T12:00:00Z", model: "gemini-flash-latest", members: { m1: { items: mkItems(9) } } },
    },
  };
  const act = computeRecentActivity({ videoRows, aiScores, limit: 6 });
  assert.deepEqual(act.recentUploads.map((u) => u.videoId), ["off2", "off1"]);
  assert.deepEqual(act.recentEvaluations.map((e) => e.videoId), ["st1", "off1"]);
  for (const ev of act.recentEvaluations) {
    assert.deepEqual(Object.keys(ev).sort(), ["category", "members", "model", "scoredAt", "title", "videoId"]);
  }
});

test("topStrengthsForSong: ranks by ratio val/max, pure strings, empty on invalid input", () => {
  const items = mkItems(7.0);
  items.live = 4.9; // 4.9 / 5 = 0.98
  items.tone = 9.2; // 9.2 / 10 = 0.92
  items.vocalization = 13.5; // 13.5 / 15 = 0.90
  assert.deepEqual(topStrengthsForSong(items, 2), ["라이브", "음색"]);
  assert.deepEqual(topStrengthsForSong(items, 3), ["라이브", "음색", "발성"]);
  assert.deepEqual(topStrengthsForSong(null, 2), []);
  assert.deepEqual(topStrengthsForSong({}, 2), []);
  assert.deepEqual(topStrengthsForSong({ ...items, pitch: NaN }, 2), []);
});

test("timelineChart & memberComparisonTable render expected DOM & SVG nodes", async () => {
  setupDom();
  const { timelineChart, memberComparisonTable } = await import("../app/charts.js");

  assert.equal(timelineChart("리제", "akane-lize", null), null);
  const tl = {
    periods: [
      { period: "2024-H2", n: 2, total: 84.5, deltaFromPrev: null },
      { period: "2025-H1", n: 3, total: 87.0, deltaFromPrev: 2.5 },
    ],
    delta: 2.5,
    firstPeriod: "2024-H2",
    lastPeriod: "2025-H1",
    totalSongs: 5,
  };
  const chartEl = timelineChart("아카네 리제", "akane-lize", tl);
  assert.ok(hasClass(chartEl, "timeline-chart"));
  assert.ok(all(chartEl, (e) => hasClass(e, "trend-badge") && e.textContent.includes("+2.5")).length === 1);
  assert.equal(all(chartEl, (e) => e instanceof FakeEl && e.tag === "polyline" && hasClass(e, "timeline-line")).length, 1);
  assert.equal(all(chartEl, (e) => e instanceof FakeEl && e.tag === "polygon" && hasClass(e, "timeline-area")).length, 1);
  const dots = all(chartEl, (e) => e instanceof FakeEl && e.tag === "circle" && hasClass(e, "timeline-dot"));
  assert.equal(dots.length, 2);
  assert.ok(dots[0].textContent.includes("2024-H2: 84.5 (2곡)"));
  assert.ok(dots[1].textContent.includes("2025-H1: 87.0 (3곡)"));

  const d = deriveAll({ channels, videos, overrides, ratings, baseline, aiScores: realAiScores });
  const cardA = d.memberCards[0];
  const cardB = d.memberCards[1];
  assert.equal(memberComparisonTable(cardA, cardA), null);
  const cmpEl = memberComparisonTable(cardA, cardB);
  assert.ok(hasClass(cmpEl, "compare-table-wrap"));
  const rows = all(cmpEl, (e) => e instanceof FakeEl && e.tag === "tr");
  assert.equal(rows.length, 12); // header + 10 rubric items + total row
  assert.ok(cmpEl.textContent.includes(`${cardA.displayName} 우세:`));
  assert.ok(cmpEl.textContent.includes(`${cardB.displayName} 우세:`));
});
