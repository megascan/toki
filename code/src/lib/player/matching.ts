/**
 * Pure title matching — which ani-cli queries to try, and whether a provider
 * listing is the season we asked for. No Tauri imports, so
 * scripts/match-batch.ts can run it against the live provider.
 */

export type AniTitles = {
  romaji?: string | null;
  english?: string | null;
  native?: string | null;
  userPreferred?: string | null;
};

/** `-S` indices to try: the saved match first, then the top few results. */
export function matchIndices(selectNth?: number): number[] {
  const start = selectNth && selectNth > 0 ? selectNth : 1;
  return Array.from(new Set([start, 1, 2, 3])).filter((n) => n >= 1 && n <= 8);
}

export function defaultQueryFromTitles(title: {
  romaji?: string | null;
  english?: string | null;
  native?: string | null;
  userPreferred?: string | null;
}): string {
  return (
    title.english?.trim() ||
    title.userPreferred?.trim() ||
    title.romaji?.trim() ||
    title.native?.trim() ||
    ""
  );
}

/** Provider search is literal about punctuation and spacing — a few looser spellings. */
function queryVariants(t: string): string[] {
  const straight = t.replace(/[’‘]/g, "'").replace(/[“”]/g, '"');
  return [
    straight,
    // "[Oshi no Ko]" / "Re:ZERO -Starting Life…-" → plain words.
    straight
      .replace(/[[\]【】]/g, " ")
      .replace(/\s+-\s*|\s*-\s+/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
    // "Fruits Basket (2019)" → "Fruits Basket": the other versions too (scoring keeps them apart).
    straight.replace(/\s*\((?:19|20)\d\d\)\s*$/, ""),
    // "Girls und Panzer" is "Girls & Panzer" there.
    straight.replace(/\s+und\s+/gi, " & "),
    // "PERSONA5" → "PERSONA 5".
    straight.replace(/(\p{L})(\d)/gu, "$1 $2"),
    // "Banished from the Hero's Party, I Decided to…" → the part before the first break.
    straight.split(/\s*[:,;~]\s+|\s+-\s+|\s+–\s+/)[0],
  ];
}

/**
 * Synonyms worth a search: Latin-script and mostly made of a main title's
 * words ("K Project" for "K") — not translations ("Llegando a ti: Temporada 2"),
 * whose results are other shows entirely.
 */
function synonymQueries(
  synonyms: string[] | null | undefined,
  mains: string[],
  hasEnglish: boolean,
): string[] {
  const mainWords = new Set(mains.flatMap(tokens));
  const squash = (t: string) =>
    t
      .normalize("NFKD")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, "");
  const mainSquashed = new Set(mains.map(squash));
  const latin = (synonyms ?? []).filter((s) =>
    /^[\p{Script=Latin}\p{N}\p{P}\p{S}\s]+$/u.test(s.trim()),
  );
  const close = latin.filter((s) => {
    // A respelling of a main title ("Mo Dao Zu Shi" = "Modao Zushi").
    if (mainSquashed.has(squash(s))) return true;
    const words = tokens(s).filter((t) => !LIGHT_WORDS.has(t));
    return (
      words.length > 0 &&
      words.filter((t) => mainWords.has(t)).length / words.length > 0.6
    );
  });
  // No English title on AniList: its Latin synonyms are usually the English names
  // ("Dawang Raoming" is "Spare Me, Great Lord!").
  const english = hasEnglish
    ? []
    : latin.filter((s) => !close.includes(s)).slice(0, 2);
  return [...close, ...english].slice(0, 4);
}

/** Cap on searches per play (each is one request; results are cached). */
export const MAX_QUERIES = 10;

export function titleQueryCandidates(
  title:
    | {
        romaji?: string | null;
        english?: string | null;
        native?: string | null;
        userPreferred?: string | null;
        synonyms?: string[] | null;
      }
    | undefined,
  primary?: string,
): string[] {
  const mains = [primary, title?.english, title?.userPreferred, title?.romaji]
    .map((s) => s?.trim())
    .filter((s): s is string => Boolean(s));
  const raw = [
    ...mains,
    title?.english?.replace(/\s*Season\s+\d+/i, "").trim(),
    title?.romaji?.replace(/\s*\d+(st|nd|rd|th)\s+Season/i, "").trim(),
    ...mains.flatMap(queryVariants),
    ...synonymQueries(title?.synonyms, mains, Boolean(title?.english?.trim())),
  ].filter((s): s is string => Boolean(s && s.trim().length >= 1));

  const seen = new Set<string>();
  const out: string[] = [];
  for (const q of raw) {
    const key = q.toLowerCase().replace(/\s+/g, " ").trim();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(q.trim());
  }
  return out.slice(0, MAX_QUERIES);
}

export const EPISODE_SUFFIX = /\s+Episode\s+\S+\s*$/i;
const ROMAN: Record<string, number> = {
  ii: 2,
  iii: 3,
  iv: 4,
  v: 5,
  vi: 6,
  vii: 7,
  viii: 8,
};

const ORDINAL_WORDS: Record<string, number> = {
  first: 1,
  second: 2,
  third: 3,
  fourth: 4,
  fifth: 5,
  sixth: 6,
  seventh: 7,
  eighth: 8,
};
const SEASON_WORD = /\bseason\s*(\d+)\b/i;
const SEASON_ORD = /\b(\d+)(?:st|nd|rd|th)\s+season\b/i;
const SEASON_ORD_WORD =
  /\b(first|second|third|fourth|fifth|sixth|seventh|eighth)\s+season\b/i;
const SEASON_ROMAN = /\s(ii|iii|iv|v|vi|vii|viii)(?=\s*$|\s*[:,]|\s+part\b)/i;
/** "My Hero Academia 2" — a bare trailing 2–12, but not "Kaiju No. 8" / "Part 2" / "Vol. 3". */
const SEASON_DIGIT =
  /(?<!\b(?:no|vol|part|cour|episode|ep|movie|film|series|#)\.?)\s([2-9]|1[0-2])(?=\s*$|\s*:)/i;

/** Explicit season number in a title ("Season 2", "2nd/Second Season", trailing "II" or "2"), else null. */
export function seasonOf(title: string): number | null {
  const m =
    title.match(SEASON_WORD) ??
    title.match(SEASON_ORD) ??
    title.match(SEASON_DIGIT);
  if (m) return Number(m[1]);
  const w = title.match(SEASON_ORD_WORD);
  if (w) return ORDINAL_WORDS[w[1].toLowerCase()];
  const r = title.match(SEASON_ROMAN);
  return r ? ROMAN[r[1].toLowerCase()] : null;
}

function stripSeason(title: string): string {
  return title
    .replace(SEASON_WORD, " ")
    .replace(SEASON_ORD, " ")
    .replace(SEASON_ORD_WORD, " ")
    .replace(SEASON_ROMAN, " ")
    .replace(SEASON_DIGIT, " ")
    .replace(/\((?:tv|uncensored|sub|dub)\)/gi, " ");
}

function seasonBase(title: string): string {
  return stripSeason(title)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

const ORDINAL_TOKEN: Record<string, string> = {
  first: "1st",
  second: "2nd",
  third: "3rd",
  fourth: "4th",
  fifth: "5th",
  sixth: "6th",
};

function tokens(title: string): string[] {
  return (
    stripSeason(title.normalize("NFKC").replace(/\u2044/g, "/"))
      .toLowerCase()
      // "Ranma1/2" = "Ranma ½" (NFKC: "1⁄2"), "PERSONA5" = "Persona 5".
      .replace(/(\p{L})(\d)/gu, "$1 $2")
      .replace(/&/g, " and ")
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean)
      // German titles keep "und" ("Girls und Panzer"); providers often write "&".
      .map(
        (t) =>
          ORDINAL_TOKEN[t] ?? (t === "cour" ? "part" : t === "und" ? "and" : t),
      )
  );
}

/** Words that mark a side release rather than the main series. */
const SIDE_WORDS = new Set([
  "recap",
  "special",
  "specials",
  "ova",
  "ovas",
  "oad",
  "movie",
  "film",
  "theater",
  "theatre",
  "picture",
  "drama",
  "shuu",
  "extra",
  "mini",
  "chibi",
  "web",
  "prologue",
  "pv",
  "short",
  "shorts",
  "summary",
  "digest",
  "epilogue",
  "ng",
  // The same words in romanized Japanese ("Tokubetsu-hen" = "Specials").
  "tokubetsu",
  "tokubetsuhen",
  "gekijouban",
  "gekijoban",
  "soushuuhen",
  "soushuhen",
  "omake",
  "bangai",
  "bangaihen",
]);
const SIDE_FORMATS = new Set(["OVA", "SPECIAL", "MUSIC"]);
const MOVIE_WORDS = new Set(["movie", "film", "theater", "theatre"]);
/** Filler that every title in a franchise shares — weighs less than a distinctive word. */
const LIGHT_WORDS = new Set([
  "the",
  "a",
  "an",
  "of",
  "and",
  "in",
  "on",
  "to",
  "no",
  "wa",
  "ga",
  "wo",
  "ni",
  "de",
  "movie",
  "film",
  "season",
  "part",
  "tv",
]);
const weight = (t: string) => (LIGHT_WORDS.has(t) ? 0.3 : 1);
/** Sequel words ("2nd", "final") on a listing when the entry has none. */
const SEQUEL_WORDS = /^(?:[2-9](?:nd|rd|th)|final)$/;

export type MatchTarget = AniTitles & {
  synonyms?: string[] | null;
  /** AniList format (TV, MOVIE, OVA, …): side-release words only count against TV-ish entries. */
  format?: string | null;
  /** Start year — tells remakes apart ("Fruits Basket (2001)" vs 2019). */
  year?: number | null;
  /** AniList episode count, when known. */
  episodes?: number | null;
  /** The episode about to be played. */
  episode?: number;
  /** Episodes of AniList's direct prequel (an anime), when it has one. */
  prequelEpisodes?: number | null;
  /** AniList's title for the episode about to be played (its streaming listing), when known. */
  episodeTitle?: string | null;
  /** AniList status: a long-finished show's episode count is settled. */
  status?: string | null;
  /** AniList start date: checked against a listing's "Aired" date when it's a close call. */
  start?: {
    year?: number | null;
    month?: number | null;
    day?: number | null;
  } | null;
  anilistId?: number | null;
};

function targetNames(t: MatchTarget): string[] {
  return [t.english, t.romaji, t.userPreferred, ...(t.synonyms ?? [])].filter(
    (s): s is string => Boolean(s?.trim()),
  );
}

/** Season AniList gives this entry, 1 when its main titles are unnumbered. */
function wantedSeason(t: MatchTarget): number {
  return Math.max(
    1,
    ...[t.english, t.romaji, t.userPreferred].map((n) =>
      n ? (seasonOf(n) ?? 1) : 1,
    ),
  );
}

/** Same, but synonyms count too ("Kaguya-sama: Love is War?" → "… Season 2"). Too loose to reject on. */
function likelySeason(t: MatchTarget): number {
  return Math.max(
    wantedSeason(t),
    ...(t.synonyms ?? []).map((n) => seasonOf(n) ?? 1),
  );
}

/**
 * How well a provider listing title fits this AniList entry, 0–100.
 * 100 = same words and same season as one of its titles. Extra words, a
 * season mismatch, recap/OVA/movie words on a series, a sequel word the
 * entry doesn't have, or another year all cost.
 */
export function matchScore(matchedTitle: string, target: MatchTarget): number {
  const matched = matchedTitle.replace(EPISODE_SUFFIX, "");
  const got = tokens(matched);
  if (!got.length) return 0;
  const gotSet = new Set(got);
  const gotWeight = [...gotSet].reduce((n, t) => n + weight(t), 0);
  const gotSeason = seasonOf(matched) ?? 1;
  const names = targetNames(target);
  const nameTokens = new Set(names.flatMap(tokens));
  const likely = likelySeason(target);
  let best = 0;
  // Each title is judged with its own season: "Dr. STONE NEW WORLD" (unnumbered)
  // fits "Dr. Stone: New World", even though a synonym says "3rd Season".
  for (const name of names) {
    const want = new Set(tokens(name));
    if (!want.size) continue;
    let common = 0;
    let wantWeight = 0;
    for (const w of want) {
      wantWeight += weight(w);
      if (gotSet.has(w)) common += weight(w);
    }
    let score = (200 * common) / (wantWeight + gotWeight);
    // An unnumbered title says nothing about an explicitly numbered listing —
    // compare that against what the synonyms say instead.
    const nameSeason =
      seasonOf(name) ?? (seasonOf(matched) != null ? likely : 1);
    if (nameSeason !== gotSeason) score -= 40;
    best = Math.max(best, score);
  }
  // Synonyms can still break a tie ("Love is War?" is really season 2).
  if (gotSeason !== likely) best -= 20;
  const isMovie = target.format === "MOVIE";
  const isSide = SIDE_FORMATS.has(target.format ?? "");
  if (isSide) {
    if (got.some((t) => SIDE_WORDS.has(t))) best += 15;
  } else if (
    got.some(
      (t) =>
        SIDE_WORDS.has(t) &&
        !nameTokens.has(t) &&
        !(isMovie && MOVIE_WORDS.has(t)),
    )
  ) {
    best -= 30;
  }
  if (isMovie && got.some((t) => MOVIE_WORDS.has(t))) best += 10;
  if (gotSet.has("tv") && !nameTokens.has("tv")) best -= 20;
  if (got.some((t) => SEQUEL_WORDS.test(t) && !nameTokens.has(t))) best -= 25;
  if (target.year) {
    const years = got
      .filter((t) => /^(19[5-9]\d|20[0-4]\d)$/.test(t))
      .map(Number);
    if (years.length && !years.includes(target.year)) best -= 30;
  }
  return Math.min(100, Math.max(0, Math.round(best)));
}

export const EXACT_MATCH = 100;

/**
 * Await attempts in priority order. An exact title match returns at once
 * (nothing later can beat it); otherwise every attempt settles and the best
 * fit wins. `onError` sees each failure and may rethrow to abort.
 */
export async function chooseHit<H extends { matchedTitle?: string }>(
  runs: Promise<H | null>[],
  target: MatchTarget,
  onError: (e: unknown) => void,
): Promise<{ hit: H; index: number } | null> {
  const hits: { hit: H; index: number; matchedTitle?: string }[] = [];
  for (let index = 0; index < runs.length; index++) {
    let hit: H | null;
    try {
      hit = await runs[index];
    } catch (e) {
      onError(e);
      continue;
    }
    if (!hit) continue;
    if (
      hit.matchedTitle &&
      !isWrongSeason(hit.matchedTitle, target) &&
      matchScore(hit.matchedTitle, target) >= EXACT_MATCH
    ) {
      return { hit, index };
    }
    hits.push({ hit, index, matchedTitle: hit.matchedTitle });
  }
  const best = pickBest(hits, target);
  return best ? { hit: best.hit, index: best.index } : null;
}

/** Listings that played but were all ruled out by the season check. */
export function onlyWrongSeason(
  titles: (string | undefined)[],
  target: MatchTarget,
): string | null {
  return titles.find((t) => t && isWrongSeason(t, target)) ?? null;
}

/**
 * Of the listings that played, the one that best fits the entry; ties go to
 * the earlier (higher-priority) attempt. Hard season mismatches are dropped.
 */
export function pickBest<T extends { matchedTitle?: string }>(
  hits: T[],
  target: MatchTarget,
): T | null {
  let best: T | null = null;
  let bestScore = -1;
  for (const h of hits) {
    if (isWrongSeason(h.matchedTitle, target)) continue;
    // No title to judge by (debug fallback) — keep it, but behind anything we can verify.
    const s = h.matchedTitle ? matchScore(h.matchedTitle, target) : 1;
    if (s > bestScore) {
      best = h;
      bestScore = s;
    }
  }
  return best;
}

/**
 * True when the provider listing is surely another season than the sequel we
 * asked for: a different explicit season number, or the bare season-1 title.
 * Only enforced when AniList itself numbers the season.
 */
export function isWrongSeason(
  matchedTitle: string | undefined,
  title: MatchTarget | undefined,
): boolean {
  if (!matchedTitle || !title) return false;
  const wanted = wantedSeason(title);
  const matched = matchedTitle.replace(EPISODE_SUFFIX, "");
  const got = seasonOf(matched);
  // A first season asked for — nothing in AniList's titles or synonyms says
  // sequel — and the listing says "Season 2+": that's surely a later season.
  if (wanted < 2) return got != null && got >= 2 && likelySeason(title) < 2;
  if (got != null) return got !== wanted;
  // Unnumbered: only the bare franchise title is surely season 1 — the numbered
  // title minus its number ("Black Clover Season 2" → "Black Clover"). A title
  // that's unnumbered itself ("NieR:Automata Ver1.1a Cour 2") proves nothing.
  // Arc-named sequels ("Tokyo Ghoul √A") and movies are left to matchScore.
  const base = seasonBase(matched);
  return [title.english, title.romaji, title.userPreferred].some(
    (n) => n && seasonOf(n) === wanted && seasonBase(n) === base,
  );
}

// ─── Ranked resolve: search once, play only the best few ────────────────────

/** One provider search result; `index` is ani-cli's `-S` number for it. */
export type SearchListing = {
  index: number;
  id: string;
  title: string;
  /** Provider's Japanese/romaji name, often with a year: "Hunter x Hunter (2011)". */
  jname?: string;
  /** "TV", "Movie", "OVA", "ONA", "Special", … */
  kind?: string;
  /** Episodes the provider has. */
  episodes?: number;
  anilistId?: number;
  malId?: number;
  year?: number;
};

const KIND_OF_FORMAT: Record<string, string> = {
  TV: "tv",
  TV_SHORT: "tv",
  MOVIE: "movie",
  OVA: "ova",
  ONA: "ona",
  SPECIAL: "special",
  MUSIC: "music",
};
const SERIES_KINDS = new Set(["tv", "ona"]);

function compatibleKinds(a: string, b: string): boolean {
  const extra = (k: string) => EXTRA_KINDS.has(k) || k === "movie";
  return (
    a === b ||
    (SERIES_KINDS.has(a) && SERIES_KINDS.has(b)) ||
    (extra(a) && extra(b))
  );
}

/**
 * Played as it is, this listing would be another release than the entry: a TV
 * series for a one-off (Non Non Biyori's TV run for its Okinawa OVA), a 7-episode
 * shorts collection for a single OVA, a movie for a series. Mappings (episode 0,
 * merged parts) decide those cases explicitly instead.
 */
/**
 * One-off releases (movies, OVAs, specials) come in families of near-identical
 * titles, and the provider often lacks the one asked for — its sibling then looks
 * like a good match. Play one only on evidence: the provider's Japanese name is
 * exactly AniList's, the air date is within two months, or the title is
 * near-identical.
 */
export function unconfirmedOneOff(
  c: RankedCandidate,
  target: MatchTarget,
): boolean {
  const want = target.format ? KIND_OF_FORMAT[target.format] : undefined;
  if (
    !want ||
    !(
      want === "movie" ||
      want === "ova" ||
      want === "special" ||
      want === "music"
    )
  )
    return false;
  // (A near-identical title still has to carry the entry's own words: "Girls und
  // Panzer der Film" is near a synonym of "…der Film: Alice War!" but lacks "Alice".)
  // A same-week air date is proof on its own; a merely close one (siblings are often
  // released together: "Sword Art Offline II" next to "SAO II: Debriefing") needs the words too.
  if (c.exact || (c.dateFit ?? 0) >= 30) return false;
  if (
    c.hasAllDistinct &&
    ((c.dateFit ?? 0) >= 10 || (c.titleScore ?? 0) >= ONE_OFF_SURE_TITLE)
  )
    return false;
  // Same shape and a close title: the same release under another name or date.
  const kind = c.kind?.toLowerCase();
  const sameShape =
    target.episodes != null &&
    c.episodes === target.episodes &&
    kind != null &&
    compatibleKinds(want, kind);
  if (
    sameShape &&
    c.hasAllDistinct &&
    (c.titleScore ?? 0) >= ONE_OFF_SHAPE_TITLE &&
    (c.dateFit ?? 0) > -30
  )
    return false;
  return true;
}

/** A one-off's title this close needs no other evidence. */
export const ONE_OFF_SURE_TITLE = 90;
/** …or this close with the same episode count and kind. */
export const ONE_OFF_SHAPE_TITLE = 70;

export function anotherRelease(
  c: { kind?: string; episodes?: number },
  target: MatchTarget,
): boolean {
  const want = target.format ? KIND_OF_FORMAT[target.format] : undefined;
  const kind = c.kind?.toLowerCase();
  const total = target.episodes;
  if (!want || !kind || !total || c.episodes == null) return false;
  const oneOff = (k: string) => k === "movie" || EXTRA_KINDS.has(k);
  const many = c.episodes >= total * 3 && c.episodes - total >= 3;
  if (
    oneOff(want) &&
    want !== "ona" &&
    SERIES_KINDS.has(kind) &&
    kind !== "ona" &&
    many
  )
    return true;
  if (oneOff(want) && want !== "ona" && oneOff(kind) && many) return true;
  return false;
}
/** Providers and AniList file one-off extras under any of these. */
const EXTRA_KINDS = new Set(["ova", "special", "ona"]);

/**
 * What the search card says beyond the title: type, episode count and the
 * year in its Japanese name. Same-named listings (Hunter x Hunter 1999 vs
 * 2011, a TV series vs its movie) are told apart here.
 */
export function listingFit(
  l: Omit<SearchListing, "index" | "id"> & { id?: string },
  target: MatchTarget,
): number {
  let fit = 0;
  const want = target.format ? KIND_OF_FORMAT[target.format] : undefined;
  const kind = l.kind?.toLowerCase();
  if (want && kind) {
    if (want === kind) fit += 8;
    else if (
      !(SERIES_KINDS.has(want) && SERIES_KINDS.has(kind)) &&
      !(EXTRA_KINDS.has(want) && EXTRA_KINDS.has(kind))
    )
      fit -= 12;
  }
  if (l.episodes != null) {
    if (target.episodes) {
      const diff = Math.abs(l.episodes - target.episodes);
      if (diff === 0) fit += 12;
      else if (diff === 1) fit += 6;
      else if (diff > Math.max(3, target.episodes * 0.5)) fit -= 8;
    }
    // The episode badge can lag a day behind a new release — a nudge, not a veto.
    if (target.episode && l.episodes < target.episode) fit -= 25;
  }
  if (target.year) {
    // The slug counts too ("jojos-bizarre-adventure-2012-708"), minus its trailing numeric id.
    const slug = slugTitle(l.id ?? "");
    const years =
      l.year != null
        ? [l.year]
        : (`${l.title} ${l.jname ?? ""} ${slug}`
            .match(/\b(19[5-9]\d|20[0-4]\d)\b/g)
            ?.map(Number) ?? []);
    if (years.length)
      fit += years.some((y) => Math.abs(y - target.year!) <= 1) ? 5 : -25;
  }
  return fit;
}

export type RankedCandidate = {
  query: string;
  selectNth: number;
  id: string;
  title: string;
  score: number;
  /** The provider's Japanese name is exactly one of AniList's titles. */
  exact?: boolean;
  idMatch?: boolean;
  anilistId?: number;
  /** Title resemblance alone (no type/episode/date/rank bonuses). */
  titleScore?: number;
  /** The air-date check's verdict, once made. */
  dateFit?: number;
  /** Lacks every word that sets the entry apart from its franchise. */
  missesRare?: boolean;
  /** Has every one of those words (in some name), including ones no listing has. */
  hasAllDistinct?: boolean;
  kind?: string;
  episodes?: number;
};

/** One entry in a listing page's "More Seasons" strip. */
export type SeasonLink = { id: string; title: string; label: string };
export type AiredDate = { year: number; month: number; day?: number };
/** What a listing's own page adds: first air date and the season strip. */
export type ListingInfo = {
  aired?: AiredDate | null;
  seasons: SeasonLink[];
  /** Episodes the listing really has — the search card's badge counts broadcast slots. */
  episodeCount?: number | null;
  /** Each episode's number (ani-cli's `-e`) and title. */
  episodes?: { number: string; title: string }[];
};

// ─── Episode titles ─────────────────────────────────────────────────────────

const NUMBER_WORDS: Record<string, string> = {
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
  ten: "10",
};
const ROMAN_TOKENS: Record<string, string> = {
  i: "1",
  ii: "2",
  iii: "3",
  iv: "4",
  v: "5",
  vi: "6",
  vii: "7",
  viii: "8",
  ix: "9",
  x: "10",
};

/**
 * An episode title as comparable words: "Episode 1 - The Melancholy of Haruhi
 * Suzumiya I" and "The Melancholy of Haruhi Suzumiya Part One" both end in "1";
 * accents dropped ("Mystérique" = "Mysterique").
 */
export function episodeTitleTokens(title: string): string[] {
  const words = title
    .replace(/^\s*episode\s+\d+(\.\d+)?\s*[-–:]\s*/i, "")
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  return words
    .map((w, i) => {
      const last = i === words.length - 1;
      const afterPart = i > 0 && words[i - 1] === "part";
      // Only "Part One": a title's own words stay ("Endless Eight").
      if (afterPart && NUMBER_WORDS[w]) return NUMBER_WORDS[w];
      if (last && ROMAN_TOKENS[w] && words.length > 1) return ROMAN_TOKENS[w];
      return w;
    })
    .filter((w) => w !== "part");
}

/** "Episode 12" says nothing about which episode it is. */
function informativeTitle(tokens: string[]): boolean {
  return tokens.some((t) => !/^\d+$/.test(t) && t !== "episode" && t !== "ep");
}

function tokenDice(a: string[], b: string[]): number {
  const A = new Set(a);
  const B = new Set(b);
  if (!A.size || !B.size) return 0;
  let common = 0;
  for (const t of A) if (B.has(t)) common++;
  return (2 * common) / (A.size + B.size);
}

/** Same episode, judged by title; 1 = the same words. */
export function episodeTitleFit(want: string, have: string): number {
  return tokenDice(episodeTitleTokens(want), episodeTitleTokens(have));
}

/** AniList's title for episode `ep` ("Episode 3 - Remote Island Syndrome"), from its streaming listing. */
export function episodeTitleFor(
  streaming: { title: string | null }[] | null | undefined,
  ep: number,
): string | null {
  const titles = (streaming ?? []).map((e) => e.title ?? "").filter(Boolean);
  const numbered = titles.find(
    (t) => Number(t.match(/^\s*episode\s+(\d+)\b/i)?.[1]) === ep,
  );
  if (numbered) return numbered;
  // Unnumbered lists are in order only if none is numbered.
  return titles.some((t) => /^\s*episode\s+\d+/i.test(t))
    ? null
    : (titles[ep - 1] ?? null);
}

/** Titles this alike are the same episode. */
const TITLE_SAME = 0.85;

/**
 * Where AniList's episode (by its title) is on the provider. A repeated title
 * counts by occurrence: AniList's "Endless Eight IV" is the 4th "Endless Eight".
 */
export function findEpisodeByTitle(
  want: string,
  listings: { id: string; episodes: { number: string; title: string }[] }[],
): { id: string; number: string; fit: number } | null {
  const wantTokens = episodeTitleTokens(want);
  if (!informativeTitle(wantTokens)) return null;
  let best: { id: string; number: string; fit: number } | null = null;
  for (const l of listings) {
    for (const e of l.episodes) {
      const fit = tokenDice(wantTokens, episodeTitleTokens(e.title));
      if (fit >= TITLE_SAME && (!best || fit > best.fit))
        best = { id: l.id, number: e.number, fit };
    }
    // "Endless Eight IV" against eight plain "Endless Eight": take the 4th.
    const k = Number(wantTokens[wantTokens.length - 1]);
    if (!best && Number.isInteger(k) && k >= 1) {
      const base = wantTokens.slice(0, -1);
      const same = l.episodes.filter(
        (e) => tokenDice(base, episodeTitleTokens(e.title)) >= 0.99,
      );
      if (same.length >= Math.max(2, k))
        best = { id: l.id, number: same[k - 1].number, fit: TITLE_SAME };
    }
  }
  return best;
}

/** Below this, the best listing is doubtful enough to look at its season strip. */
export const DOUBTFUL_SCORE = 95;
/** Candidates this close to the best get their air date checked. */
export const DATE_CHECK_WINDOW = 50;

/** How well the provider's own label ("Season 1", "Specials") fits the entry. */
export function seasonLabelFit(label: string, target: MatchTarget): number {
  const n = label.match(/season\s*(\d+)/i)?.[1];
  const side =
    SIDE_FORMATS.has(target.format ?? "") || target.format === "MOVIE";
  if (n) return side ? -15 : Number(n) === likelySeason(target) ? 25 : -25;
  if (/special|ova|ona|movie|film/i.test(label)) return side ? 15 : -15;
  return 0;
}

const DAY_MS = 86_400_000;

function dayNumber(d: {
  year?: number | null;
  month?: number | null;
  day?: number | null;
}): number | null {
  if (!d.year) return null;
  return Date.UTC(d.year, (d.month ?? 1) - 1, d.day ?? 1) / DAY_MS;
}

/** Days from AniList's start to the listing's first air date (null = unknown). */
export function daysFromStart(
  aired: AiredDate | null | undefined,
  target: MatchTarget,
): number | null {
  const a = aired ? dayNumber(aired) : null;
  const b = target.start ? dayNumber(target.start) : null;
  return a == null || b == null ? null : a - b;
}

/**
 * The listing's air date against AniList's start: the same week is as good as
 * proof, years apart is another show (a remake, a movie, a later season).
 * Premiere vs broadcast vs streaming dates drift by days or weeks — that's neutral.
 */
export function dateFit(
  aired: AiredDate | null | undefined,
  target: MatchTarget,
): number {
  const d = daysFromStart(aired, target);
  if (d == null) return 0;
  const off = Math.abs(d);
  if (off <= 7) return 30;
  if (off <= 60) return 10;
  if (off >= 400) return -30;
  return 0;
}

const rawName = (s: string) =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, " ")
    .trim();

/** Provider's Japanese name (or title) is exactly AniList's romaji/English — symbols and all ("Gintama°"). */
function exactName(l: SearchListing, target: MatchTarget): boolean {
  const mains = [target.romaji, target.english, target.userPreferred].filter(
    (n): n is string => Boolean(n?.trim()),
  );
  const names = [l.jname, l.title].filter((n): n is string => Boolean(n));
  return names.some((n) => mains.some((m) => rawName(m) === rawName(n)));
}

/** The slug as words ("bakuman-season-2-977" → "bakuman season 2"). */
function slugTitle(id: string): string {
  return /^[a-z0-9-]+-\d+$/.test(id)
    ? id.replace(/-\d+$/, "").replace(/-/g, " ")
    : "";
}

/**
 * The provider's own relevance order counts a little: a near-tie goes to the
 * listing it ranked higher ("Seven Deadly Sins: Judgement of Fury" at #1 over
 * the bare "Seven Deadly Sins" at #4).
 */
const RANK_BONUS = [0, 6, 3, 1];
/** Missing a word that sets this entry apart from its franchise ("Origin"). */
const RARE_WORD_PENALTY = 30;

const squashed = (s: string) =>
  s
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");

/**
 * Words of AniList's main title that only a few of the found listings carry set
 * the entry apart from its franchise siblings: among thirty "Mobile Suit Gundam"
 * listings, "Origin" is the word that matters. A listing lacking every such word
 * (in any of its names, squashed, so "Interstella5555" still has "interstella")
 * is a sibling.
 */
function rareWordCheck(
  listings: SearchListing[],
  target: MatchTarget,
): (l: SearchListing) => boolean {
  const names = (l: SearchListing) =>
    squashed(`${l.title} ${l.jname ?? ""} ${slugTitle(l.id)}`);
  const unique = [...new Map(listings.map((l) => [l.id, l])).values()];
  if (unique.length < 5) return () => false;
  const all = unique.map(names);
  const words = new Set(
    [target.english, target.romaji]
      .flatMap((t) => (t ? tokens(t) : []))
      .filter(
        (w) =>
          w.length >= 4 &&
          !LIGHT_WORDS.has(w) &&
          !SIDE_WORDS.has(w) &&
          !/^\d+$/.test(w),
      ),
  );
  // Rare: in at least one listing (so the entry is plausibly here) but at most a fifth of them.
  const rare = [...words].filter((w) => {
    const df = all.filter((n) => n.includes(w)).length;
    return df >= 1 && df <= Math.max(1, Math.floor(all.length / 5));
  });
  if (!rare.length) return () => false;
  return (l) => {
    const n = names(l);
    return !rare.some((w) => n.includes(w));
  };
}

/**
 * Every word that sets the entry apart — AniList's title words minus the ones
 * most found listings share (the franchise name) — appears in one of this
 * listing's names. "Durarara!! x2 Ketsu Episode 7.5" lacks "Onoroke Chakapoko".
 */
function distinctWordCheck(
  listings: SearchListing[],
  target: MatchTarget,
): (l: SearchListing) => boolean {
  const names = (l: SearchListing) =>
    squashed(`${l.title} ${l.jname ?? ""} ${slugTitle(l.id)}`);
  const unique = [...new Map(listings.map((l) => [l.id, l])).values()];
  const all = unique.map(names);
  const fromTitle = (t: string | null | undefined) =>
    t
      ? tokens(t).filter(
          (w) =>
            w.length >= 5 &&
            !LIGHT_WORDS.has(w) &&
            !SIDE_WORDS.has(w) &&
            !/^\d+$/.test(w),
        )
      : [];
  // Judged per main title: the English or the romaji may be the one the provider uses.
  // A main title made only of franchise words ("Mobile Suit Gundam UC") has nothing
  // distinctive to miss — the check passes rather than leaning on the other title.
  const sets = [target.english, target.romaji]
    .filter((t): t is string => Boolean(t?.trim()))
    .map((t) =>
      fromTitle(t).filter(
        (w) => all.filter((n) => n.includes(w)).length <= all.length / 2,
      ),
    );
  if (!sets.length || sets.some((ws) => !ws.length)) return () => true;
  return (l) => {
    const n = names(l);
    return sets.some((ws) => ws.every((w) => n.includes(w)));
  };
}

/** An exact Japanese-name match beats any amount of English-title similarity. */
const EXACT_BONUS = 40;
const ID_MATCH_BONUS = 1000;

/**
 * Every listing any query found, best fit first (ties: higher in its results,
 * then earlier query), each listing once. Sure wrong-season listings are left
 * out — unless the provider's Japanese name is exactly AniList's, which beats
 * any season number in its English title ("Gintama°" is its "Season 4").
 * A pinned (query, -S) — a saved non-default match — leads.
 */
export function rankListings(
  results: { query: string; listings: SearchListing[] }[],
  target: MatchTarget,
  pinned?: { query: string; selectNth: number },
): RankedCandidate[] {
  const all = results.flatMap((r) => r.listings);
  const missesRare = rareWordCheck(all, target);
  const hasAllDistinct = distinctWordCheck(all, target);
  const seen = new Set<string>();
  const out: (RankedCandidate & { order: number })[] = [];
  for (const { query, listings } of results) {
    for (const l of listings) {
      if (seen.has(l.id)) continue;
      seen.add(l.id);
      // Score it as ani-cli reports it ("<title> Episode N"), so a listing whose own
      // name ends in "Episode 5.5" isn't stripped to the bare season title.
      const asPlayed = `${l.title} Episode 1`;
      const exact = exactName(l, target);
      // Wrong season only if every name it goes by says so: hianime titles all three
      // Bakuman seasons "Bakuman.", but the Japanese name says "Bakuman. 2nd Season".
      const idMatch =
        target.anilistId != null && l.anilistId === target.anilistId;
      const names = [asPlayed, l.jname, slugTitle(l.id)].filter(
        (n): n is string => Boolean(n),
      );
      if (!exact && !idMatch && names.every((n) => isWrongSeason(n, target)))
        continue;
      const isPinned =
        pinned != null &&
        pinned.query === query &&
        pinned.selectNth === l.index;
      const misses = !exact && !idMatch && missesRare(l);
      out.push({
        query,
        selectNth: l.index,
        id: l.id,
        title: l.title,
        exact: exact || idMatch,
        idMatch,
        anilistId: l.anilistId,
        missesRare: misses,
        hasAllDistinct: exact || idMatch || hasAllDistinct(l),
        kind: l.kind,
        episodes: l.episodes,
        titleScore: Math.max(
          matchScore(asPlayed, target),
          l.jname ? matchScore(l.jname, target) : 0,
        ),
        score: isPinned
          ? Infinity
          : (idMatch ? ID_MATCH_BONUS : 0) +
            Math.max(
              matchScore(asPlayed, target),
              l.jname ? matchScore(l.jname, target) : 0,
            ) +
            listingFit(l, target) +
            (exact ? EXACT_BONUS : 0) -
            (misses ? RARE_WORD_PENALTY : 0) +
            (RANK_BONUS[l.index] ?? 0),
        order: out.length,
      });
    }
  }
  out.sort(
    (a, b) =>
      b.score - a.score || a.selectNth - b.selectNth || a.order - b.order,
  );
  return out.map(({ order: _, ...c }) => c);
}

/**
 * Below this a listing shares too little with the entry to be it: better to
 * say "not found" (and let the user set Match) than play another show.
 * From the batch run: every correct pick scored ≥ 55, the worst wrong ones < 50.
 */
export const MIN_PLAY_SCORE = 50;

/** "Merged parts" mapping needs the listing to be clearly this entry's. */
export const TAIL_MIN_TITLE = 60;

/** Fallback runs stay within this many points of the best listing. */
export const FALLBACK_WINDOW = 40;
/** …and must resemble the title on their own ("Mobile Suit Gundam 00" isn't "The Origin"). */
export const FALLBACK_MIN_TITLE = 50;
/** A one-word search's results count only if they resemble the title this much. */
export const KEYWORD_MIN_TITLE = 60;

/** ani-cli runs started together; a second wave only if none of the first plays. */
export const RANKED_WAVE = 3;
export const RANKED_MAX_RUNS = 9;

export type RankedOutcome<H> =
  | {
      kind: "hit";
      hit: H;
      query: string;
      selectNth: number;
      score: number;
      /** Title resemblance of the listing played (no bonuses). */
      titleScore?: number;
      /** Its air-date verdict, if checked. */
      dateFit?: number;
      /** The provider episode played, when AniList's numbering maps elsewhere. */
      episode?: number;
      /** How AniList's episode was mapped onto the provider's listings. */
      mapping?: "ep0" | "continuation" | "tail" | "title" | "absolute";
      /** The listing AniList's entry starts on, when the episode played is on a later one. */
      anchorId?: string;
      idMatch?: boolean;
    }
  /** Searched fine, nothing played; `wrongSeason` = a listing that was only ruled out by season. */
  | { kind: "miss"; wrongSeason: string | null; numbering?: string }
  /** Search failed or found nothing — fall back to blind `-S` runs. */
  | { kind: "unsearchable"; error?: unknown };

type Results = { query: string; listings: SearchListing[] }[];

/**
 * The provider groups seasons on each listing's page, under its own labels —
 * the only way to reach a season whose name shares nothing with AniList's
 * ("[Oshi no Ko]" season 1 is "My Star"). Reads the strip of the best two
 * listings, searches any season that fits better than what we have (ani-cli
 * needs a query and `-S` for it), and re-ranks with the labels counted.
 */
async function withSeasonStrip(
  ranked: RankedCandidate[],
  results: Results,
  target: MatchTarget,
  info: (id: string) => Promise<ListingInfo>,
  search: (query: string) => Promise<SearchListing[]>,
  pinned?: { query: string; selectNth: number },
): Promise<{ ranked: RankedCandidate[]; results: Results }> {
  const strips = await Promise.allSettled(
    ranked.slice(0, 2).map((c) => info(c.id)),
  );
  const links = new Map<string, SeasonLink>();
  for (const s of strips)
    if (s.status === "fulfilled")
      for (const l of s.value.seasons) links.set(l.id, l);
  if (!links.size) return { ranked, results };
  const label = (id: string) =>
    links.has(id) ? seasonLabelFit(links.get(id)!.label, target) : 0;
  const best = ranked[0]?.score ?? -Infinity;
  const known = new Set(results.flatMap((r) => r.listings.map((l) => l.id)));
  const worth = [...links.values()].filter(
    (l) =>
      !known.has(l.id) &&
      matchScore(`${l.title} Episode 1`, target) +
        seasonLabelFit(l.label, target) >
        best,
  );
  const more = await Promise.allSettled(worth.map((l) => search(l.title)));
  const extra = more.flatMap((r, i) =>
    r.status === "fulfilled"
      ? [{ query: worth[i].title, listings: r.value }]
      : [],
  );
  const all = [...results, ...extra];
  // Labels only lift seasons the search couldn't reach: the provider's numbering
  // ("Durarara!! x2 Ten" = its Season 3) often isn't AniList's.
  return {
    ranked: rankListings(all, target, pinned)
      .map((c) =>
        known.has(c.id) ? c : { ...c, score: c.score + label(c.id) },
      )
      .sort((a, b) => b.score - a.score || a.selectNth - b.selectNth),
    results: all,
  };
}

/** Close calls get settled by air date (one page fetch per candidate, cached). */
async function withAirDates(
  ranked: RankedCandidate[],
  target: MatchTarget,
  info: (id: string) => Promise<ListingInfo>,
): Promise<RankedCandidate[]> {
  if (!target.start?.year || !ranked.length) return ranked;
  const top = ranked[0].score;
  const close = ranked
    .filter((c) => c.score !== Infinity && c.score >= top - DATE_CHECK_WINDOW)
    .slice(0, 4);
  // A lone candidate gets checked too: that's how "the only listing is a 2025 movie" is caught.
  const dates = await Promise.allSettled(close.map((c) => info(c.id)));
  const fit = new Map<string, number>();
  close.forEach((c, i) => {
    const d = dates[i];
    if (d.status === "fulfilled") fit.set(c.id, dateFit(d.value.aired, target));
  });
  return ranked
    .map((c) =>
      fit.has(c.id) && c.dateFit == null
        ? { ...c, score: c.score + fit.get(c.id)!, dateFit: fit.get(c.id)! }
        : c,
    )
    .sort((a, b) => b.score - a.score || a.selectNth - b.selectNth);
}

type Mapping = "ep0" | "continuation" | "tail" | "title" | "absolute";
type Plan = {
  candidate: RankedCandidate;
  episode: number;
  mapping?: Mapping;
  anchorId?: string;
};

/**
 * AniList and the provider cut a show into entries differently:
 *  - AniList counts an "episode 0" special as episode 1, the provider lists it
 *    apart ("Saekano" 13 = special + 12) → AniList ep 1 is the special, ep N is N−1.
 *  - AniList keeps a split cour together, the provider lists each part
 *    ("Tower of God Season 2" 26 = 13 + "Workshop Battle" 13) → ep 14 is part 2's ep 1.
 * Both are recognised from episode counts and air dates; anything else plays as is.
 */
async function planEpisode(
  anchor: RankedCandidate,
  ranked: RankedCandidate[],
  target: MatchTarget,
  info: (id: string) => Promise<ListingInfo>,
): Promise<Plan | null> {
  const ep = target.episode;
  const total = target.episodes;
  const page = async (c: RankedCandidate) => info(c.id).catch(() => null);
  const count = async (c: RankedCandidate) =>
    (await page(c))?.episodeCount ?? c.episodes ?? null;
  const have = await count(anchor);
  if (!ep || have == null) return null;
  const aired = async (c: RankedCandidate) => (await page(c))?.aired ?? null;
  const anchorAired = await aired(anchor);
  const anchorDays = daysFromStart(anchorAired, target);

  // Absolute numbering: the listing counts on from earlier seasons ("Adventures in
  // Unova and Beyond" is numbered 46–65), so AniList's ep N is its Nth episode.
  const list = (await page(anchor))?.episodes;
  if (
    list?.length &&
    !list.some((e) => e.number === String(ep)) &&
    ep <= list.length
  ) {
    const n = Number(list[ep - 1].number);
    if (Number.isFinite(n) && n !== ep)
      return {
        candidate: anchor,
        episode: n,
        mapping: "absolute",
        anchorId: anchor.id,
      };
  }

  // Episode 0: a one-episode listing on (or up to ten days before) AniList's start
  // date, the series on or after it — AniList's count only adds up with it in.
  // Only for a series: two one-off listings on one day (a movie and its "Manner Movie"
  // short) are a split, not an episode 0.
  if (
    total != null &&
    total === have + 1 &&
    have >= 2 &&
    anchorDays != null &&
    anchorDays >= 0
  ) {
    const specials = ranked
      .filter((c) => c.id !== anchor.id && (c.episodes ?? 1) <= 1)
      .slice(0, 6);
    const days = await Promise.all(
      specials.map(async (c) => daysFromStart(await aired(c), target)),
    );
    const zero = specials.find(
      (_, i) => days[i] != null && days[i]! >= -10 && days[i]! <= 3,
    );
    if (zero)
      return ep === 1
        ? { candidate: zero, episode: 1, mapping: "ep0" }
        : {
            candidate: anchor,
            episode: ep - 1,
            mapping: "ep0",
            anchorId: anchor.id,
          };
  }

  // Merged parts: the provider files AniList's later part inside the listing of its
  // prequel ("Attack on Titan: The Final Season Part 3" holds both Final Chapters
  // specials, "Haikyuu!!: To the Top (Part 1+2)" both cours). Only when the counts
  // prove it — prequel + this entry = the listing — so a listing that merely starts
  // earlier (a TV series vs its OVA) is never read that way.
  const pre = target.prequelEpisodes;
  if (
    total != null &&
    pre != null &&
    pre > 0 &&
    pre + total === have &&
    (anchor.exact || (anchor.titleScore ?? 0) >= TAIL_MIN_TITLE) &&
    anchorDays != null &&
    anchorDays < -7 &&
    ep <= total
  ) {
    return {
      candidate: anchor,
      episode: pre + ep,
      mapping: "tail",
      anchorId: anchor.id,
    };
  }

  // Split cour: past the anchor's last episode, carry on into the next part by air date.
  if (ep > have && anchorAired && (total == null || total > have)) {
    let rest = ep - have;
    let from = dayNumber(anchorAired)!;
    let used = have;
    // Only parts the provider groups with this listing ("More Seasons"); without that
    // list, only near-identical titles. "Air Gear" is not the next part of "Air".
    const strip = new Set(
      ((await page(anchor))?.seasons ?? []).map((l) => l.id),
    );
    // Outside it (OVA collections split one listing per episode), only the same kind
    // of release and no bigger than what's left to place.
    const want = target.format ? KIND_OF_FORMAT[target.format] : undefined;
    const sameKind = (c: RankedCandidate) =>
      !want || !c.kind || compatibleKinds(want, c.kind.toLowerCase());
    const pool = ranked
      .filter((c) => c.id !== anchor.id && c.score >= MIN_PLAY_SCORE - 20)
      .filter(
        (c) => strip.has(c.id) || (sameKind(c) && (c.titleScore ?? 0) >= 40),
      )
      .slice(0, 8);
    const dated = (
      await Promise.all(
        pool.map(async (c) => ({ c, d: await aired(c), n: await count(c) })),
      )
    )
      .filter(
        (x): x is { c: RankedCandidate; d: AiredDate; n: number } =>
          x.d != null && x.n != null,
      )
      .sort(
        (a, b) => dayNumber(a.d)! - dayNumber(b.d)! || b.c.score - a.c.score,
      );
    for (const { c, d, n } of dated) {
      if (dayNumber(d)! <= from) continue;
      if (!strip.has(c.id) && total != null && n > total - used + 1) continue;
      // The part holding the episode may run past AniList's entry (AniList's
      // "Pokémon: Black & White" 84 = the provider's 48 + 36 of "Rival Destinies").
      if (rest <= n)
        return {
          candidate: c,
          episode: rest,
          mapping: "continuation",
          anchorId: anchor.id,
        };
      if (total != null && used + n > total + 1) continue;
      rest -= n;
      used += n;
      from = dayNumber(d)!;
    }
  }
  return null;
}

/**
 * Last resort when AniList's episode N can't be placed by numbers: find the
 * listing whose episode carries AniList's title for it (Haruhi 2009's "The
 * Melancholy of Haruhi Suzumiya I" is the 2006 listing's "Part One"). Never a
 * first choice — AniList's per-episode titles come from a streaming catalogue
 * and often follow another season's numbering.
 */
async function placeByTitle(
  ranked: RankedCandidate[],
  target: MatchTarget,
  info: (id: string) => Promise<ListingInfo>,
  search: (query: string) => Promise<SearchListing[]>,
): Promise<Plan | null> {
  const want = target.episodeTitle;
  if (!want || !informativeTitle(episodeTitleTokens(want))) return null;
  const pool = ranked.filter((c) => c.score >= 40).slice(0, 5);
  // The other seasons the provider groups with the best listing, reachable by their own title.
  const strip = ranked[0]
    ? ((await info(ranked[0].id).catch(() => null))?.seasons ?? [])
    : [];
  const known = new Set(ranked.map((c) => c.id));
  for (const link of strip.filter((l) => !known.has(l.id)).slice(0, 4)) {
    const hit = (
      await search(link.title).catch(() => [] as SearchListing[])
    ).find((l) => l.id === link.id);
    if (hit)
      pool.push({
        query: link.title,
        selectNth: hit.index,
        id: hit.id,
        title: hit.title,
        score: 0,
        kind: hit.kind,
        episodes: hit.episodes,
      });
  }
  const lists = await Promise.all(
    pool.map(async (c) => ({
      id: c.id,
      episodes: (await info(c.id).catch(() => null))?.episodes ?? [],
    })),
  );
  const found = findEpisodeByTitle(want, lists);
  const at = found ? pool.find((c) => c.id === found.id) : undefined;
  return found && at
    ? {
        candidate: at,
        episode: Number(found.number),
        mapping: "title",
        anchorId: ranked[0]?.id,
      }
    : null;
}

/** The longest uncommon word of the main titles ("Panzer"), unless it was already searched. */
function distinctiveWord(
  target: MatchTarget,
  searched: string[],
): string | null {
  const done = new Set(searched.map((q) => q.toLowerCase().trim()));
  const words = [target.english, target.romaji]
    .flatMap((t) => (t ? t.split(/[^\p{L}\p{N}']+/u) : []))
    .filter(
      (w) =>
        w.length >= 5 &&
        !LIGHT_WORDS.has(w.toLowerCase()) &&
        !SIDE_WORDS.has(w.toLowerCase()),
    )
    .sort((a, b) => b.length - a.length);
  const w = words[0];
  return w && !done.has(w.toLowerCase()) ? w : null;
}

async function numberingDiffers(
  c: RankedCandidate,
  ranked: RankedCandidate[],
  target: MatchTarget,
  info: (id: string) => Promise<ListingInfo>,
): Promise<boolean> {
  const total = target.episodes;
  const start = target.start ? dayNumber(target.start) : null;
  if (
    target.status !== "FINISHED" ||
    !total ||
    start == null ||
    Date.now() / DAY_MS - start <= 365
  )
    return false;
  const have = (await info(c.id).catch(() => null))?.episodeCount ?? null;
  if (have == null || have * 4 > total * 3) return false;
  // A split cour adds up: AniList's last episode lands on a later part.
  return (
    (await planEpisode(c, ranked, { ...target, episode: total }, info)) == null
  );
}

async function runWaves<H extends { matchedTitle?: string }>(
  tries: RankedCandidate[],
  target: MatchTarget,
  run: (query: string, selectNth: number) => Promise<H | null>,
  onError: (e: unknown) => void,
): Promise<RankedOutcome<H> | null> {
  for (let start = 0; start < tries.length; start += RANKED_WAVE) {
    const wave = tries.slice(start, start + RANKED_WAVE);
    const runs = wave.map((c) => run(c.query, c.selectNth));
    for (const r of runs) r.catch(() => undefined);
    for (let i = 0; i < wave.length; i++) {
      let hit: H | null;
      try {
        hit = await runs[i];
      } catch (e) {
        onError(e);
        continue;
      }
      const playedOther =
        hit?.matchedTitle != null &&
        !hit.matchedTitle.startsWith(wave[i].title);
      if (
        !hit ||
        (playedOther &&
          !wave[i].exact &&
          isWrongSeason(hit.matchedTitle, target))
      )
        continue;
      return {
        kind: "hit",
        hit,
        query: wave[i].query,
        selectNth: wave[i].selectNth,
        score: wave[i].score,
        titleScore: wave[i].titleScore,
        dateFit: wave[i].dateFit,
        idMatch: wave[i].idMatch,
      };
    }
  }
  return null;
}

async function idShortcut<H extends { matchedTitle?: string }>(
  ranked: RankedCandidate[],
  opts: {
    target: MatchTarget;
    run: (
      query: string,
      selectNth: number,
      episode?: number,
    ) => Promise<H | null>;
    onError: (e: unknown) => void;
    onRanked?: (candidates: RankedCandidate[]) => void;
  },
  info: ((id: string) => Promise<ListingInfo>) | null,
): Promise<RankedOutcome<H> | null> {
  const own = ranked.find((c) => c.idMatch);
  if (!own) return null;
  const ep = opts.target.episode;
  if (info && ep != null) {
    const list = (await info(own.id).catch(() => null))?.episodes;
    if (list?.length && !list.some((e) => Number(e.number) === ep)) return null;
  }
  const stalePin = (c: RankedCandidate) =>
    c.anilistId != null && c.anilistId !== own.anilistId;
  const tries = ranked
    .filter((c) => (c.score === Infinity && !stalePin(c)) || c.id === own.id)
    .slice(0, RANKED_WAVE);
  opts.onRanked?.(tries);
  return (
    (await runWaves(tries, opts.target, opts.run, opts.onError)) ?? {
      kind: "miss",
      wrongSeason: null,
    }
  );
}

/**
 * Search each query once, score every listing, then run ani-cli for the best
 * few (query, -S) at once; the best-ranked one that plays wins. A second wave
 * starts only if none of the first does.
 */
export async function resolveRanked<H extends { matchedTitle?: string }>(opts: {
  queries: string[];
  target: MatchTarget;
  pinned?: { query: string; selectNth: number };
  search: (query: string) => Promise<SearchListing[]>;
  /** `episode` overrides the target's when AniList's numbering maps elsewhere. */
  run: (
    query: string,
    selectNth: number,
    episode?: number,
  ) => Promise<H | null>;
  onError: (e: unknown) => void;
  onRanked?: (candidates: RankedCandidate[]) => void;
  /** A listing's page (air date, season strip): enables the doubtful-match lookups. */
  listing?: (id: string) => Promise<ListingInfo>;
}): Promise<RankedOutcome<H>> {
  const searched = await Promise.allSettled(
    opts.queries.map((q) => opts.search(q)),
  );
  let results: Results = searched.flatMap((r, i) =>
    r.status === "fulfilled"
      ? [{ query: opts.queries[i], listings: r.value }]
      : [],
  );
  if (!results.some((r) => r.listings.length)) {
    const failed = searched.find(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    return { kind: "unsearchable", error: failed?.reason };
  }
  // One fetch per listing page however many steps ask for it.
  const pages = new Map<string, Promise<ListingInfo>>();
  const listing = opts.listing;
  const info = listing
    ? (id: string) => {
        let p = pages.get(id);
        if (!p) {
          p = listing(id);
          pages.set(id, p);
        }
        return p;
      }
    : null;

  let ranked = rankListings(results, opts.target, opts.pinned);
  const byId = await idShortcut(ranked, opts, info);
  if (byId) return byId;
  // Air dates first: a strong title can still be another year's show (and a weak one the right one).
  if (info) ranked = await withAirDates(ranked, opts.target, info);
  // Doubtful: the provider's search ranks by its own idea of relevance and shows a
  // page of results — the title's most distinctive word alone often surfaces it.
  if (!(ranked[0]?.score >= DOUBTFUL_SCORE)) {
    const word = distinctiveWord(opts.target, opts.queries);
    if (word) {
      // A lone word finds anything with that word ("Tales" → "Hero Tales"): keep only
      // results that resemble the title themselves.
      const more = (
        await opts.search(word).catch(() => [] as SearchListing[])
      ).filter(
        (l) =>
          Math.max(
            matchScore(`${l.title} Episode 1`, opts.target),
            l.jname ? matchScore(l.jname, opts.target) : 0,
          ) >= KEYWORD_MIN_TITLE,
      );
      if (more.length) {
        results = [...results, { query: word, listings: more }];
        ranked = rankListings(results, opts.target, opts.pinned);
        if (info) ranked = await withAirDates(ranked, opts.target, info);
      }
    }
  }
  if (info && !(ranked[0]?.score >= DOUBTFUL_SCORE)) {
    ({ ranked, results } = await withSeasonStrip(
      ranked,
      results,
      opts.target,
      info,
      opts.search,
      opts.pinned,
    ));
    ranked = await withAirDates(ranked, opts.target, info);
  }
  // The plan may need a listing that scores low on its own (an episode-0 special).
  const everything = ranked;
  // Years off AniList's start is another entry (a remake, a later OVA) however alike
  // the title — unless the Japanese name is exactly AniList's (the provider's date is wrong).
  // (An exact name overrides the date only with a matching episode count: "Kyousougiga"
  // the 2013 TV series is not "Kyousougiga" the 2011 ONA.)
  ranked = ranked.filter(
    (c) =>
      c.score >= MIN_PLAY_SCORE &&
      ((c.dateFit ?? 0) > -30 ||
        (c.exact &&
          (c.episodes == null ||
            opts.target.episodes == null ||
            c.episodes === opts.target.episodes))),
  );
  opts.onRanked?.(ranked);

  // AniList's episode N may live on another provider listing (episode 0, split cour).
  const plan =
    info && ranked[0]
      ? await planEpisode(ranked[0], everything, opts.target, info)
      : null;
  if (plan) {
    try {
      const hit = await opts.run(
        plan.candidate.query,
        plan.candidate.selectNth,
        plan.episode,
      );
      if (hit) {
        return {
          kind: "hit",
          hit,
          query: plan.candidate.query,
          selectNth: plan.candidate.selectNth,
          score: plan.candidate.score,
          titleScore: plan.candidate.titleScore,
          dateFit: plan.candidate.dateFit,
          episode: plan.episode,
          mapping: plan.mapping,
          anchorId: plan.anchorId,
        };
      }
    } catch (e) {
      opts.onError(e);
    }
  }

  // A long-finished show whose best listing holds far fewer episodes than AniList,
  // with no later part to make up the rest: the provider numbers it another way
  // (Haruhi 2009 is AniList's 28-episode rebroadcast; hianime's listing of that
  // name holds just the 14 new episodes). Playing "episode N" there plays something else.
  const best = ranked[0];
  let fallback: Plan | null = null;
  // Numbering looks different (Haruhi 2009: 28 episodes on AniList, 14 on the
  // listing of that name): move only if AniList's episode title is found elsewhere.
  // Without that evidence the listing's own episode N plays — long series and
  // shorts compilations differ in count all the time and are still numbered alike.
  if (
    !plan &&
    best &&
    info &&
    (await numberingDiffers(best, everything, opts.target, info))
  ) {
    fallback = await placeByTitle(everything, opts.target, info, opts.search);
  } else if (!plan && best && info && opts.target.episode) {
    // Past the end of every listing the numbers point at: titles are all that's left.
    const count =
      (await info(best.id).catch(() => null))?.episodeCount ?? best.episodes;
    if (count != null && opts.target.episode > count) {
      fallback = await placeByTitle(everything, opts.target, info, opts.search);
    }
  }
  if (fallback) {
    try {
      const hit = await opts.run(
        fallback.candidate.query,
        fallback.candidate.selectNth,
        fallback.episode,
      );
      if (hit) {
        return {
          kind: "hit",
          hit,
          query: fallback.candidate.query,
          selectNth: fallback.candidate.selectNth,
          score: fallback.candidate.score,
          titleScore: fallback.candidate.titleScore,
          dateFit: fallback.candidate.dateFit,
          episode: fallback.episode,
          mapping: "title",
          anchorId: fallback.anchorId,
        };
      }
    } catch (e) {
      opts.onError(e);
    }
  }

  // Only listings close to the best: if the best lacks the episode, a much weaker one
  // is another show ("Air" ep 13 must not become "Air Gear").
  const top = ranked[0]?.score ?? 0;
  const tries = ranked
    .filter(
      (c, i) =>
        c.score === Infinity ||
        // Same name or same week beats the shape ("Dorohedoro: Ma no Omake" is 6 shorts
        // on the provider, 1 OVA on AniList).
        ((c.exact ||
          (c.dateFit ?? 0) >= 30 ||
          !anotherRelease(c, opts.target)) &&
          !unconfirmedOneOff(c, opts.target) &&
          // Any entry: a listing missing the words that set it apart from its franchise
          // ("Ura☆Higu" vs "Higurashi Kai", "…Haruka no Heya" vs the series) is a sibling,
          // unless the name is exact or it aired the same week.
          (c.exact || (c.dateFit ?? 0) >= 30 || c.hasAllDistinct !== false) &&
          (i === 0 ||
            (c.score >= top - FALLBACK_WINDOW &&
              (c.exact || (c.titleScore ?? 0) >= FALLBACK_MIN_TITLE)))),
    )
    .slice(0, RANKED_MAX_RUNS);
  const played = await runWaves(tries, opts.target, opts.run, opts.onError);
  if (played) return played;
  const all = results.flatMap((r) =>
    r.listings.map((l) => `${l.title} Episode 1`),
  );
  return {
    kind: "miss",
    wrongSeason: ranked.length ? null : onlyWrongSeason(all, opts.target),
  };
}
