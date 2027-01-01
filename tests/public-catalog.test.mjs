import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { ROOT, readJson } from "./load.mjs";
import { deriveAll } from "../lib/derive.mjs";
import { fingerprintRepo } from "../lib/draft-guard.mjs";
import { buildPublicCatalog } from "../scripts/build-public-catalog.mjs";

class FakeNode {}
class FakeText extends FakeNode {
  constructor(t) { super(); this.text = String(t); }
  get textContent() { return this.text; }
}
class FakeEl extends FakeNode {
  constructor(tag) {
    super();
    this.tag = tag;
    this.children = [];
    this.attrs = {};
    this.dataset = {};
    this.listeners = {};
    this.namespaceURI = "http://www.w3.org/1999/xhtml";
  }
  append(...xs) { for (const x of xs) this.children.push(x instanceof FakeNode ? x : new FakeText(x)); }
  get firstChild() { return this.children[0] ?? null; }
  removeChild(c) { this.children.splice(this.children.indexOf(c), 1); }
  setAttribute(k, v) { this.attrs[k] = v; if (k.startsWith("data-")) this.dataset[k.slice(5)] = v; }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  set textContent(t) { this.children = [new FakeText(t)]; }
  get textContent() { return this.children.map((c) => c.textContent).join(""); }
}
const allEls = (el, pred, out = []) => {
  if (pred(el)) out.push(el);
  for (const c of el.children ?? []) allEls(c, pred, out);
  return out;
};

test("buildPublicCatalog matches full videos.json deriveAll output and shrinks payload under 25%", () => {
  const channels = readJson("data/channels-lock.json");
  const fullVideos = readJson("data/videos.json");
  const overrides = readJson("data/overrides.json");
  const ratings = readJson("data/ratings.json");
  const baseline = readJson("data/baseline/baseline-2026-11-17.json");
  const aiScores = readJson("data/ai-scores.json");

  const catalog = buildPublicCatalog({ videos: fullVideos, overrides, channels });
  assert.equal(catalog.schemaVersion, 1);
  assert.equal(catalog.updatedAt, fullVideos.updatedAt);
  assert.equal(catalog.totalCollectedVideos, Object.keys(fullVideos.videos).length);

  // Key order preserved relative to full videos.json
  const catalogKeys = Object.keys(catalog.videos);
  const fullKeys = Object.keys(fullVideos.videos).filter((k) => k in catalog.videos);
  assert.deepEqual(catalogKeys, fullKeys);

  const fullDerived = deriveAll({ channels, videos: fullVideos, overrides, ratings, baseline, aiScores });
  const catalogDerived = deriveAll({ channels, videos: catalog, overrides, ratings, baseline, aiScores });

  assert.equal(catalogDerived.uniqueVideos, fullDerived.uniqueVideos);
  assert.equal(catalogDerived.totalSlots, fullDerived.totalSlots);
  assert.equal(catalogDerived.deletedCount, fullDerived.deletedCount);
  assert.deepEqual(catalogDerived.memberCards, fullDerived.memberCards);
  assert.deepEqual(catalogDerived.reviewQueue, fullDerived.reviewQueue);
  assert.deepEqual(catalogDerived.baselineDiff, fullDerived.baselineDiff);

  const fullListed = fullDerived.videoRows.filter((r) => r.listed);
  const catalogListed = catalogDerived.videoRows.filter((r) => r.listed);
  assert.deepEqual(catalogListed, fullListed);

  // Disk artifact matches buildPublicCatalog and is < 25% of data/videos.json size
  const catalogPath = path.join(ROOT, "data", "public-catalog.json");
  const videosPath = path.join(ROOT, "data", "videos.json");
  const diskCatalog = JSON.parse(readFileSync(catalogPath, "utf8"));
  assert.deepEqual(diskCatalog, catalog);

  const catalogSize = statSync(catalogPath).size;
  const videosSize = statSync(videosPath).size;
  assert.ok(catalogSize < videosSize * 0.25, `expected ${catalogSize} < 25% of ${videosSize}`);
});

test("songSearchSection debounces oninput (~120ms) and reuses cached metadata across searches", async () => {
  const prevNode = globalThis.Node;
  const prevDocument = globalThis.document;
  globalThis.Node = FakeNode;
  globalThis.document = {
    createElement: (t) => new FakeEl(t),
    createElementNS: (_n, t) => new FakeEl(t),
    createTextNode: (t) => new FakeText(t),
  };

  try {
    const { state } = await import("../app/store.js");
    const { songSearchSection } = await import("../app/song-search.js");

    const channels = readJson("data/channels-lock.json");
    const catalog = readJson("data/public-catalog.json");
    const overrides = readJson("data/overrides.json");
    const ratings = readJson("data/ratings.json");
    const baseline = readJson("data/baseline/baseline-2026-11-17.json");
    const aiScores = readJson("data/ai-scores.json");

    let videoMapEnumerations = 0;
    const proxiedVideosMap = new Proxy(catalog.videos, {
      ownKeys(target) {
        videoMapEnumerations++;
        return Reflect.ownKeys(target);
      },
    });
    const trackedCatalog = { ...catalog, videos: proxiedVideosMap };

    const repo = { channels, videos: trackedCatalog, overrides, ratings, baseline, aiScores };
    state.repo = { ...repo, fingerprint: fingerprintRepo(ratings, overrides) };
    const d = deriveAll({ channels, videos: catalog, overrides, ratings, baseline, aiScores });

    const sec = songSearchSection(d);
    const getRows = () => allEls(sec, (e) => e instanceof FakeEl && String(e.attrs.class ?? "").split(" ").includes("song-row"));
    const searchInput = allEls(sec, (e) => e instanceof FakeEl && e.tag === "input" && e.attrs.type === "search")[0];
    const catSelect = allEls(sec, (e) => e instanceof FakeEl && e.tag === "select" && e.attrs["aria-label"] === "카테고리 선택")[0];

    const initialCount = getRows().length;
    assert.ok(initialCount > 0);
    assert.equal(videoMapEnumerations, 1, "metadata extracted once on initial render");

    // Select onchange remains synchronous and hits cached metadata
    catSelect.listeners.change[0]({ target: { value: "" } });
    const allCount = getRows().length;
    assert.ok(allCount > initialCount);
    assert.equal(videoMapEnumerations, 1, "category switch reuses cached metadata");
    catSelect.listeners.change[0]({ target: { value: "official" } });
    assert.equal(getRows().length, initialCount);

    // Pick a previousTitle to verify altTitles are preserved in cache
    const renamedEntry = Object.values(catalog.videos).find((v) => v.previousTitles?.length && d.videoRows.some((r) => r.videoId === v.videoId && r.listed && r.category !== "stream_song"));
    assert.ok(renamedEntry, "at least one official song with previousTitles exists");
    const prevTitleQuery = renamedEntry.previousTitles[0];

    // Text oninput is debounced (~120ms), not synchronous
    searchInput.listeners.input[0]({ target: { value: "__no_such_song_xyz_98765__" } });
    assert.equal(getRows().length, initialCount, "oninput must not filter synchronously");

    // Rapid second keystroke resets the debounce timer
    await new Promise((r) => setTimeout(r, 50));
    searchInput.listeners.input[0]({ target: { value: prevTitleQuery } });
    assert.equal(getRows().length, initialCount, "timer reset on second keystroke");

    await new Promise((r) => setTimeout(r, 170));
    const afterSearchRows = getRows();
    assert.ok(afterSearchRows.length >= 1 && afterSearchRows.length < initialCount, "debounced search updates DOM after ~120ms");
    assert.equal(videoMapEnumerations, 1, "metadata cache reused across searches");

    // Reset query and wait for debounce so shared module filter state stays clean
    searchInput.listeners.input[0]({ target: { value: "" } });
    await new Promise((r) => setTimeout(r, 170));
    assert.equal(getRows().length, initialCount);
    assert.equal(videoMapEnumerations, 1);

    // Safe empty fallback when state.repo.videos is absent
    state.repo = { ...state.repo, videos: null };
    catSelect.listeners.change[0]({ target: { value: "official" } });
    assert.equal(getRows().length, initialCount);
  } finally {
    globalThis.Node = prevNode;
    globalThis.document = prevDocument;
  }
});

test("store loadAll loads public-catalog.json by default, falls back to videos.json, and uses videos.json in ?admin", async () => {
  const prevFetch = globalThis.fetch;
  const prevLocation = globalThis.location;
  const stubPayload = (url) => {
    if (url.includes("channels-lock.json")) return { channels: [] };
    if (url.includes("public-catalog.json")) return { schemaVersion: 1, updatedAt: null, totalCollectedVideos: 1, videos: { a: { videoId: "a", title: "pub" } } };
    if (url.includes("videos.json")) return { schemaVersion: 1, updatedAt: null, videos: { b: { videoId: "b", title: "full" } } };
    if (url.includes("overrides.json")) return { schemaVersion: 1, videos: {} };
    if (url.includes("ratings.json")) return { schemaVersion: 1, memberRubric: {}, videoRatings: {} };
    return null;
  };

  try {
    const { loadAll, state } = await import("../app/store.js");

    // 1) Public mode loads public-catalog.json
    const seenPublic = [];
    globalThis.location = { search: "" };
    globalThis.fetch = async (url) => {
      seenPublic.push(url);
      const body = stubPayload(url);
      if (!body) return { ok: false, status: 404 };
      return { ok: true, status: 200, json: async () => body };
    };
    await loadAll();
    assert.ok(seenPublic.includes("./data/public-catalog.json"));
    assert.ok(!seenPublic.includes("./data/videos.json"));
    assert.ok("a" in state.repo.videos.videos);

    // 2) Public mode falls back to videos.json if public-catalog.json is missing
    const seenFallback = [];
    globalThis.fetch = async (url) => {
      seenFallback.push(url);
      if (url.includes("public-catalog.json")) return { ok: false, status: 404 };
      const body = stubPayload(url);
      if (!body) return { ok: false, status: 404 };
      return { ok: true, status: 200, json: async () => body };
    };
    await loadAll();
    assert.ok(seenFallback.includes("./data/public-catalog.json"));
    assert.ok(seenFallback.includes("./data/videos.json"));
    assert.ok("b" in state.repo.videos.videos);

    // 3) Admin mode loads videos.json directly
    const seenAdmin = [];
    globalThis.location = { search: "?admin=1" };
    globalThis.fetch = async (url) => {
      seenAdmin.push(url);
      const body = stubPayload(url);
      if (!body) return { ok: false, status: 404 };
      return { ok: true, status: 200, json: async () => body };
    };
    await loadAll();
    assert.ok(!seenAdmin.includes("./data/public-catalog.json"));
    assert.ok(seenAdmin.includes("./data/videos.json"));
    assert.ok("b" in state.repo.videos.videos);
  } finally {
    globalThis.fetch = prevFetch;
    globalThis.location = prevLocation;
  }
});
