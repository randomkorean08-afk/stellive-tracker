// 노래 갤러리 + 멤버별 보기: song preview & archive viewer (read-only; no manual scoring).
// Shows listed song videos only (official music + 방송노래). Shorts, chat clips, stream VODs, excluded and
// review-pending videos never appear. Same-stage duplicate 방송노래 clips are folded under the most-viewed one.
import { h, clear, fmt1, add } from "./dom.js";
import { derived, state } from "./store.js";
import { CATEGORIES } from "../lib/derive.mjs";
import { topStrengthsForSong } from "../lib/analytics.mjs";
import { CATEGORY_FILTERS, SORT_OPTIONS, filterSongs, sortSongs, formatDateOnly, formatViews } from "../lib/song-search.mjs";
import { collapseDuplicateClips } from "../lib/clip-dedupe.mjs";

const FAV_KEY = "stellive-tracker:favorites:v1";
export const PAGE_SIZE = 48;
const CONF_LABELS = { high: "신뢰도 높음", medium: "신뢰도 보통", low: "신뢰도 낮음" };

function loadFavorites() {
  try {
    const raw = globalThis.localStorage?.getItem(FAV_KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? new Set(arr.filter((x) => typeof x === "string")) : new Set();
  } catch {
    return new Set();
  }
}

function saveFavorites(set) {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(FAV_KEY, JSON.stringify([...set]));
  } catch {
    // ignore storage errors in restricted contexts
  }
}

export const memberName = (k) => state.repo?.channels?.channels?.find((c) => c.key === k)?.displayName ?? k;
const memberAliases = (k) => {
  const c = state.repo?.channels?.channels?.find((x) => x.key === k);
  return c ? [c.displayName, ...(c.aliases ?? [])] : [];
};
const catLabel = (k) => CATEGORIES.find((c) => c.key === k)?.label ?? k;
const noEvalLabel = (r) => (r.category === "stream_song" ? "방송노래" : r.groupSong ? "단체곡" : null); // 평가 제외 대상
const thumb = (id, q = "hqdefault") => `https://i.ytimg.com/vi/${encodeURIComponent(id)}/${q}.jpg`;

const isAdmin = () => new URLSearchParams(globalThis.location?.search ?? "").has("admin");
const sortOptions = () => (isAdmin() ? SORT_OPTIONS : SORT_OPTIONS.filter((o) => o.key !== "score"));

/** Per-view state, kept across re-renders. */
export const newBrowserState = (member = "", category = "") => ({
  f: { member, category, query: "", sort: "newest" },
  selectedId: null,
  playing: false,
  showDups: false,
  favOnly: false,
  visibleCount: PAGE_SIZE,
});
const galleryState = newBrowserState("", "official");

/** Open a specific video in the gallery preview (e.g. from another tab). */
export function openInGallery(id) {
  if (galleryState.f.category === "official" && state.repo) {
    const row = derived().videoRows.find((r) => r.videoId === id);
    if (row?.category === "stream_song") galleryState.f.category = "";
  }
  galleryState.selectedId = id;
  galleryState.playing = false;
}

/** Apply URL hash parameters to galleryState safely. */
export function applyGalleryHash({ member, category, videoId } = {}) {
  if (member !== undefined) {
    galleryState.f.member = member || "";
    galleryState.visibleCount = PAGE_SIZE;
  }
  if (category !== undefined && category !== null && CATEGORY_FILTERS.some((c) => c.key === category)) {
    galleryState.f.category = category;
    galleryState.visibleCount = PAGE_SIZE;
  }
  if (videoId) {
    if (state.repo) {
      const row = derived().videoRows.find((r) => r.videoId === videoId);
      if (galleryState.f.category === "official" && row?.category === "stream_song") galleryState.f.category = "";
      if (member === undefined && galleryState.f.member && row && !row.members.includes(galleryState.f.member)) {
        galleryState.f.member = "";
      }
    }
    galleryState.selectedId = videoId;
    galleryState.playing = false;
  }
}

/**
 * Song browser: preview + filters + card grid. opts.fixedMember locks the member filter (멤버별 보기);
 * group songs then appear only if that member is in the song's members array.
 */
export function renderSongBrowser(root, st, { fixedMember = null, precomputed = null, note = null, onSelectVideo = null, onFilterChange = null } = {}) {
  const d = derived();
  const favs = loadFavorites();
  const vids = state.repo?.videos?.videos ?? {};
  const views = {};
  const altTitles = {};
  for (const [id, v] of Object.entries(vids)) {
    if (typeof v.viewCount === "number") views[id] = v.viewCount;
    if (v.previousTitles?.length) altTitles[id] = v.previousTitles;
  }
  const cardOf = new Map(d.memberCards.map((c) => [c.key, c]));
  const rowOf = new Map(d.videoRows.map((r) => [r.videoId, r]));
  if (fixedMember) st.f.member = fixedMember;
  if (!Number.isFinite(st.visibleCount) || st.visibleCount < PAGE_SIZE) st.visibleCount = PAGE_SIZE;

  const preview = h("section", { class: "card preview", "aria-live": "polite" });
  const count = h("p", { class: "muted small" });
  const grid = h("div", { class: "gallery" });
  const pager = h("div", { class: "gallery-pager-wrap" });
  let currentRows = [];
  const starOf = new Map();

  const metaLine = (r) => {
    const v = formatViews(views[r.videoId]);
    return `${catLabel(r.category)} · ${formatDateOnly(r.publishedAt)}${v ? ` · 조회수 ${v}` : ""}`;
  };

  function paintPreview() {
    clear(preview);
    const r = st.selectedId ? rowOf.get(st.selectedId) : null;
    if (!r || !(r.listed ?? r.counted)) { add(preview, h("p", { class: "muted" }, "아래 목록에서 노래 영상을 선택하면 여기에서 미리 볼 수 있습니다.")); return; }
    const id = r.videoId;
    const player = st.playing
      ? h("iframe", { class: "player", src: `https://www.youtube-nocookie.com/embed/${encodeURIComponent(id)}?autoplay=1&rel=0`,
          title: r.title, allow: "autoplay; encrypted-media; picture-in-picture", allowfullscreen: true })
      : h("button", { type: "button", class: "poster", "aria-label": `${r.title} 재생`, onclick: () => { st.playing = true; paintPreview(); } },
          h("img", { alt: "", src: thumb(id, "maxresdefault"), onerror: (e) => { if (!e.target.src.includes("hqdefault")) e.target.src = thumb(id); } }),
          h("span", { class: "play" }, "▶"));
    const ne = noEvalLabel(r);
    const scoreBadges = ne ? [h("span", { class: "badge muted", title: "단체곡·방송노래는 개별 보컬 평가 대상이 아닙니다 (감상·조회수 정렬용)" }, `${ne} · 평가 제외`)] : [];
    const v = vids[id];
    const isFav = favs.has(id);
    const favBtn = h("button", {
      type: "button",
      class: `small-btn fav-btn${isFav ? " on" : ""}`,
      "aria-pressed": String(isFav),
      onclick: () => {
        if (favs.has(id)) favs.delete(id);
        else favs.add(id);
        saveFavorites(favs);
        if (st.favOnly) {
          paintGrid();
        } else {
          const nowFav = favs.has(id);
          favBtn.textContent = nowFav ? "★ 즐겨찾기됨" : "☆ 즐겨찾기";
          favBtn.setAttribute("aria-pressed", String(nowFav));
          favBtn.setAttribute("class", `small-btn fav-btn${nowFav ? " on" : ""}`);
          favBtn.classList?.toggle("on", nowFav);
          const starEl = starOf.get(id);
          if (starEl) {
            starEl.textContent = nowFav ? "★" : "";
            starEl.setAttribute("class", `fav-star${nowFav ? " on" : ""}`);
            starEl.classList?.toggle("on", nowFav);
          }
        }
      },
    }, isFav ? "★ 즐겨찾기됨" : "☆ 즐겨찾기");

    const aiVideo = state.repo?.aiScores?.videos?.[id];
    const aiMembers = aiVideo?.members;
    const rationales = aiMembers
      ? r.members
          .map((m) => {
            const entry = aiMembers[m];
            const txt = entry?.rationale;
            return typeof txt === "string" && txt.trim()
              ? { member: m, text: txt.trim(), entry }
              : null;
          })
          .filter(Boolean)
      : [];

    const scoredDate = aiVideo?.scoredAt ? formatDateOnly(aiVideo.scoredAt) : null;
    const modelDateText = [aiVideo?.model, scoredDate && scoredDate !== "-" ? scoredDate : null].filter(Boolean).join(" · ");

    add(preview,
      h("div", { class: `player-wrap${st.playing ? " is-playing" : ""}` }, player),
      h("div", { class: "preview-head" },
        h("h3", { class: "ptitle" }, r.title),
        favBtn,
      ),
      h("div", { class: "chips" }, r.members.map((m) => {
        const c = cardOf.get(m);
        return h("span", { class: "chip", title: c?.rubricTotal != null ? `루브릭 A ${fmt1(c.rubricTotal)} (${c.grade}) · Gemini AI 평가` : null },
          memberName(m), c?.grade ? h("span", { class: "tiny muted" }, ` ${c.grade}`) : null);
      })),
      h("p", { class: "small muted" }, metaLine(r)),
      v?.manual?.uploader ? h("p", { class: "tiny muted" }, `클립 출처: ${v.manual.uploader}${v.manual.song ? ` · 곡: ${v.manual.song}` : ""}`) : null,
      scoreBadges.length ? h("div", { class: "badges" }, scoreBadges) : null,
      rationales.length
        ? h("details", { class: "rationale-box" },
            h("summary", {}, "Gemini AI 보컬 감상평"),
            rationales.map((item) => {
              const confLabel = CONF_LABELS[item.entry?.confidence] ?? null;
              const strengths = topStrengthsForSong(item.entry?.items, 2);
              return h("div", { class: "rationale-entry" },
                h("div", { class: "rationale-meta" },
                  h("strong", { class: "small" }, memberName(item.member)),
                  confLabel ? h("span", { class: `badge conf-${item.entry.confidence}` }, confLabel) : null,
                  h("span", { class: "badge" }, catLabel(r.category)),
                  modelDateText ? h("span", { class: "tiny muted" }, modelDateText) : null,
                  strengths.length ? h("span", { class: "strength-tag" }, `강점: ${strengths.join(" · ")}`) : null,
                ),
                h("p", { class: "rationale-item small" }, item.text),
              );
            }))
        : null,
      h("p", { class: "small" }, h("a", { href: `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`, target: "_blank", rel: "noopener" }, "YouTube에서 보기 ↗")),
    );
  }

  function select(id) {
    st.selectedId = id;
    st.playing = false;
    const idx = currentRows.findIndex((r) => r.videoId === id);
    if (idx >= st.visibleCount) {
      st.visibleCount = Math.ceil((idx + 1) / PAGE_SIZE) * PAGE_SIZE;
      paintGrid();
    } else {
      paintPreview();
      for (const el of grid.children) el.classList?.toggle("on", el.dataset?.id === id);
    }
    preview.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
    onSelectVideo?.(id, st);
  }

  function cardBadges(r) {
    const out = [];
    const evalAllowed = !r.groupSong && r.category !== "stream_song";
    if (evalAllowed && r.songScore !== null) out.push(h("span", { class: "badge pill-eval" }, "평가 포함"));
    if (r.category === "stream_song") out.push(h("span", { class: "badge pill-stream" }, "방송노래"));
    if (r.groupSong) out.push(h("span", { class: "badge pill-group" }, "단체곡"));
    if (r.dupCount && !st.showDups) out.push(h("span", { class: "badge pill-dup" }, `같은 무대 클립 +${r.dupCount}`));
    return out;
  }

  const pickRandom = () => {
    if (!currentRows.length) return;
    const pool = currentRows.length > 1
      ? currentRows.filter((r) => r.videoId !== st.selectedId)
      : currentRows;
    const picked = pool[Math.floor(Math.random() * pool.length)];
    if (picked) select(picked.videoId);
  };
  const randomBtn = h("button", { type: "button", class: "small-btn random-btn", onclick: pickRandom }, "🎲 랜덤 곡");

  function paintGrid() {
    if (!isAdmin() && st.f.sort === "score") st.f.sort = "newest";
    const usePre = precomputed && st.f.category === "" && st.f.query === "" && !st.favOnly;
    const baseFiltered = usePre ? precomputed.allListed : filterSongs(d.videoRows, { ...st.f, altTitles });
    const filtered = st.favOnly ? baseFiltered.filter((r) => favs.has(r.videoId)) : baseFiltered;
    const { rows: collapsed, hidden } = usePre ? precomputed.collapsed : collapseDuplicateClips(filtered, { views, aliasesOf: memberAliases });
    const rows = sortSongs(st.showDups ? filtered : collapsed, st.f.sort, views);
    currentRows = rows;
    randomBtn.disabled = rows.length === 0;
    count.textContent = `노래 영상 ${rows.length}곡${hidden.size ? ` · 같은 무대 중복 클립 ${hidden.size}개 ${st.showDups ? "포함" : "접음"}` : ""}`;
    clear(grid);
    clear(pager);
    starOf.clear();
    if (!rows.length) {
      add(grid, h("p", { class: "muted" }, "조건에 맞는 노래 영상이 없습니다."));
      clear(preview);
      add(preview, h("p", { class: "muted" }, "조건에 맞는 노래 영상이 없습니다. 필터를 변경해 보세요."));
      return;
    }
    if (!st.selectedId || !rows.some((r) => r.videoId === st.selectedId)) { st.selectedId = rows[0].videoId; st.playing = false; }
    const selIdx = rows.findIndex((r) => r.videoId === st.selectedId);
    if (selIdx >= st.visibleCount) st.visibleCount = Math.ceil((selIdx + 1) / PAGE_SIZE) * PAGE_SIZE;

    const visibleRows = rows.slice(0, st.visibleCount);
    add(grid, visibleRows.map((r) => {
      const badges = cardBadges(r);
      const isFav = favs.has(r.videoId);
      const starEl = h("span", { class: `fav-star${isFav ? " on" : ""}`, "aria-hidden": "true" }, isFav ? "★" : null);
      starOf.set(r.videoId, starEl);
      return h("button", { type: "button", class: `gcard${r.videoId === st.selectedId ? " on" : ""}`, "data-id": r.videoId, onclick: () => select(r.videoId) },
        h("span", { class: "gthumb-wrap" },
          h("img", { class: "gthumb", loading: "lazy", alt: "", src: thumb(r.videoId, "mqdefault") }),
          h("span", { class: "gplay", "aria-hidden": "true" }, "▶"),
          starEl,
        ),
        h("span", { class: "gtitle" }, r.title),
        h("span", { class: "gmembers small" }, r.members.map(memberName).join(", ")),
        h("span", { class: "gmeta tiny muted" }, metaLine(r)),
        badges.length ? h("span", { class: "gbadges" }, badges) : null,
      );
    }));

    if (rows.length > visibleRows.length) {
      const remaining = rows.length - visibleRows.length;
      add(pager, h("div", { class: "gallery-pager" },
        h("button", {
          type: "button",
          class: "small-btn pager-more-btn",
          onclick: () => { st.visibleCount += PAGE_SIZE; paintGrid(); },
        }, `더 보기 (+${Math.min(PAGE_SIZE, remaining)}곡 · 남은 ${remaining}곡)`),
        h("button", {
          type: "button",
          class: "small-btn pager-all-btn",
          onclick: () => { st.visibleCount = rows.length; paintGrid(); },
        }, `모두 보기 (${rows.length}곡)`),
      ));
    }

    paintPreview();
  }

  const controls = h("div", { class: "filters" },
    fixedMember ? null : h("label", {}, "멤버 ",
      h("select", { "aria-label": "멤버", onchange: (e) => { st.f.member = e.target.value; st.visibleCount = PAGE_SIZE; paintGrid(); onFilterChange?.(st); } },
        h("option", { value: "", selected: st.f.member === "" }, "전체"),
        d.memberCards.map((c) => h("option", { value: c.key, selected: st.f.member === c.key }, c.displayName)))),
    h("label", {}, "카테고리 ",
      h("select", { "aria-label": "카테고리", onchange: (e) => { st.f.category = e.target.value; st.visibleCount = PAGE_SIZE; paintGrid(); onFilterChange?.(st); } },
        CATEGORY_FILTERS.map((c) => h("option", { value: c.key, selected: st.f.category === c.key }, c.label)))),
    h("label", {}, "정렬 ",
      h("select", { "aria-label": "정렬", onchange: (e) => { st.f.sort = e.target.value; st.visibleCount = PAGE_SIZE; paintGrid(); onFilterChange?.(st); } },
        sortOptions().map((o) => h("option", { value: o.key, selected: st.f.sort === o.key }, o.label)))),
    h("label", {}, "곡 검색 ",
      h("input", { type: "search", value: st.f.query, placeholder: "곡명 입력…", "aria-label": "곡 검색",
        oninput: (e) => { st.f.query = e.target.value; st.visibleCount = PAGE_SIZE; paintGrid(); onFilterChange?.(st); } })),
    h("label", {},
      h("input", { type: "checkbox", checked: st.showDups, onchange: (e) => { st.showDups = e.target.checked; st.visibleCount = PAGE_SIZE; paintGrid(); onFilterChange?.(st); } }),
      " 중복 클립 모두 보기"),
    h("label", {},
      h("input", { type: "checkbox", checked: st.favOnly, "aria-label": "즐겨찾기만", onchange: (e) => { st.favOnly = e.target.checked; st.visibleCount = PAGE_SIZE; paintGrid(); onFilterChange?.(st); } }),
      " ★ 즐겨찾기만"),
    randomBtn,
  );

  add(root, preview, controls, count, grid, pager, note ? h("p", { class: "tiny muted" }, note) : null);
  paintGrid();
}

export function renderGallery(root, opts = {}) {
  clear(root);
  renderSongBrowser(root, galleryState, {
    note: "기본으로 정식 투고만(개인커버·협동커버·오리지널·3D/라이브)을 표시하며, 카테고리에서 전체나 방송노래(방송에서 부른 노래 클립)를 선택할 수 있습니다. 쇼츠·잡담 클립·방송 다시보기·제외/검토 대기 영상은 나오지 않습니다. 같은 멤버가 같은 곡을 3일 이내에 부른 방송노래 클립이 여러 개면 조회수가 가장 높은 1개만 보입니다.",
    onSelectVideo: opts?.onSelectVideo,
    onFilterChange: opts?.onFilterChange,
  });
}
