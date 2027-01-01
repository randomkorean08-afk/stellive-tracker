# 데이터 계약 (0단계 확정본 v1)

> 모든 루브릭 점수(`2026-11-17` 기준선 및 곡별 Gemini 평가)는 **AI 기반 보컬 평가(AI-based evaluations)** 이며, 사람(큐레이터) 개인 평가나 공식 평가가 아니다.
> 이 문서가 Sonnet(수집)·Antigravity(UI)·Opus(검수) 공통 기준이다. 변경 시 `schemaVersion`을 올린다.

## 0. 저장소 구조와 파일 소유권

```
/index.html, /app/**                 ← Antigravity (UI)
/lib/video-id.mjs                    ← Sonnet  (ID 정규화, 공용)
/lib/classify.mjs                    ← Sonnet  (자동 분류, 스크립트 전용)
/lib/derive.mjs                      ← Sonnet 구현 / Opus 검수 (파생 계산, UI·스크립트 공용)
/scripts/fetch-videos.mjs            ← Sonnet
/.github/workflows/fetch-videos.yml  ← Sonnet
/data/channels-lock.json             ← 사람(사용자 승인) — 봇은 읽기만
/data/videos.json                    ← 봇 전용 쓰기
/data/overrides.json                 ← 사용자 전용 쓰기
/data/ratings.json                   ← 사용자 전용 쓰기 (UI에서 내보내기)
/data/baseline/*.json                ← 읽기 전용 기준선 (PDF 2026-11-17)
/tests/fixtures/*.json               ← 분류·중복 테스트 케이스
```

**쓰기 경계 원칙**: 봇은 `videos.json` 외에는 절대 쓰지 않는다. 사용자의 평가·보정은 봇 커밋과 충돌하지 않는다.

---

## 1. Video ID 규칙 (규칙 1)

- 유효 ID: 정규식 `^[A-Za-z0-9_-]{11}$`. **대소문자 구분** — 소문자화·트림 외 어떤 변형도 금지.
- 입력이 URL이면 `watch?v=`, `youtu.be/`, `/shorts/`, `/live/`, `/embed/`에서 추출 후 검증.
- 중복 판정은 **오직 ID**. 제목·곡명·업로드일은 중복 판정에 쓰지 않는다.
  - 같은 곡을 다시 부른 새 영상 → ID가 다르므로 별도 항목.
  - 같은 ID가 다른 제목/다른 채널 피드로 다시 나타남 → 기존 항목 갱신(제목 변경은 `previousTitles`에 보관).
- `videos.json`의 `videos`는 **ID를 키로 하는 객체**이므로 구조적으로 중복이 불가능하다.

---

## 2. `data/videos.json` (봇 소유)

```jsonc
{
  "schemaVersion": 1,
  "updatedAt": "2026-11-20T03:17:00Z",
  "videos": {
    "R_B4tmy2DVA": {
      "videoId": "R_B4tmy2DVA",
      "title": "출항 [抜錨(발묘)]ㅣ아카네 리제 【COVER】",
      "previousTitles": [],
      "channelKey": "akane-lize",          // 업로드 채널. 미확인이면 null
      "seenOnChannels": ["akane-lize"],     // 피드에서 관측된 채널들
      "publishedAt": "2025-12-04",          // RSS는 ISO 8601 전체, 시드는 날짜만
      "source": "seed",                     // seed | rss | backfill | manual | playlist
      "firstSeenAt": "2026-11-17T00:00:00Z",
      "lastSeenInFeedAt": null,
      "status": "unverified",               // active | unverified | private | deleted
      "statusCheckedAt": null,
      "failStreak": 0,                      // 연속 확인 실패 횟수 (2회 이상이면 deleted/private 확정)
      "auto": {
        "category": "solo_cover",           // §5 카테고리
        "members": ["akane-lize"],
        "matchedRules": ["R40-cover"],
        "reviewRequired": false,
        "reviewReasons": []
      }
    }
  }
}
```

- 봇은 `auto`만 계산한다. 사람이 판단할 부분은 `overrides.json`.
- **삭제·비공개 영상도 항목을 지우지 않는다** (`status`만 변경). 평점도 유지된다.
- 키 순서는 `publishedAt` 내림차순으로 직렬화(diff 가독성), 들여쓰기 2칸, 끝 개행.

## 3. `data/overrides.json` (사용자 소유)

```jsonc
{
  "schemaVersion": 1,
  "videos": {
    "v094-E3Pmtk": {
      "category": "original",                     // 선택: auto.category 대체
      "members": ["akane-lize", "shirayuki-hina"], // 선택: auto.members 통째 대체 (병합 아님)
      "exclude": false,                            // 선택: true면 집계·순위에서 제외
      "reviewed": true,                            // 선택: true면 reviewRequired 해제
      "note": "참여 멤버 확인 완료"
    }
  }
}
```

**유효 분류(effective) 계산** — `lib/derive.mjs`의 `effective(video, override)`:

```
category = override.category ?? video.auto.category
members  = override.members  ?? video.auto.members
excluded = override.exclude === true
needsReview = video.auto.reviewRequired && override.reviewed !== true
```

## 4. `data/ratings.json` (사용자 소유, UI가 내보냄)

```jsonc
{
  "schemaVersion": 1,
  "disclaimer": "모든 점수는 큐레이터 개인 평가이며 공식 평가가 아닙니다.",
  "exportedAt": "2026-11-20T10:00:00+09:00",
  "memberRubric": {                       // A: 멤버 10항목 루브릭 (2026-11-17 AI 기반 기준 평가)
    "akane-lize": {
      "items": { "vocalization": 14.3, "pitch": 9.5, "rhythm": 9.5, "range": 9.7, "volume": 9.3,
                 "tone": 9.9, "technique": 9.8, "expression": 9.9, "breath": 9.1, "live": 4.8 },
      "ratedAt": "2026-11-17",
      "source": "baseline-2026-11-17"     // baseline-2026-11-17 | manual
    }
  },
  "videoRatings": {                       // 영상별 평가. 키가 없으면 = 미채점(songScore: null)
    "R_B4tmy2DVA": {
      "songScore": 98.4,                  // 0–100, null 허용 (영상 전체 인상 점수)
      "members": {                        // 선택: 참여 멤버별 5항목 0–100
        "akane-lize": { "pitch": 98, "tone": 99, "expression": 99, "highNotes": 97, "stability": 98 }
      },
      "ratedAt": "2026-11-17",
      "note": ""
    }
  }
}
```

### 4.1 멤버 루브릭 항목 (PDF 기준, 합계 100)

| key | 항목 | 만점 | 그룹 |
|---|---|---|---|
| vocalization | 발성 | 15 | 물리 |
| pitch | 음정 | 10 | 물리 |
| rhythm | 리듬 | 10 | 물리 |
| range | 음역 | 10 | 물리 |
| volume | 성량 | 10 | 물리 |
| tone | 음색 | 10 | 해석 |
| technique | 테크닉 | 10 | 해석 |
| expression | 표현력 | 10 | 해석 |
| breath | 호흡 | 10 | 해석 |
| live | 라이브 | 5 | 해석 |

물리 합 55, 해석 합 45. 입력값은 `0 ≤ x ≤ 만점`, 소수 1자리.

### 4.2 영상별 멤버 5항목 (0–100)

`pitch`(음정) · `tone`(음색) · `expression`(표현력) · `highNotes`(고음) · `stability`(안정성)
5개가 **모두 입력된 경우에만** 해당 멤버의 영상 점수로 인정한다(부분 입력은 미채점 취급, UI는 저장 전 경고).

> 두 척도의 관계: 10항목 루브릭은 "멤버 전체 역량" 직접 평가(A), 5항목은 "이 영상에서의 이 멤버" 평가. 서로 자동 변환하지 않는다.

---

## 5. 카테고리

| key | 표시명 | 집계 대상 |
|---|---|---|
| `solo_cover` | 개인커버 | ✅ |
| `collab_cover` | 협동커버 | ✅ |
| `live_special` | 3D·특수 (공식 라이브 클립·3D·무보정·하이라이트) | ✅ |
| `original` | 오리지널·OST | ✅ |
| `excluded_stream` | 노래방송 풀 VOD | ❌ |
| `excluded_short` | 쇼츠 | ❌ |
| `non_music` | 비음악 (게임·잡담·공지 등) | ❌ |
| `unknown` | 판단 보류 → 검토 큐 | ❌ (검토 전) |

분류 알고리즘·예외는 `docs/classification-rules.md`.

---

## 6. 파생 계산 (규칙 2·3) — `lib/derive.mjs`

**어떤 숫자도 저장하지 않고 매번 세 파일에서 계산한다.** `+= 1` 누적 코드는 금지(검수 항목).

```
MUSIC = {solo_cover, collab_cover, live_special, original}
counted(v) = effective.category ∈ MUSIC && !excluded && !needsReview
```
- 삭제/비공개 영상도 `counted`에 포함(아카이브 기록). UI에서 "삭제됨 n"을 별도 표기.

### 6.1 아카이브 수
- `uniqueVideos` = counted 영상 수 (영상 1개 = 1)
- `memberSlots[m][category]` = counted 영상 중 `m ∈ members`인 수 (듀엣은 각 멤버에 1씩 → PDF의 "604 슬롯"과 같은 방식)
- 두 수치는 항상 **함께, 이름을 구분해** 표시한다.

### 6.2 점수
```
memberVideoScore(m, v) = mean(ratings.videoRatings[v].members[m] 5항목)  // 5개 모두 있을 때만
songScore(v)           = ratings.videoRatings[v]?.songScore ?? null
contribution(m, v)     = memberVideoScore(m, v) ?? songScore(v)          // 둘 다 없으면 null → 제외
```
- **A. 루브릭 총점** = `sum(memberRubric[m].items)` (물리·해석 소계도 합으로 계산). 루브릭 없으면 null.
- **B. 곡 평균** = counted 영상 중 `m ∈ members` 이고 `contribution ≠ null`인 값들의 평균. `n` = 그 개수.
- B 순위는 `n ≥ MIN_RATED (=3)`인 멤버만. 미달 멤버는 카드에 `B값 (n곡)`만 보이고 순위 배지는 없다. "B 곡 평균 순위" 정렬 목록에서는 제외된다(2026-11-24 사용자 요청).
- 미채점 영상(`contribution = null`)은 A·B·순위 어디에도 영향 없음 → 새 영상은 자동으로 무영향.
- 메인 순위 = A 내림차순(동점 시 B, 그다음 멤버 key). 반올림은 표시 시점에만(소수 1자리), 계산은 원값.

### 6.3 등급 (A 기준)
`S+ ≥ 95` · `S ≥ 90` · `A+ ≥ 85` · `A ≥ 80` · `B+ ≥ 75` · `B < 75`
(PDF 표에서 역산. B+ 하한 75 사용자 확정 2026-11-20)

### 6.4 기준선 대조
`data/baseline/baseline-2026-11-17.json`의 `reportedCounts`와 `memberSlots`를 비교해 차이를 **표시만** 한다. 기준선 값은 어떤 계산에도 더하지 않는다.

---

## 7. `data/channels-lock.json`

```jsonc
{
  "schemaVersion": 1,
  "lockedAt": null,                 // 사용자가 전 채널 승인 시 날짜 기입
  "units": [ { "key": "gen4-abyss", "label": "4기 ABYSS", "aliases": ["4기", "ABYSS"] } ],
  "channels": [
    {
      "key": "akane-lize",
      "type": "member",              // group | member
      "displayName": "아카네 리제",
      "unit": "gen2-universe",
      "handle": null,                // "@..." 사용자 확인 필요
      "channelId": null,             // "UC" + 22자. RSS 수집에 필수
      "verified": false,             // 사용자 승인 전 false → 수집 스크립트는 건너뜀
      "status": "active",            // active | graduated
      "joinedAt": null,
      "graduatedAt": null,
      "collect": "active",           // active | archive-watch
      "aliases": ["아카네 리제", "리제", "Akane Lize", "Lize"]
    }
  ]
}
```

- `type` 4종 (v1.1, 2026-11-20 추가):
  - `group`: 그룹 공식 채널
  - `member`: 멤버 본채널. **멤버 카드(15장)는 이 유형에서만 만든다.**
  - `member-sub`: 멤버의 보조 채널(현재 사용 항목 없음. 2026-11-21에 칸나의 `airi-kanna-music`은 같은 채널 `@airikanna`로 확인되어 `airi-kanna`에 통합됨). `memberKey`로 귀속 멤버를 지정하며, 업로드는 그 멤버의 영상으로 분류된다. 졸업일·검토 큐 규칙도 귀속 멤버 기준.
  - `group-sub`: 그룹의 보조 채널(예: `stellive-topic` = YouTube 자동 생성 Topic). 그룹 확장 판단에서 `group`과 동일하게 취급.
- `collect`: `active` | `archive-watch` | `none`. `none`이면 승인 여부와 무관하게 자동 수집하지 않는다(시드 귀속용 등록).
- `verified: false` 채널은 수집하지 않는다(잘못된 채널 오염 방지).
- `collect: "archive-watch"`(칸나): 계속 RSS를 확인하되 `graduatedAt` 이후 업로드는 `reviewRequired: true, reviewReasons: ["post_graduation_upload"]`로 들어와 **사용자가 overrides로 승인하기 전까지 집계 제외**.
- 별칭 매칭은 `docs/classification-rules.md` §2의 경계 규칙을 따른다.

---

## 8. 수집 정책 요약 (Sonnet 상세는 handoff 별도)

- 기본: API 키 없이 RSS `https://www.youtube.com/feeds/videos.xml?channel_id=UC…` (채널당 최신 15개).
  - 쇼츠 분리 옵션: `playlist_id=UULF{channelId[2:]}`(롱폼만) — 동작 확인 후 채택, 실패 시 channel_id 피드로 폴백.
- 상태 확인: oEmbed `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v={id}&format=json`
  - 200 → active, 404 → deleted 후보, 401/403 → private 후보. `failStreak ≥ 2`일 때만 상태 확정.
  - 실행당 최대 N개(기본 60)씩 순환 확인(오래 확인 안 된 순).
- 선택: `--backfill` + `YOUTUBE_API_KEY`(playlistItems, 1유닛/50개)로 과거 전체 수집. 기본 비활성.
- 주기: 3시간마다(`17 */3 * * *`, 정각 혼잡 회피). 변경이 있을 때만 커밋.

## 부록: 조회수·영상 길이 필드 (2026-11-22, durationSec 추가)

- `videos.<id>.viewCount` (number, 선택): YouTube `videos.list?part=statistics,contentDetails`의 `statistics.viewCount`. 영상 1개의 원시 값이며 집계값이 아니다.
- `videos.<id>.viewCountAt` (ISO 시각, 선택): 마지막 조회수 갱신 시각.
- `videos.<id>.durationSec` (number, 선택): 같은 `videos.list?part=statistics,contentDetails` 응답의 `contentDetails.duration`(ISO-8601)을 `parseIsoDuration()`으로 초 단위 정수로 변환해 저장한다(추가 API quota 없음). `buildPublicCatalog()`도 `durationSec`가 숫자면 공개 카탈로그에 보존한다.
- 수집: `YOUTUBE_API_KEY`가 있을 때 노출되는 모든 노래 영상(정식 음악·단체곡·방송노래, override 우선)을 매시간 실행마다 갱신한다(45분 쿨타임, `--force-views`·수동 실행은 즉시 전체; 50개당 1 quota). `--no-views`로 끔, `--views-limit N`으로 상한 조정.
- 표시 전용: 점수·순위 계산(`lib/derive.mjs`)에는 쓰지 않는다(AI 채점 시 장시간 영상 600초 윈도우 판정에만 활용).

## 부록: 수집 파이프라인 범위 (2026-11-22)

- 분류: 신규 ID만 1회 분류한다. 기존 영상은 저장된 `auto`를 유지하며, 제목·채널이 바뀐 경우에만 재분류한다. 분류 규칙을 바꾼 뒤에는 `--reclassify-all`로 1회 전체 재분류한다.
- 상태 확인(oEmbed): 음악 카테고리(override 우선, `exclude` 제외)만 대상이다. `deleted`·`private` 판정은 최종이라 다시 확인하지 않는다.
- 쇼츠 판정: 음악·판단 보류 영상만 대상이며 영상당 1회(`isShort`) 확인한다. 조회수: 노출되는 노래 영상(공개)만 대상이며 매시간(55분 쿨타임) 갱신한다.

## 부록: 단체곡 평가 제외 (2026-11-22)

- 단체곡 = 유효 멤버 수가 `GROUP_SONG_MIN_MEMBERS`(3) 이상인 영상(`lib/derive.mjs` `isGroupSong`). 듀엣(2인)은 평가 대상이다.
- 단체곡은 목록·검색·미리보기에 그대로 노출되고 멤버 슬롯에도 집계되지만, B(곡 평균)·`songAvgN`·B 순위에는 반영하지 않는다. `videoRows[].groupSong`, `memberCards[].groupSongCount`로 표시한다.
- `ratings.json`의 단체곡 점수(예: STAR TRAIL 96.8)는 원본 보존을 위해 그대로 두며, UI에서는 점수 대신 "단체곡 · 평가 제외" 배지를 보인다. 루브릭 A는 영상과 무관하므로 영향이 없다.

## 부록: 방송노래 (stream_song, 2026-11-22)

- 방송에서 부른 노래 컷·클립. 목록·검색·미리보기에는 노출(`listed`)하지만 슬롯·고유 영상 수·B 평가·AI 채점(`pickScoreTargets`)·A 루브릭 블렌딩(`deriveAll`)에는 넣지 않는다(`counted: false`).
- 자동 분류: 강한 키워드(노래방송·가창·열창·sing·노래 클립 등) → R45 자동. 약한 키워드(노래·歌·부른·불러) → R46 후보 + `stream_song_weak` 검토 대기(관리자 승인 후 노출). 노래방송 풀 VOD는 계속 `excluded_stream`(D4).
- R25(클립+노래 맥락, 노래방송 컷·하이라이트) → `stream_song` (픽스처 T07 변경 사용자 승인 2026-11-22).
- 수동 추가: `node scripts/add-clip.mjs <URL|ID> --members <키|이름>[,...] [--song 곡명]`. 어느 채널이든 가능하며 `source: "manual"`로 저장되고 재분류하지 않는다. 쇼츠는 거부한다.

## 부록: 멤버별 보기·키리누키 수집·중복 클립 (2026-11-22)

- 멤버별 보기: 멤버가 effective `members`에 포함된 노출 곡만 보여준다. 단체곡은 실제 참여 멤버 창에만 나타난다. 요약에는 참여곡, 솔로·듀엣, 단체곡, 방송노래 수와 평균 기준 점수(B: 단체곡·방송노래 제외)를 표시한다.
- 클리퍼 채널 수집(`data/clip-channels.json`)과 키워드 검색(`--search-clips`)은 2026-11-23 폐지했다. 방송노래 수집은 아래 "멤버 재생목록 수집"으로 대체한다.
- 중복 클립 접기(`lib/clip-dedupe.mjs`): 같은 멤버 구성, 같은 정규화 곡명, 업로드 3일 이내인 방송노래 클립은 조회수가 가장 높은 1개만 기본 노출하고 나머지는 접는다("중복 클립 모두 보기"로 펼침). 3일을 넘으면 다른 무대로 본다. 표시 전용이며 데이터는 지우지 않는다.

## 부록: 멤버 재생목록 수집 (2026-11-23)

- `data/playlists.json`(사용자 소유, 스크립트는 읽기만 함, `schemaVersion: 1`): `playlists[]` = `{ playlistId, member, note? }`. `member`는 `channels-lock.json`의 멤버 key이며, 한 멤버에 재생목록이 여러 개여도 된다. 방송 라이브 노래 재생목록을 매시간(공식 16채널 수집 직후) 동기화한다.
- 수집: `YOUTUBE_API_KEY`가 있으면 `playlistItems.list?part=snippet,contentDetails,status&maxResults=50`을 페이지 끝까지 호출한다(페이지당 1 quota). 사용 필드는 `contentDetails.videoId`, `snippet.title`, `contentDetails.videoPublishedAt`(영상 공개일), `snippet.videoOwnerChannelId`이고, `Private video`·`Deleted video`·`status.privacyStatus == private`는 건너뛴다. 키가 없거나 API 호출이 실패하면 재생목록 RSS(`feeds/videos.xml?playlist_id=`, 최신 약 15개, `<yt:channelId>`/`<author><uri>`에서 소유 채널 추출)로 대체한다. URL(키 포함)은 로그에 출력하지 않는다.
- quota: 실행마다 `playlists.list` 1 unit(최대 50개 ID를 한 번에) + 재생목록당 `ceil(항목 수 / 50)` 페이지. 14개 재생목록 합계가 1,500개 안팎이면 실행당 약 45 unit(하루 약 1,100, 일일 한도 10,000의 약 11%). 재생목록 순서는 날짜순이 보장되지 않아 조기 중단하지 않는다(새 영상이 목록 끝에 붙는 경우가 많음). 한 재생목록은 최대 100페이지(5,000개)에서 멈춘다.
- 모든 재생목록은 키가 있으면 API를 먼저 시도한다(짧은 ID 포함, 재생목록별 RSS 전용 플래그는 없다). API 호출이 실패한 재생목록만 `WARN` 후 RSS(최신 약 15개)로 대체한다.
- 수집 범위 점검(coverage): 키가 있으면 `playlists.list?part=contentDetails,snippet&id=<최대 50개>`를 실행당 1회 호출해 재생목록별 `contentDetails.itemCount`(전체 개수)와 제목을 받는다. 재생목록마다 `coverage <id> (<member>) "<제목>": collected N / total M via api|rss (K private/deleted skipped, X in videos.json)` 한 줄을 남긴다. N = 이번 실행에서 돌려받은 영상 수, `X in videos.json` = 그중 최종 `videos.json`에 있는 수(공식 채널 영상은 `source`가 `playlist`가 아닐 수 있고 `playlistId`는 처음 발견한 재생목록만 기록되므로 `playlistId` 개수와 다를 수 있음). `N + 비공개/삭제 < M`이면 `WARN ... GAP: n missing`, RSS로 대체된 경우 `(RSS limit ~15 items)`를 덧붙인다. `playlists.list`가 돌려주지 않은 ID(잘못된/비공개/삭제)는 `ERROR playlist <id> (<member>): not returned by playlists.list ...`로 남기되 수집은 계속 시도한다. `playlists.list` 자체가 실패하면 `WARN`만 남기고 합계 없이 진행한다. URL(키 포함)은 어떤 로그에도 출력하지 않는다.
- 실패 처리: 재생목록 하나가 실패(HTTP 404, 잘못된 ID 등)하면 `ERROR playlist <id> (<member>): <사유>` 한 줄을 남기고 나머지는 계속 수집한다. API만 실패하고 RSS가 성공하면 `WARN` 후 RSS 결과를 쓴다. ID 길이는 검사하지 않는다(HTTP 응답으로 판단).
- 분류 규칙 (`mergePlaylistEntries`, 공식 채널 병합 이후 실행):
  - 이미 `videos.json`에 있는 ID는 어떤 필드도 바꾸지 않는다(category·members·auto·overrides·ratings 불변, 재분류 없음).
  - 신규 영상의 소유 채널이 `channels-lock.json`의 공식 채널이면 `channelKey`를 그 채널로 두고 일반 공식 업로드와 똑같이 분류한다(방송노래 아님).
  - 그 외(팬·클리퍼 업로드)는 `stream_song`(노출, 평가 제외)으로 고정한다. `members` = 제목에서 스텔라이브 멤버가 감지되면 감지된 멤버만(재생목록 멤버가 포함되지 않은 경우 재생목록 멤버는 추가하지 않음), 제목에 멤버명이 없으면 영상이 들어 있는 재생목록의 멤버(모두). `reviewRequired: false`, `matchedRules: ["P01-playlist-song"]`.
  - 자동 승격 금지(검토 대기, `reviewRequired: true`, 카테고리는 `stream_song` 유지): 제목 분류가 `original`/`live_special`이면 `playlist_official_candidate`(공식 MV·OST일 수 있음), 제목에 토큰 `방송`과 `풀버전`이 모두 있으면 `playlist_full_stream_candidate`(방송 풀 VOD일 수 있음). 큐레이터가 overrides로 결정한다.
  - `collect: "none"` 채널(예: stellive-topic)이 소유한 영상은 의도적으로 수집하지 않으므로 추가하지 않고 건너뛴다.
  - 쇼츠(`isShort` 확인 시 R05, 제목의 shorts 키워드)와 노래방송 풀 VOD(R20)는 방송노래로 두지 않고 제외 카테고리로 둔다. 신규 항목도 기존 쇼츠 판정(영상당 1회)을 거친다.
  - `reclassify()`는 일반 실행에서 `source: "playlist"`이고 `channelKey`가 비어 있는 항목을 `source: "manual"`처럼 고정한다. 단, `--reclassify-all`에서 `playlists` 설정이 전달되면 저장된 `playlistId`로 `data/playlists.json`의 멤버를 찾아 `playlistAuto` 규칙으로 재계산한다(제목에 멤버명이 없으면 기존 `members`를 축소하지 않고 유지하며 `playlistId` 멤버를 포함; `playlistId` 매핑이 없으면 변경 안 함). oEmbed로 공식 채널이 확인되어 `channelKey`가 채워지면 일반 분류로 돌아간다.
- 영상 필드(선택, 신규 항목만): `source: "playlist"`, `playlistId`(처음 발견한 재생목록). 파생 계산(`lib/derive.mjs`)은 이 필드를 보지 않는다. `schemaVersion`은 그대로 1.
- 공식 16채널 수집·`--backfill`·`--force-views`(수동 실행)는 변경 없음. 매일 00:30 UTC 검색 cron과 `search_clips` 입력은 제거했다.

---

## 부록: Gemini AI 곡별 평가 및 점진 반영 (`data/ai-scores.json`)

- **평가 성격**: `2026-11-17` 기준선 루브릭(`baseline-2026-11-17`)과 곡별 Gemini 평가는 모두 **AI 기반 평가**(사람의 개인 평가가 아님)이다.
- **파일 소유권**: `data/ai-scores.json`은 봇(`scripts/score-songs.mjs`)과 일괄 가져오기(`scripts/import-ai-scores.mjs`)가 소유한다. 병합 시 기존 항목은 삭제하지 않는다.
- **모델 설정**: 워크플로(`.github/workflows/fetch-videos.yml`)에서는 `vars.GEMINI_MODEL`이 비어 있을 때 기본 모델을 `"gemini-2.5-flash"`로 고정하며(`score-songs.mjs` 단독 실행 기본값 `"gemini-flash-latest"`), 저장소 변수 `vars.GEMINI_MODEL`로 변경할 수 있다.
- **대상 영상 (`pickScoreTargets`)**: 유효 상태(`deleted`/`private` 아님), `exclude !== true`, `needsReview !== true`, 유효 카테고리가 정식 집계 곡(`COUNTED_CATEGORIES`: `solo_cover` · `collab_cover` · `live_special` · `original`)이고 유효 멤버 수가 `1–2`명인 곡만 대상이다(`stream_song` 및 단체곡 ≥ 3명 제외). 유효 미스킵 곡 중 현재 버전(`PROMPT_VERSION` 또는 `"import-v1"`) 채점 곡 수가 가장 적은 멤버의 곡부터 탐욕적 라운드 로빈(greedy round-robin)으로 정렬한다(동률 시 `publishedAt DESC`, `videoId ASC`).
- **`scoreSince` 컷오프**: `scripts/score-songs.mjs`는 `videos.json`의 `firstSeenAt`이 `ai-scores.json`의 `scoreSince`(초기값 `"2026-11-28T00:00:00Z"`)보다 엄격히 이후(`>`)인 신규 곡만 Gemini API로 채점한다. 기존 곡은 `scripts/import-ai-scores.mjs`로 외부 채점 결과를 가져온다.
- **일일 영상 길이 예산**: `usage["YYYY-MM-DD"]` (UTC 기준, 최근 7일만 유지)에 `{ seconds, requests }`를 누적한다. 장시간 영상(`durationSec > 720` 또는 `live_special`이면서 길이 미상)은 `0s–600s` 구간만 전송하고 600초로 계산하며, 그 외에는 `durationSec`(미상 시 600초 가정)을 사용한다. `SCORE_DAILY_SECONDS`(기본 `25200` = 7시간)을 넘기면 요청 전 중단한다.

```jsonc
{
  "schemaVersion": 1,
  "model": "gemini-flash-latest",
  "promptVersion": 2,
  "scoreSince": "2026-11-28T00:00:00Z",
  "updatedAt": "2026-11-28T10:00:00Z",
  "usage": {
    "2026-11-28": { "seconds": 600, "requests": 1 }
  },
  "videos": {
    "R_B4tmy2DVA": {
      "scoredAt": "2026-11-28T10:00:00Z",
      "model": "gemini-flash-latest",
      "promptVersion": 2,
      "members": {
        "akane-lize": {
          "items": {
            "vocalization": 14.3, "pitch": 9.5, "rhythm": 9.5, "range": 9.7, "volume": 9.3,
            "tone": 9.9, "technique": 9.8, "expression": 9.9, "breath": 9.1, "live": 4.8
          },
          "confidence": "high"
        }
      }
    },
    "XXXXXXXXXXX": {
      "scoredAt": "2026-11-28T10:05:00Z",
      "promptVersion": 2,
      "skipped": "not_singing"
    }
  }
}
```

- **점진 반영 (`lib/derive.mjs`)**: `aiScores`가 주어지면 `counted` 상태인 유효 대상 곡(`stream_song`·단체곡·삭제/비공개·제외·검토대기 제외)의 멤버별 10항목 점수를 경험적 스케일 보정 후 기존 기준 루브릭(`prior = ratings.json memberRubric[member].items`)과 가중치 `K = 5`로 결합한다.
  - **`promptVersion` 혼용 방지**: 최상위 `aiScores.promptVersion`이 설정(`!== null`)되어 있으면 각 멤버 항목의 유효 버전(`memberEntry.promptVersion ?? videoEntry.promptVersion`)이 `aiScores.promptVersion` 또는 `"import-v1"`과 일치할 때만 반영한다(`aiScores.promptVersion`이 없는 최소 테스트 목에서는 기존처럼 모두 허용).
  - **경험적 스케일 보정 (`computeAiCalibration`)**: 유효한 10항목 `memberRubric` prior가 있고 유효 AI 채점 곡이 `≥ 5`곡(`MIN_CALIBRATION_SONGS`)인 중첩 멤버가 `≥ 5`명(`MIN_CALIBRATION_MEMBERS`) 모이면 활성화된다(미달 또는 표준편차 0이면 `null`, 보정 미적용).
    - 중첩 멤버들의 prior 총점 모표준편차(`priorStd`)와 중첩 멤버별 개별 AI 곡 총점들의 모표준편차(`aiSongStd`)로 균일 스케일 `scale = clamp(priorStd / aiSongStd, 1.0, 3.0)`(`MAX_CALIBRATION_SCALE = 3.0`)을 계산한다.
    - 항목별로 중첩 멤버 균등 가중 평균 `priorMean[item]`과 `aiMean[item]`(각 멤버의 raw AI 평균의 중첩 멤버 평균)을 구한다.
  - **보정·결합 (`blendRubric`)**: 보정이 활성화되고 `n ≥ 1`이면 각 항목의 raw AI 평균 `rawMean`을 중첩 prior 평균에 맞춰 확장·클램프한 뒤(`calMean = clamp(priorMean[item] + (rawMean - aiMean[item]) * scale, 0, item.max)`), `blended_item = (prior_item * K + calMean * n) / (K + n)`으로 결합한다(`prior`가 없으면 `calMean`). 보정 미적용 시에는 `(prior_item * K + sum(song_items)) / (K + n)`, `n = 0`이면 `prior` 그대로(없으면 `null`) 반환한다.
  - 총점·물리/해석 소계·등급·A 순위는 결합된 항목으로 `rubricOf()`(고해상도 정수 스케일 합산)를 통해 재계산한다.
  - UI에서는 곡별 개별 점수를 공개 화면에 노출하지 않고(정렬 `"점수순"` 포함) 멤버 대시보드 카드에 `"AI 평가 N곡 반영"`만 표시한다.
- **오류/재시도 정책**: `skipped` 항목은 `promptVersion`을 저장해 `PROMPT_VERSION` 변경 시 재시도한다. 응답 파싱 실패(`unparseable`)는 `failCount`를 기록해 1~2회까지는 다음 실행에서 재시도하고 3회 누적 시 영구 스킵한다. 모델 404·스키마 400 등 설정 오류는 스킵을 기록하지 않고 즉시 중단한다.
- **외부 일괄 가져오기 (`scripts/import-ai-scores.mjs`)**:
  - `node scripts/import-ai-scores.mjs <file.csv|file.json> [--dry-run] [--overwrite]`
  - CSV 헤더: `videoId,member,vocalization,pitch,rhythm,range,volume,tone,technique,expression,breath,live` (`member`는 멤버 키 또는 한국어 표시명).
  - 현재 AI 채점 대상이 아닌 영상(단체곡 ≥3명, 비음악/제외/검토대기)은 `not_eligible`로 거부한다.
  - 검증 통과 항목은 멤버별로 `model: "external-import"`, `promptVersion: "import-v1"`, `scoredAt`을 기록해(기존 봇 채점 영상에 2번째 멤버를 추가할 때도 기존 멤버/영상 출처를 유지) `--overwrite` 없이는 기존 항목을 덮어쓰지 않는다.
