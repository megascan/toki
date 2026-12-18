/**
 * Batch-check stream matching against the live provider.
 *
 *   npx tsx scripts/match-batch.ts [count=1000] [outDir=~/.cache/toki-batch]
 *
 * For the top-N AniList anime by popularity, replays what
 * playerResolveWithFallback does — the same resolveRanked: one search per
 * title query, every listing scored, ani-cli runs only for the best few — using
 * ani-cli's own search/episode endpoints on hianime, then checks
 * the pick by its "Aired" start date against AniList's startDate (hianime
 * pages carry no AniList/MAL id). Tests episode 1 and the last released one.
 *
 * HTTP responses are cached under outDir/http, so re-runs after a matching
 * change only cost the AniList fetch.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type AniTitles,
  chooseHit,
  defaultQueryFromTitles,
  episodeTitleFor,
  type MatchTarget,
  matchScore,
  rankListings,
  resolveRanked,
  titleQueryCandidates,
} from "../src/lib/player/matching";

const COUNT = Number(process.argv[2] ?? 1000);
const OUT = process.argv[3] ?? join(homedir(), ".cache", "toki-batch");
/** `--from 1000` starts at popularity rank 1001 — titles the matching wasn't tuned on. */
const FROM = (() => {
  const i = process.argv.indexOf("--from");
  return i > 0 ? Number(process.argv[i + 1]) : 0;
})();
// Shared across runs: a matching change re-uses every page already fetched.
const HTTP = join(homedir(), ".cache", "toki-batch", "http");
mkdirSync(HTTP, { recursive: true });

const PROVIDER = process.env.TOKI_PROVIDER === "hianime" ? "hianime" : "miruro";
const BLIND = process.argv.includes("--blind");
const BASE = "https://hianime.at";
const MIRURO = "https://miruro.cx";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const CONCURRENCY = 2;

// ─── HTTP (cached, throttled) ───────────────────────────────────────────────

let active = 0;
const waiters: (() => void)[] = [];
async function slot<T>(f: () => Promise<T>): Promise<T> {
  while (active >= CONCURRENCY) await new Promise<void>((r) => waiters.push(r));
  active++;
  try {
    return await f();
  } finally {
    active--;
    waiters.shift()?.();
  }
}

async function get(url: string): Promise<string> {
  const file = join(HTTP, createHash("sha1").update(url).digest("hex"));
  if (existsSync(file)) return readFileSync(file, "utf8");
  for (let attempt = 0; ; attempt++) {
    try {
      const body = await slot(async () => {
        const res = await fetch(url, {
          headers: { "User-Agent": UA },
          signal: AbortSignal.timeout(20_000),
        });
        if (res.status === 429) {
          const wait = Number(res.headers.get("retry-after")) || 30;
          await new Promise((r) => setTimeout(r, wait * 1000));
          throw new Error("HTTP 429");
        }
        if (res.status >= 500) throw new Error(`HTTP ${res.status}`);
        return res.text();
      });
      if (/<title>Just a moment/i.test(body)) throw new Error("cloudflare");
      writeFileSync(file, body);
      return body;
    } catch (e) {
      if (attempt >= 8) throw e;
      await new Promise((r) =>
        setTimeout(r, Math.min(60_000, 3000 * 2 ** attempt)),
      );
    }
  }
}

// ─── ani-cli's scraping, ported 1:1 ─────────────────────────────────────────

type Listing = {
  id: string;
  title: string;
  jname?: string;
  kind?: string;
  episodes?: number;
  anilistId?: number;
  malId?: number;
  year?: number;
};

const unescapeHtml = (s: string) =>
  s
    .replace(/&#039;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");

async function search(query: string): Promise<Listing[]> {
  return PROVIDER === "miruro" ? miruroSearch(query) : hianimeSearch(query);
}

async function episodeNames(
  id: string,
): Promise<{ number: string; title: string }[]> {
  return PROVIDER === "miruro"
    ? (await miruroWatch(id)).episodes
    : hianimeEpisodeNames(id);
}

async function episodes(id: string): Promise<Set<string>> {
  return PROVIDER === "miruro"
    ? new Set((await miruroWatch(id)).episodes.map((e) => e.number))
    : hianimeEpisodes(id);
}

async function seasons(
  id: string,
): Promise<{ id: string; title: string; label: string }[]> {
  return PROVIDER === "miruro"
    ? (await miruroWatch(id)).seasons
    : hianimeSeasons(id);
}

async function aired(
  id: string,
): Promise<{ y: number; m: number; d?: number } | null> {
  return PROVIDER === "miruro"
    ? (await miruroWatch(id)).aired
    : hianimeAired(id);
}

function lastQuoted(
  s: string,
  key: string,
  allowEmpty: boolean,
): string | undefined {
  let end = s.length;
  for (;;) {
    const at = s.lastIndexOf(key, end - 1);
    if (at < 0 || end === 0) return undefined;
    const rest = s.slice(at + key.length);
    const q = rest.indexOf('"');
    if (q >= 0 && (allowEmpty || q > 0)) return rest.slice(0, q);
    end = at;
  }
}

function lastSingleId(s: string, key: string): string | undefined {
  let end = s.length;
  for (;;) {
    const at = s.lastIndexOf(key, end - 1);
    if (at < 0 || end === 0) return undefined;
    const rest = s.slice(at + key.length);
    const q = rest.indexOf('"');
    if (q > 0 && rest.startsWith('"]', q)) return rest.slice(0, q);
    end = at;
  }
}

function jsString(s: string): string | undefined {
  try {
    const m = s.match(/^((?:[^"\\]|\\.)*)"/);
    return m ? (JSON.parse(`"${m[1]}"`) as string) : undefined;
  } catch {
    return undefined;
  }
}

const MIRURO_KIND: Record<string, string> = {
  TV: "TV",
  TV_SHORT: "TV",
  MOVIE: "Movie",
  OVA: "OVA",
  ONA: "ONA",
  SPECIAL: "Special",
  MUSIC: "Music",
};

async function miruroSearch(query: string): Promise<Listing[]> {
  const page = await get(
    `${MIRURO}/search?q=${encodeURIComponent(query.replace(/ /g, "+"))}`,
  );
  const out: Listing[] = [];
  for (const line of page.split("\n").filter((l) => l.includes("items:["))) {
    let body = line.slice(line.lastIndexOf("items:[") + 7);
    const e = body.indexOf("],entityItems:");
    if (e >= 0) body = body.slice(0, e);
    const pieces = body.split('},{id:"');
    pieces.forEach((p, i) => {
      const item = `${i > 0 ? '{id:"' : ""}${p}${i < pieces.length - 1 ? "}" : ""}`;
      const m = item.match(
        /^\{id:"([^"]+)".*external_ids:\{(.*)\},title:\{(.*)\},format:(.*)$/s,
      );
      if (!m) return;
      const [, id, ext, title, tail] = m;
      const anilist = lastSingleId(ext, 'anilist:["');
      if (!anilist) return;
      const shown =
        lastQuoted(title, 'english:"', false) ??
        lastQuoted(title, 'romaji:"', true) ??
        title;
      const ri = title.indexOf('romaji:"');
      const romaji = ri >= 0 ? jsString(title.slice(ri + 8)) : undefined;
      const counts =
        tail.match(/episode_counts:\{[^}]*?sub:(\d+)/)?.[1] ??
        tail.match(/episode_count:(\d+)/)?.[1];
      const year = tail.match(/season_year:(\d+)/)?.[1];
      const mal = lastSingleId(ext, 'mal:["');
      out.push({
        id,
        title: shown,
        jname: romaji || undefined,
        kind: MIRURO_KIND[tail.match(/^"([^"]*)"/)?.[1] ?? ""],
        episodes: counts ? Number(counts) : undefined,
        anilistId: Number(anilist),
        malId: mal && /^\d+$/.test(mal) ? Number(mal) : undefined,
        year: year ? Number(year) : undefined,
      });
    });
  }
  return out;
}

type Watch = {
  episodes: { number: string; title: string }[];
  seasons: { id: string; title: string; label: string }[];
  aired: { y: number; m: number; d?: number } | null;
};
const watchCache = new Map<string, Promise<Watch>>();

function miruroWatch(id: string): Promise<Watch> {
  let p = watchCache.get(id);
  if (!p) {
    p = loadWatch(id);
    watchCache.set(id, p);
  }
  return p;
}

function deferred(page: string, key: string): string | undefined {
  const at = page.indexOf(`${key}:`);
  if (at < 0) return undefined;
  const n = page.slice(at, at + 120).match(/\.defer\((\d+)/)?.[1];
  const start = n ? page.indexOf(`.resolve(${n}, `) : -1;
  if (start < 0) return undefined;
  const block = page.slice(start);
  const end = block.indexOf("</script>");
  return end >= 0 ? block.slice(0, end) : block;
}

async function loadWatch(id: string): Promise<Watch> {
  const page = await get(`${MIRURO}/watch/${id}/x?ep=1`);
  const re =
    /[,{;]number:([0-9]+(?:[.][0-9]+)?)|[.]number=([0-9]+(?:[.][0-9]+)?)/g;
  const nums = new Map<number, string>();
  for (const m of page.matchAll(re)) {
    const n = m[1] ?? m[2];
    if (!nums.has(Number(n))) nums.set(Number(n), n);
  }
  const titles = new Map<string, string>();
  const block = deferred(page, "episodesData") ?? "";
  for (const m of block.matchAll(
    /(?:[,{;]number:|[.]number=)([0-9]+(?:[.][0-9]+)?)(?:,title:"|;\w+\.title=")/g,
  )) {
    const t = jsString(block.slice((m.index ?? 0) + m[0].length));
    if (t != null && !titles.has(m[1])) titles.set(m[1], t);
  }
  const episodes = [...nums.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, n]) => ({ number: n, title: titles.get(n) ?? "" }));
  const seasons = (deferred(page, "seasonsData") ?? "")
    .split('{id:"')
    .slice(1)
    .flatMap((item) => {
      const sid = item.slice(0, item.indexOf('"'));
      const head = item.split("},")[0];
      const title =
        lastQuoted(head, 'english:"', false) ??
        lastQuoted(head, 'romaji:"', true) ??
        "";
      const sn = item.match(/seasonNumber:(\d+)/)?.[1];
      const pn = item.match(/partNumber:(\d+)/)?.[1];
      const label =
        `${sn ? `Season ${sn}` : ""}${pn ? ` Part ${pn}` : ""}`.trim();
      return sid && title ? [{ id: sid, title, label }] : [];
    });
  const media = page.slice(Math.max(0, page.indexOf("data:{media:{")));
  const sd = media.match(/startDate:\{year:(\d+),month:(\d+),day:(\d+|null)\}/);
  const aired = sd
    ? {
        y: Number(sd[1]),
        m: Number(sd[2]),
        d: sd[3] === "null" ? undefined : Number(sd[3]),
      }
    : null;
  return { episodes, seasons, aired };
}

async function hianimeSearch(query: string): Promise<Listing[]> {
  // ani-cli: spaces → '+', nothing else encoded.
  const page = await get(`${BASE}/search?keyword=${query.replace(/ /g, "+")}`);
  const main = page.split('id="main-sidebar"')[0].replace(/\n/g, " ");
  const out: Listing[] = [];
  for (const chunk of main.split('<div class="film-detail">').slice(1)) {
    const m = chunk.match(
      /<h3 class="film-name">\s*<a href="[^"]*\/([^"/]*)"\s*title="([^"]*)"/,
    );
    if (m) out.push({ id: m[1], title: unescapeHtml(m[2]) });
  }
  // Card metadata, as player.rs search_meta reads it.
  for (const card of main.split('<div class="flw-item').slice(1)) {
    const detail = card.split('<div class="film-detail">')[1];
    const href = detail?.match(/<a href="([^"]*)"/)?.[1];
    const l =
      href && out.find((o) => o.id === href.slice(href.lastIndexOf("/") + 1));
    if (!l || !detail) continue;
    const jname = detail.match(/data-jname="([^"]*)"/)?.[1];
    if (jname) l.jname = unescapeHtml(jname);
    l.kind = detail.match(/<span class="fdi-item">([^<]*)</)?.[1]?.trim();
    const eps = card.match(/tick-eps">\s*([^<]*)</)?.[1]?.trim();
    if (eps && /^\d+$/.test(eps)) l.episodes = Number(eps);
  }
  return out;
}

/** Episode numbers and titles, as player.rs parse_episode_list reads them. */
async function hianimeEpisodeNames(
  id: string,
): Promise<{ number: string; title: string }[]> {
  const num = id.slice(id.lastIndexOf("-") + 1);
  const raw = await get(`${BASE}/api/theme/episode/list/${num}`);
  const page = raw
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) =>
      String.fromCharCode(parseInt(h, 16)),
    )
    .replace(/\\/g, "");
  return page
    .split("ep-item")
    .slice(1)
    .filter((item) => item.includes(`/watch/${id}?ep=`))
    .flatMap((item) => {
      const number = item.match(/data-number="([^"]*)"/)?.[1];
      const at = item.indexOf("ep-name");
      const title =
        at >= 0 ? (item.slice(at).match(/title="([^"]*)"/)?.[1] ?? "") : "";
      return number ? [{ number, title: unescapeHtml(title) }] : [];
    });
}

async function hianimeEpisodes(id: string): Promise<Set<string>> {
  const num = id.slice(id.lastIndexOf("-") + 1);
  const page = (await get(`${BASE}/api/theme/episode/list/${num}`)).replace(
    /\\/g,
    "",
  );
  const eps = new Set<string>();
  for (const item of page.split("ep-item").slice(1)) {
    const m = item.match(
      /data-number="([^"]*)".*data-id="([0-9]+)".*\/watch\/([^?"]+)[?]ep=/,
    );
    if (m && m[3] === id) eps.add(m[1]);
  }
  return eps;
}

/** A listing page's "More Seasons" strip, as player.rs parse_seasons reads it. */
async function hianimeSeasons(
  id: string,
): Promise<{ id: string; title: string; label: string }[]> {
  const page = await get(`${BASE}/${id}`);
  const list = page
    .split('<div class="os-list">')[1]
    ?.split('<div class="clearfix">')[0];
  if (!list) return [];
  return list
    .split('<a href="')
    .slice(1)
    .flatMap((item) => {
      const href = item.slice(0, item.indexOf('"'));
      const title = item.match(/title="([^"]*)"/)?.[1];
      const label =
        item.match(/<div class="title">([^<]*)</)?.[1]?.trim() ?? "";
      const lid = href.slice(href.lastIndexOf("/") + 1);
      return lid && title
        ? [{ id: lid, title: unescapeHtml(title), label }]
        : [];
    });
}

const MONTHS = [
  "jan",
  "feb",
  "mar",
  "apr",
  "may",
  "jun",
  "jul",
  "aug",
  "sep",
  "oct",
  "nov",
  "dec",
];

/** "Aired: Oct 5, 2026 to ?" → {y,m,d}. */
async function hianimeAired(
  id: string,
): Promise<{ y: number; m: number; d?: number } | null> {
  const page = await get(`${BASE}/${id}`);
  const i = page.indexOf("Aired:");
  if (i < 0) return null;
  const text = page.slice(i, i + 300).replace(/<[^>]+>/g, " ");
  const m = text.match(/Aired:\s*([A-Za-z]{3})[a-z]*\s+(\d{1,2})?,?\s*(\d{4})/);
  if (!m) return null;
  const mon = MONTHS.indexOf(m[1].toLowerCase()) + 1;
  return mon
    ? { y: Number(m[3]), m: mon, d: m[2] ? Number(m[2]) : undefined }
    : null;
}

// ─── AniList ────────────────────────────────────────────────────────────────

type Media = {
  id: number;
  title: AniTitles;
  synonyms: string[] | null;
  streamingEpisodes?: { title: string | null }[] | null;
  relations?: {
    edges: {
      relationType: string | null;
      node: { type: string | null; episodes: number | null } | null;
    }[];
  } | null;
  format: string | null;
  status: string | null;
  episodes: number | null;
  startDate: { year: number | null; month: number | null; day: number | null };
  nextAiringEpisode: { episode: number } | null;
};

async function topAnime(n: number): Promise<Media[]> {
  const cache = join(
    OUT,
    FROM
      ? `anilist-${FROM + 1}-${FROM + n}-v4.json`
      : `anilist-top-${n}-v4.json`,
  );
  if (existsSync(cache)) return JSON.parse(readFileSync(cache, "utf8"));
  const out: Media[] = [];
  // 50 per page: rank FROM+1 is the first entry of page FROM/50 + 1.
  for (let page = Math.floor(FROM / 50) + 1; out.length < n; page++) {
    const res = await fetch("https://graphql.anilist.co", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        query: `query($p:Int){Page(page:$p,perPage:50){media(type:ANIME,sort:POPULARITY_DESC,status_not:NOT_YET_RELEASED){
          id title{romaji english native userPreferred} synonyms streamingEpisodes{title} relations{edges{relationType node{type episodes}}} format status episodes
          startDate{year month day} nextAiringEpisode{episode}}}}`,
        variables: { p: page },
      }),
    });
    if (res.status === 429) {
      await new Promise((r) => setTimeout(r, 30_000));
      page--;
      continue;
    }
    const json = (await res.json()) as { data: { Page: { media: Media[] } } };
    out.push(...json.data.Page.media);
    console.error(`AniList page ${page}: ${out.length}/${n}`);
    // AniList allows 30 requests a minute (degraded mode): stay under it.
    await new Promise((r) => setTimeout(r, 2500));
  }
  writeFileSync(cache, JSON.stringify(out.slice(0, n)));
  return out.slice(0, n);
}

/** Last episode the app would let you play (MediaPage's maxReleased, minus progress). */
function lastEpisode(m: Media): number {
  const next = m.nextAiringEpisode?.episode;
  if (next != null && next > 1) return next - 1;
  if (m.episodes && m.episodes > 0) return m.episodes;
  return 1;
}

function sameStart(a: { y: number; m: number; d?: number }, m: Media): boolean {
  const s = m.startDate;
  if (s.year == null || s.month == null) return false;
  if (a.y !== s.year) return false;
  if (a.d == null || s.day == null) return a.m === s.month;
  const da = Date.UTC(a.y, a.m - 1, a.d);
  const db = Date.UTC(s.year, s.month - 1, s.day);
  return Math.abs(da - db) <= 3 * 86_400_000;
}

// ─── Replay playerResolveWithFallback ───────────────────────────────────────

type Outcome =
  | {
      kind: "ok" | "wrong" | "unverified" | "title-unchecked" | "mapped-other";
      listing: Listing;
      query: string;
      nth: number;
      score?: number;
      titleScore?: number;
      dateFit?: number;
      aired?: string;
      mapped?: string;
    }
  | { kind: "none"; reason: string };

/** ani-cli runs the app would start (each costs ~5 provider requests). */
let aniCliRuns = 0;

async function resolve(m: Media, ep: number): Promise<Outcome> {
  const target: MatchTarget = {
    ...m.title,
    synonyms: m.synonyms,
    format: m.format,
    year: m.startDate.year,
    episodes: m.episodes,
    episode: ep,
    start: m.startDate,
    status: m.status,
    episodeTitle: episodeTitleFor(m.streamingEpisodes, ep),
    prequelEpisodes:
      m.relations?.edges.find(
        (e) => e.relationType === "PREQUEL" && e.node?.type === "ANIME",
      )?.node?.episodes ?? null,
    anilistId: PROVIDER === "miruro" ? m.id : null,
  };
  const queries = titleQueryCandidates(
    { ...m.title, synonyms: m.synonyms },
    defaultQueryFromTitles(m.title),
  );
  if (BLIND) return blind(m, ep, queries, target);
  let rangeMiss = false;
  const outcome = await resolveRanked({
    queries,
    target,
    search: async (q) =>
      (await search(q)).map((l, i) => ({ index: i + 1, ...l })),
    listing: async (id) => {
      const d = await aired(id);
      return {
        aired: d ? { year: d.y, month: d.m, day: d.d } : null,
        seasons: await seasons(id),
        episodeCount: (await episodes(id)).size || null,
        episodes: await episodeNames(id),
      };
    },
    // One ani-cli run, resolved to the listing it would play.
    run: async (query, nth, episode = ep) => {
      aniCliRuns++;
      const listing = (await search(query))[nth - 1];
      if (!listing) return null; // ani-cli: "Invalid anime selection"
      if (!(await episodes(listing.id)).has(String(episode)))
        throw new Error("invalid episode");
      return { listing, matchedTitle: `${listing.title} Episode ${episode}` };
    },
    onError: () => {
      rangeMiss = true;
    },
  });
  if (outcome.kind !== "hit") {
    const reason =
      outcome.kind === "unsearchable"
        ? "no results"
        : outcome.numbering
          ? `numbering differs on “${outcome.numbering}”`
          : outcome.wrongSeason
            ? "only wrong-season listings"
            : rangeMiss
              ? "episode not on listing"
              : "no results";
    return { kind: "none", reason };
  }
  const { listing } = outcome.hit;
  if (outcome.idMatch) idShortcuts++;
  if (PROVIDER === "miruro" && listing.anilistId != null) {
    return {
      kind:
        listing.anilistId === m.id
          ? "ok"
          : outcome.mapping
            ? "mapped-other"
            : "wrong",
      listing,
      query: outcome.query,
      nth: outcome.selectNth,
      score: outcome.score,
      titleScore: outcome.titleScore,
      dateFit: outcome.dateFit,
      mapped: outcome.mapping
        ? `${outcome.mapping} → ep ${outcome.episode}`
        : undefined,
    };
  }
  // A split cour's later part airs after AniList's start: check the part it continues.
  const date = await aired(
    outcome.mapping === "continuation" && outcome.anchorId
      ? outcome.anchorId
      : listing.id,
  );
  // Episode 0 split off: AniList's start date is the special's; the series follows within days.
  const ep0Gap =
    outcome.mapping === "ep0" && date && m.startDate.year
      ? Math.abs(
          Date.UTC(date.y, date.m - 1, date.d ?? 1) -
            Date.UTC(
              m.startDate.year,
              (m.startDate.month ?? 1) - 1,
              m.startDate.day ?? 1,
            ),
        ) <=
        10 * 86_400_000
      : false;
  // hianime fills unknown dates with Jan 1 of the year: nothing to check against.
  const placeholder =
    date != null && date.m === 1 && date.d === 1 && m.startDate.month !== 1;
  // Placed by episode title: the date can't confirm it (another season's listing) —
  // needs a hand-checked verdict to count.
  const kind =
    outcome.mapping === "title"
      ? "title-unchecked"
      : !date || placeholder
        ? "unverified"
        : sameStart(date, m) || ep0Gap
          ? "ok"
          : "wrong";
  return {
    kind,
    listing,
    query: outcome.query,
    nth: outcome.selectNth,
    score: outcome.score,
    titleScore: outcome.titleScore,
    dateFit: outcome.dateFit,
    mapped: outcome.mapping
      ? `${outcome.mapping} → ep ${outcome.episode}`
      : undefined,
    aired: date ? `${date.y}-${date.m}-${date.d ?? "?"}` : undefined,
  };
}

let idShortcuts = 0;

async function blind(
  m: Media,
  ep: number,
  queries: string[],
  target: MatchTarget,
): Promise<Outcome> {
  const attempts = queries
    .slice(0, 6)
    .flatMap((query) => [1, 2, 3].map((nth) => ({ query, nth })));
  const runs = attempts.map(async ({ query, nth }) => {
    aniCliRuns++;
    const listing = (await search(query))[nth - 1];
    if (!listing) return null;
    if (!(await episodes(listing.id)).has(String(ep)))
      throw new Error("invalid episode");
    return { listing, matchedTitle: `${listing.title} Episode ${ep}` };
  });
  for (const r of runs) r.catch(() => undefined);
  const chosen = await chooseHit(runs, target, () => undefined);
  if (!chosen) return { kind: "none", reason: "blind: nothing played" };
  const { listing } = chosen.hit;
  const kind =
    listing.anilistId != null
      ? listing.anilistId === m.id
        ? "ok"
        : "wrong"
      : "unverified";
  return {
    kind,
    listing,
    query: attempts[chosen.index].query,
    nth: attempts[chosen.index].nth,
  };
}

/** When the pick is wrong/missing: which listing in any result set is the right one? */
async function findCorrect(m: Media): Promise<Listing | null> {
  const queries = titleQueryCandidates(
    { ...m.title, synonyms: m.synonyms },
    defaultQueryFromTitles(m.title),
  );
  const seen = new Map<string, Listing>();
  for (const q of queries) for (const l of await search(q)) seen.set(l.id, l);
  if (PROVIDER === "miruro")
    return [...seen.values()].find((l) => l.anilistId === m.id) ?? null;
  // Same start date *and* a title that resembles it — a date alone finds whatever else aired that day.
  const target: MatchTarget = {
    ...m.title,
    synonyms: m.synonyms,
    format: m.format,
  };
  for (const l of seen.values()) {
    const fits = Math.max(
      matchScore(`${l.title} Episode 1`, target),
      l.jname ? matchScore(l.jname, target) : 0,
    );
    if (fits < 40) continue;
    const d = await aired(l.id);
    if (d && sameStart(d, m)) return l;
  }
  return null;
}

// ─── Run ────────────────────────────────────────────────────────────────────

type Row = {
  rank: number;
  id: number;
  title: string;
  format: string | null;
  ep: number;
  kind: string;
  picked?: string;
  query?: string;
  nth?: number;
  reason?: string;
  correct?: string | null;
  aired?: string;
  start?: string;
  score?: number;
  titleScore?: number;
  dateFit?: number;
  mapped?: string;
};

/** `TOKI_DEBUG_IDS=21,97940 npx tsx scripts/match-batch.ts`: every listing, scored, with its aired date. */
async function debug(ids: number[]) {
  const all = await topAnime(COUNT);
  for (const m of all.filter((x) => ids.includes(x.id))) {
    const ep = lastEpisode(m);
    const target: MatchTarget = {
      ...m.title,
      synonyms: m.synonyms,
      format: m.format,
      year: m.startDate.year,
      episodes: m.episodes,
      episode: ep,
      start: m.startDate,
    };
    const queries = titleQueryCandidates(
      { ...m.title, synonyms: m.synonyms },
      defaultQueryFromTitles(m.title),
    );
    console.log(
      `\n#${m.id} ${m.title.english ?? m.title.romaji} | romaji ${m.title.romaji} | ${m.format} ${m.episodes} eps | start ${m.startDate.year}-${m.startDate.month}-${m.startDate.day} | likely ep ${ep}`,
    );
    console.log(`  synonyms: ${JSON.stringify(m.synonyms)}`);
    console.log(`  queries: ${JSON.stringify(queries)}`);
    const results = await Promise.all(
      queries.map(async (q) => ({
        query: q,
        listings: (await search(q)).map((l, i) => ({ index: i + 1, ...l })),
      })),
    );
    for (const c of rankListings(results, target).slice(0, 8)) {
      const l = results.flatMap((r) => r.listings).find((x) => x.id === c.id)!;
      const d = await aired(c.id);
      console.log(
        `  ${String(Math.round(c.score)).padStart(4)}  ${c.title} | ${l.jname} | ${l.kind} ${l.episodes} eps | aired ${d ? `${d.y}-${d.m}-${d.d}` : "?"} | via “${c.query}” #${c.selectNth} | exact=${c.exact} title=${c.titleScore} distinct=${c.hasAllDistinct} rare=${c.missesRare}`,
      );
    }
  }
}

async function main() {
  if (process.env.TOKI_DEBUG_IDS)
    return debug(process.env.TOKI_DEBUG_IDS.split(",").map(Number));
  const media = await topAnime(COUNT);
  console.error(`AniList: ${media.length} titles`);
  const rows: Row[] = [];
  let done = 0;
  await Promise.all(
    media.map(async (m, i) => {
      const eps = Array.from(new Set([1, lastEpisode(m)]));
      for (const ep of eps) {
        let row: Row;
        try {
          const o = await resolve(m, ep);
          row = {
            rank: FROM + i + 1,
            id: m.id,
            title: m.title.english ?? m.title.romaji ?? "",
            format: m.format,
            ep,
            kind: o.kind,
            start: `${m.startDate.year}-${m.startDate.month}-${m.startDate.day}`,
            ...(o.kind === "none"
              ? { reason: o.reason }
              : {
                  picked: o.listing.title,
                  query: o.query,
                  nth: o.nth,
                  aired: o.aired,
                  score: o.score,
                  titleScore: o.titleScore,
                  dateFit: o.dateFit,
                  mapped: o.mapped,
                }),
          };
          if (o.kind !== "ok")
            row.correct = (await findCorrect(m))?.title ?? null;
          // Nothing played and no listing in any search result has AniList's start date:
          // the provider likely doesn't carry it under any name we search. Checked by hand.
          if (o.kind === "none" && row.correct === null) row.kind = "absent";
          // Same listing title, nothing in the results with AniList's exact date: hianime's
          // "Aired" is often the TV date vs AniList's premiere/streaming date. Count apart.
          // Only for a (near-)identical title: a different-looking listing within months is suspect.
          const sameTitle = o.kind !== "none" && (o.score ?? 0) >= 100;
          if (
            o.kind === "wrong" &&
            row.correct === null &&
            o.aired &&
            m.startDate.year &&
            sameTitle
          ) {
            const [y, mo, d] = o.aired.split("-").map(Number);
            const diff = Math.abs(
              Date.UTC(y, mo - 1, d || 1) -
                Date.UTC(
                  m.startDate.year,
                  (m.startDate.month ?? 1) - 1,
                  m.startDate.day ?? 1,
                ),
            );
            if (diff <= 120 * 86_400_000) row.kind = "ok-date-fuzzy";
          }
        } catch (e) {
          row = {
            rank: FROM + i + 1,
            id: m.id,
            title: m.title.english ?? m.title.romaji ?? "",
            format: m.format,
            ep,
            kind: "error",
            reason: String(e),
          };
        }
        rows.push(row);
      }
      if (++done % 50 === 0) console.error(`${done}/${media.length}`);
    }),
  );
  rows.sort((a, b) => a.rank - b.rank || a.ep - b.ep);
  // Hand-checked cases the date oracle can't settle (scripts/match-verdicts.json).
  const verdictFile = join(import.meta.dirname, "match-verdicts.json");
  const verdicts: Record<
    string,
    { verdict: string; note: string; picked?: string }
  > = existsSync(verdictFile)
    ? JSON.parse(readFileSync(verdictFile, "utf8"))
    : {};
  for (const r of rows) {
    const v = verdicts[`${r.id}:${r.ep}`];
    if (!v || r.kind === "ok") continue;
    r.reason = `${r.reason ? `${r.reason}; ` : ""}hand-checked: ${v.note}`;
    // A verdict covers the listing it was checked against, not whatever plays now.
    if (v.verdict === "ok" && r.picked && (!v.picked || v.picked === r.picked))
      r.kind = "ok-by-hand";
    else if (v.verdict === "absent" && r.kind !== "wrong" && !r.picked)
      r.kind = "absent";
    else if (v.verdict === "provider-mismatch" && !r.picked) r.kind = "absent";
  }
  writeFileSync(join(OUT, "results.json"), JSON.stringify(rows, null, 1));

  const count = (k: string) => rows.filter((r) => r.kind === k).length;
  const lines = [
    `checks: ${rows.length}  ok: ${count("ok")}  ok-date-fuzzy: ${count("ok-date-fuzzy")}  wrong: ${count("wrong")}  none: ${count("none")}  unverified: ${count("unverified")}  absent: ${count("absent")}  ok-by-hand: ${count("ok-by-hand")}  title-unchecked: ${count("title-unchecked")}  error: ${count("error")}`,
    `ani-cli runs: ${aniCliRuns} (${(aniCliRuns / rows.length).toFixed(2)} per check)  provider: ${PROVIDER}${BLIND ? " (blind -S 1..3)" : ""}  id shortcut: ${idShortcuts}  mapped-other: ${count("mapped-other")}`,
    `wrong but correct listing was in results: ${rows.filter((r) => r.kind === "wrong" && r.correct).length}`,
    `none but correct listing was in results: ${rows.filter((r) => r.kind === "none" && r.correct).length}`,
    "",
    ...rows
      .filter((r) => !["ok", "ok-date-fuzzy", "ok-by-hand"].includes(r.kind))
      .map(
        (r) =>
          `#${r.rank} [${r.kind}] ${r.title} (${r.format}) ep ${r.ep}` +
          (r.picked
            ? ` → picked “${r.picked}” via “${r.query}” #${r.nth}${r.mapped ? ` (${r.mapped})` : ""} [aired ${r.aired} vs ${r.start}]`
            : ` → ${r.reason}`) +
          (r.kind === "error"
            ? ""
            : r.correct
              ? ` | correct: “${r.correct}”`
              : " | correct: not in results"),
      ),
  ];
  writeFileSync(join(OUT, "summary.txt"), lines.join("\n") + "\n");
  console.error(lines.slice(0, 4).join("\n"));
}

void main();
