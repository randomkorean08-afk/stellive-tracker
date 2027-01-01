// UI overhaul: song-only preview viewer, no manual scoring UI, curator tools behind ?admin=1.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import path from "node:path";
import { ROOT, readJson } from "./load.mjs";
import { fingerprintRepo } from "../lib/draft-guard.mjs";

const appDir = path.join(ROOT, "app");
const src = (f) => readFileSync(path.join(appDir, f), "utf8");

test("no manual scoring UI: scoring view removed, no range sliders anywhere in app/", () => {
  assert.ok(!existsSync(path.join(appDir, "scoring.js")));
  for (const f of readdirSync(appDir).filter((x) => x.endsWith(".js"))) assert.ok(!/type:\s*"range"/.test(src(f)), f);
  const main = src("main.js");
  assert.ok(!/"scoring"/.test(main) && !/"채점"/.test(main));
});

test("public tabs are dashboard + gallery; curator tabs only with ?admin", () => {
  const main = src("main.js");
  assert.match(main, /\["gallery", "노래 갤러리"\]/);
  assert.match(main, /ADMIN \? \[\["review"/);
});

test("song search and gallery never offer a 'show hidden' toggle", () => {
  for (const f of ["gallery.js", "song-search.js"]) assert.ok(!/includeHidden:\s*true|검토 대기·제외 포함/.test(src(f)), f);
});

// --- render the real gallery with a small fake DOM and real data ---
class FakeNode {}
class FakeText extends FakeNode { constructor(t) { super(); this.text = String(t); this.parent = null; } get textContent() { return this.text; } }
class FakeEl extends FakeNode {
  constructor(tag) {
    super(); this.tag = tag; this.children = []; this.attrs = {}; this.dataset = {}; this.listeners = {}; this.namespaceURI = "http://www.w3.org/1999/xhtml";
    const cls = new Set(); this.classList = { add: (c) => cls.add(c), remove: (c) => cls.delete(c), toggle: (c, on) => ((on ?? !cls.has(c)) ? cls.add(c) : cls.delete(c)), contains: (c) => cls.has(c) };
  }
  append(...xs) { for (const x of xs) this.children.push(x instanceof FakeNode ? x : new FakeText(x)); }
  get firstChild() { return this.children[0] ?? null; }
  removeChild(c) { this.children.splice(this.children.indexOf(c), 1); }
  setAttribute(k, v) { this.attrs[k] = v; if (k.startsWith("data-")) this.dataset[k.slice(5)] = v; }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  click() { for (const fn of this.listeners.click ?? []) fn({ currentTarget: this, target: this }); }
  scrollIntoView() {}
  set textContent(t) { this.children = [new FakeText(t)]; }
  get textContent() { return this.children.map((c) => c.textContent).join(""); }
}
const all = (el, pred, out = []) => { if (pred(el)) out.push(el); for (const c of el.children ?? []) all(c, pred, out); return out; };
const hasClass = (el, cls) => el instanceof FakeEl && String(el.attrs.class ?? "").split(/\s+/).includes(cls);
const selectedOptionValue = (sel) => {
  const opt = all(sel, (e) => e instanceof FakeEl && e.tag === "option" && e.selected === true)[0];
  return opt?.value;
};

test("gallery paginates at 48, expands via 더 보기 / 모두 보기, switches categories cleanly, and deep-links via openInGallery", async () => {
  globalThis.Node = FakeNode;
  globalThis.document = { createElement: (t) => new FakeEl(t), createElementNS: (_n, t) => new FakeEl(t), createTextNode: (t) => new FakeText(t) };
  const { state } = await import("../app/store.js");
  const { renderGallery, openInGallery, PAGE_SIZE } = await import("../app/gallery.js");
  const { deriveAll } = await import("../lib/derive.mjs");
  const repo = {
    channels: readJson("data/channels-lock.json"), videos: readJson("data/videos.json"), overrides: readJson("data/overrides.json"),
    ratings: readJson("data/ratings.json"), baseline: readJson("data/baseline/baseline-2026-11-17.json"),
  };
  state.repo = { ...repo, fingerprint: fingerprintRepo(repo.ratings, repo.overrides) };
  const d = deriveAll(repo);
  const rowOf = new Map(d.videoRows.map((r) => [r.videoId, r]));
  const OFFICIAL = new Set(["solo_cover", "collab_cover", "live_special", "original"]);
  const listedRows = d.videoRows.filter((r) => r.listed);
  const music = new Set(listedRows.map((r) => r.videoId));
  const officialIds = new Set(listedRows.filter((r) => OFFICIAL.has(r.category)).map((r) => r.videoId));
  const streamIds = new Set(listedRows.filter((r) => r.category === "stream_song").map((r) => r.videoId));
  const { collapseDuplicateClips } = await import("../lib/clip-dedupe.mjs");
  const aliasesOf = (k) => { const c = repo.channels.channels.find((x) => x.key === k); return c ? [c.displayName, ...(c.aliases ?? [])] : []; };
  const views = Object.fromEntries(Object.values(repo.videos.videos).filter((v) => typeof v.viewCount === "number").map((v) => [v.videoId, v.viewCount]));
  const { hidden } = collapseDuplicateClips(listedRows, { views, aliasesOf });
  const shorts = Object.values(repo.videos.videos).filter((v) => v.isShort === true).map((v) => v.videoId);
  const getCards = (el) => all(el, (e) => hasClass(e, "gcard"));

  const root = new FakeEl("div");
  renderGallery(root);

  const catSelect = all(root, (e) => e instanceof FakeEl && e.tag === "select" && e.attrs["aria-label"] === "카테고리")[0];
  assert.ok(catSelect, "category select rendered");
  assert.equal(selectedOptionValue(catSelect), "official", "default category is official");

  const initialCards = getCards(root);
  assert.equal(initialCards.length, Math.min(PAGE_SIZE, officialIds.size), "initial gallery renders <= PAGE_SIZE cards");
  assert.ok(all(root, (e) => hasClass(e, "gallery-pager")).length === 1, "pager rendered when total > PAGE_SIZE");

  // Click "더 보기"
  const moreBtn = all(root, (e) => hasClass(e, "pager-more-btn"))[0];
  assert.ok(moreBtn && moreBtn.textContent.includes("더 보기"));
  moreBtn.click();
  assert.equal(getCards(root).length, Math.min(PAGE_SIZE * 2, officialIds.size));

  // Click "모두 보기"
  const allBtn = all(root, (e) => hasClass(e, "pager-all-btn"))[0];
  assert.ok(allBtn && allBtn.textContent.includes("모두 보기"));
  allBtn.click();

  const officialCards = getCards(root);
  assert.equal(officialCards.length, officialIds.size, "모두 보기 renders all listed official songs");
  assert.equal(new Set(officialCards.map((c) => c.dataset.id)).size, officialIds.size, "zero duplicate cards");
  assert.equal(all(root, (e) => hasClass(e, "gallery-pager")).length, 0, "pager hidden once all cards shown");
  assert.equal(officialCards.filter((c) => rowOf.get(c.dataset.id)?.category === "stream_song").length, 0, "zero stream_song cards by default");
  for (const c of officialCards) assert.ok(OFFICIAL.has(rowOf.get(c.dataset.id)?.category), `non-official card ${c.dataset.id}`);
  assert.ok(shorts.every((id) => !officialCards.some((c) => c.dataset.id === id)), "no Shorts in official view");
  assert.ok(all(root, (e) => e instanceof FakeEl && e.attrs.class === "card preview").length === 1, "preview panel present");
  assert.ok(!root.textContent.includes("[object") && !/\bnull\b/.test(root.textContent));
  assert.ok(all(root, (e) => e instanceof FakeEl && e.tag === "input" && e.attrs.type === "range").length === 0, "no sliders");

  // Switching category to "" (전체) resets pagination to PAGE_SIZE, and 모두 보기 shows all listed songs with duplicates folded
  catSelect.listeners.change[0]({ target: { value: "" } });
  assert.equal(getCards(root).length, Math.min(PAGE_SIZE, music.size - hidden.size));
  all(root, (e) => hasClass(e, "pager-all-btn"))[0].click();
  const allCards = getCards(root);
  assert.equal(allCards.length, music.size - hidden.size, "one card per listed song video, same-stage duplicate clips folded");
  for (const c of allCards) assert.ok(!hidden.has(c.dataset.id), `folded duplicate shown ${c.dataset.id}`);
  for (const c of allCards) assert.ok(music.has(c.dataset.id), `non-music card ${c.dataset.id}`);
  assert.ok(shorts.every((id) => !allCards.some((c) => c.dataset.id === id)), "no Shorts in gallery");

  // Switching category to "stream_song" shows only stream_song cards
  catSelect.listeners.change[0]({ target: { value: "stream_song" } });
  if (streamIds.size - hidden.size > PAGE_SIZE) {
    assert.equal(getCards(root).length, PAGE_SIZE);
    all(root, (e) => hasClass(e, "pager-all-btn"))[0].click();
  }
  const streamCards = getCards(root);
  assert.ok(streamCards.length > 0 && streamCards.length === streamIds.size - hidden.size);
  for (const c of streamCards) assert.equal(rowOf.get(c.dataset.id)?.category, "stream_song", `non-stream card ${c.dataset.id}`);

  // openInGallery on a deep stream_song (> index 48) switches category from official to "" and expands page so card & preview render
  catSelect.listeners.change[0]({ target: { value: "official" } });
  const collapsedAll = collapseDuplicateClips(listedRows, { views, aliasesOf }).rows;
  const deepStream = collapsedAll.find((r, i) => i >= PAGE_SIZE && r.category === "stream_song");
  assert.ok(deepStream, "found a stream_song beyond PAGE_SIZE");
  openInGallery(deepStream.videoId);
  const rootAfterOpen = new FakeEl("div");
  renderGallery(rootAfterOpen);
  const catAfterOpen = all(rootAfterOpen, (e) => e instanceof FakeEl && e.tag === "select" && e.attrs["aria-label"] === "카테고리")[0];
  assert.equal(selectedOptionValue(catAfterOpen), "", "openInGallery switches category to 전체 for stream_song");
  const previewTitle = all(rootAfterOpen, (e) => hasClass(e, "ptitle"))[0];
  assert.equal(previewTitle?.textContent, deepStream.title);
  assert.ok(getCards(rootAfterOpen).some((c) => c.dataset.id === deepStream.videoId && (hasClass(c, "on") || c.classList.contains("on"))), "deep-linked card rendered and highlighted");

  // Restore default category
  catAfterOpen.listeners.change[0]({ target: { value: "official" } });
});

test("songSearchSection defaults to official releases and switching to 전체 includes stream_song", async () => {
  globalThis.Node = FakeNode;
  globalThis.document = { createElement: (t) => new FakeEl(t), createElementNS: (_n, t) => new FakeEl(t), createTextNode: (t) => new FakeText(t) };
  const { state } = await import("../app/store.js");
  const { songSearchSection } = await import("../app/song-search.js");
  const { deriveAll } = await import("../lib/derive.mjs");
  const repo = {
    channels: readJson("data/channels-lock.json"), videos: readJson("data/videos.json"), overrides: readJson("data/overrides.json"),
    ratings: readJson("data/ratings.json"), baseline: readJson("data/baseline/baseline-2026-11-17.json"),
  };
  state.repo = { ...repo, fingerprint: fingerprintRepo(repo.ratings, repo.overrides) };
  const d = deriveAll(repo);
  const OFFICIAL = new Set(["solo_cover", "collab_cover", "live_special", "original"]);
  const listedRows = d.videoRows.filter((r) => r.listed);
  const officialCount = listedRows.filter((r) => OFFICIAL.has(r.category)).length;
  const streamCount = listedRows.filter((r) => r.category === "stream_song").length;
  assert.ok(streamCount > 0, "fixture/data has stream_song rows");

  const sec = songSearchSection(d);
  const catSelect = all(sec, (e) => e instanceof FakeEl && e.tag === "select" && e.attrs["aria-label"] === "카테고리 선택")[0];
  assert.ok(catSelect, "song search category select rendered");
  assert.equal(selectedOptionValue(catSelect), "official", "default category is official");

  const getRows = () => all(sec, (e) => e instanceof FakeEl && String(e.attrs.class ?? "").split(" ").includes("song-row"));
  const defaultRows = getRows();
  assert.equal(defaultRows.length, officialCount, "default song search shows only official rows");
  assert.ok(!defaultRows.some((r) => all(r, (e) => e instanceof FakeEl && String(e.attrs.class ?? "").includes("badge") && e.textContent.includes("방송노래")).length > 0), "zero stream_song rows in default search");

  catSelect.listeners.change[0]({ target: { value: "" } });
  const allRows = getRows();
  assert.equal(allRows.length, listedRows.length, "switching to 전체 shows all listed rows including stream_song");

  // Restore default category
  catSelect.listeners.change[0]({ target: { value: "official" } });
});
