// 멤버별 보기: only the member's own songs; group songs only for members in that song's members array.
import { test } from "node:test";
import assert from "node:assert/strict";
import { deriveAll } from "../lib/derive.mjs";
import { filterSongs, memberSongSummary } from "../lib/song-search.mjs";
import { fingerprintRepo } from "../lib/draft-guard.mjs";
import { readJson } from "./load.mjs";

const repo = {
  channels: readJson("data/channels-lock.json"), videos: readJson("data/videos.json"), overrides: readJson("data/overrides.json"),
  ratings: readJson("data/ratings.json"), baseline: readJson("data/baseline/baseline-2026-11-17.json"),
  aiScores: readJson("data/ai-scores.json"),
};
const d = deriveAll(repo);
const GEN4 = ["tokino-meri", "shizuki-toa", "hanayo-hiyori", "kogane-rang"];
const memberKeys = repo.channels.channels.filter((c) => c.type === "member").map((c) => c.key);
const ids = (m) => filterSongs(d.videoRows, { member: m }).map((r) => r.videoId);

test("4기 group song appears only for the four 4기 members", () => {
  for (const id of ["Ei7yWYi7x_E", "EKEts5IShas"]) {
    for (const m of memberKeys) assert.equal(ids(m).includes(id), GEN4.includes(m), `${id} for ${m}`);
  }
});

test("STAR TRAIL (9 members) is not shown for Huya, Kanna or the 4기", () => {
  const members = d.videoRows.find((r) => r.videoId === "v094-E3Pmtk").members;
  for (const m of memberKeys) assert.equal(ids(m).includes("v094-E3Pmtk"), members.includes(m), m);
  for (const m of ["sakihane-fuya", "airi-kanna", ...GEN4]) assert.ok(!ids(m).includes("v094-E3Pmtk"), m);
});

test("every song in a member view lists that member; summary adds up", () => {
  for (const m of memberKeys) {
    const rows = filterSongs(d.videoRows, { member: m });
    assert.ok(rows.every((r) => r.members.includes(m) && (r.listed ?? r.counted)), m);
    const s = memberSongSummary(rows);
    assert.equal(s.soloDuet + s.group + s.stream, s.total, m);
  }
  const mary = memberSongSummary(filterSongs(d.videoRows, { member: "tokino-meri" }));
  assert.ok(mary.soloDuet >= 1 && mary.group >= 2, JSON.stringify(mary));
});

// --- render the real member view with a small fake DOM ---
class FakeNode {}
class FakeText extends FakeNode { constructor(t) { super(); this.text = String(t); } get textContent() { return this.text; } }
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

test("rendered member view: Mary's window shows 4기 group songs after paging, Lize's does not; deep link, onFilterChange, timeline & admin stat work", async () => {
  globalThis.Node = FakeNode;
  globalThis.document = { createElement: (t) => new FakeEl(t), createElementNS: (_n, t) => new FakeEl(t), createTextNode: (t) => new FakeText(t) };
  const prevLoc = globalThis.location;
  delete globalThis.location;
  try {
    const { state } = await import("../app/store.js");
    const { renderMembers, selectMember } = await import("../app/members.js");
    const { PAGE_SIZE } = await import("../app/gallery.js");
    state.repo = { ...repo, fingerprint: fingerprintRepo(repo.ratings, repo.overrides) };

    const cardIds = (root) => all(root, (e) => hasClass(e, "gcard")).map((e) => e.dataset.id);

    // Public mode: Mary starts paginated <= 48, "모두 보기" reveals all songs including 4기 group songs
    selectMember("tokino-meri");
    const maryRoot = new FakeEl("div");
    let filterChanges = 0;
    renderMembers(maryRoot, { onFilterChange: () => { filterChanges += 1; } });
    assert.ok(!maryRoot.textContent.includes("[object"));
    assert.ok(cardIds(maryRoot).length <= PAGE_SIZE, "member view initially paginates at PAGE_SIZE");
    assert.ok(maryRoot.textContent.includes("AI 평가 곡") && maryRoot.textContent.includes("루브릭 반영 곡 수"));
    assert.ok(!maryRoot.textContent.includes("평균 기준 점수"), "public member view hides B stat");

    const allBtn = all(maryRoot, (e) => hasClass(e, "pager-all-btn"))[0];
    if (allBtn) allBtn.click();
    const maryAll = cardIds(maryRoot);
    assert.ok(maryAll.includes("Ei7yWYi7x_E") && maryAll.includes("EKEts5IShas") && maryAll.includes("rKQptWhAvO0"));

    // Category change triggers onFilterChange
    const catSelect = all(maryRoot, (e) => e instanceof FakeEl && e.tag === "select" && e.attrs["aria-label"] === "카테고리")[0];
    catSelect.listeners.change[0]({ target: { value: "official" } });
    assert.equal(filterChanges, 1);
    catSelect.listeners.change[0]({ target: { value: "" } });

    // Deep link to a video beyond PAGE_SIZE auto-expands pages
    selectMember("akane-lize");
    const lizeRoot = new FakeEl("div");
    renderMembers(lizeRoot, { initialVideoId: "v094-E3Pmtk" });
    const lizeCards = cardIds(lizeRoot);
    assert.ok(!lizeCards.includes("Ei7yWYi7x_E") && !lizeCards.includes("EKEts5IShas"));
    assert.ok(lizeCards.includes("v094-E3Pmtk"), "STAR TRAIL is visible in Lize's window when deep-linked");
    assert.ok(all(lizeRoot, (e) => hasClass(e, "timeline-chart")).length === 1, "timeline chart renders for member with >= 2 periods");

    // Admin mode shows legacy B stat
    globalThis.location = { search: "?admin=1" };
    const adminRoot = new FakeEl("div");
    renderMembers(adminRoot);
    assert.ok(adminRoot.textContent.includes("평균 기준 점수 (B)"));
  } finally {
    if (prevLoc === undefined) delete globalThis.location;
    else globalThis.location = prevLoc;
  }
});
