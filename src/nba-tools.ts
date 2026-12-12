// NBA tools: game lines and player props from the cached FanDuel NBA slate.
import { resolveNbaTeam } from "./nba";
import { impliedPoints, impliedProb, noVig, round } from "./odds";
import { moved, resolvePlayer, STALE_MS, type Deps } from "./tools";
import { NBA_STATS, type Cached, type Line, type NbaGame, type NbaPlayerProps, type NbaSlate, type NbaStat } from "./types";

const SOURCES = { odds: "FanDuel Sportsbook public web API (UNOFFICIAL, undocumented), NBA pages, cached about hourly" };

const METHOD =
  "Over/under, spread and moneyline probabilities are no-vig (both sides normalized). " +
  "Double-double and triple-double odds are one-sided, so their probabilities include FanDuel's margin and run a little high. " +
  "A prop line is roughly the median outcome, not the average. pra = points + rebounds + assists; threes = made 3-pointers.";

// A game that tipped off more than this long ago is treated as over, even if FanDuel still lists it.
const GAME_MS = 3.5 * 3600 * 1000;

interface Loaded {
  slate: NbaSlate;
  cached: Cached<NbaSlate>;
  games: Map<string, NbaGame>;
  now: Date;
  gaps: string[];
}

async function load(deps: Deps): Promise<Loaded> {
  const cached = await deps.cache.nba();
  if (!cached) throw new Error("No FanDuel NBA data is cached yet. Run the \"Refresh cache\" GitHub workflow.");
  const now = deps.now();
  const gaps = cached.warnings.map((w) => `Cache warning: ${w}`);
  if (now.getTime() - Date.parse(cached.fetched_at) > STALE_MS) gaps.push(`FanDuel NBA cache is stale (fetched ${cached.fetched_at}); lines may have moved.`);
  return { slate: cached.data, cached, games: new Map(cached.data.games.map((g) => [g.id, g])), now, gaps };
}

// Calendar date in US Eastern time, which is how NBA game days are named.
const etDate = (iso: string | Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date(iso));

const label = (g: NbaGame) => `${g.away} @ ${g.home}`;
const hasStarted = (d: Loaded, g: NbaGame) => Date.parse(g.kickoff) <= d.now.getTime();

// Games not yet over, optionally on one Eastern-time date.
function liveGames(d: Loaded, date?: string): NbaGame[] {
  const cutoff = d.now.getTime() - GAME_MS;
  const games = d.slate.games.filter((g) => Date.parse(g.kickoff) > cutoff);
  return date ? games.filter((g) => etDate(g.kickoff) === date) : games;
}

function scopeGaps(d: Loaded, games: NbaGame[]) {
  const gaps: string[] = [];
  const noProps = games.filter((g) => !g.props_fetched).map(label);
  if (noProps.length) gaps.push(`No player props cached for: ${noProps.join(", ")} (FanDuel posts NBA props on game day; the job fetches them within 30 hours of tip-off).`);
  const started = games.filter((g) => hasStarted(d, g)).map(label);
  if (started.length) gaps.push(`Started games show their last pre-game lines: ${started.join(", ")}.`);
  return gaps;
}

function envelope(d: Loaded, body: Record<string, unknown>, extraGaps: string[] = [], method = false) {
  return {
    sport: "NBA",
    ...body,
    ...(method ? { method: METHOD } : {}),
    as_of: d.cached.fetched_at,
    sources: SOURCES,
    data_gaps: [...d.gaps, ...extraGaps],
  };
}

function gameView(d: Loaded, g: NbaGame, playerCount: number) {
  const out: Record<string, unknown> = { game: label(g), game_id: g.id, date: etDate(g.kickoff), tipoff: g.kickoff, started: hasStarted(d, g) };
  if (g.spread) {
    const h = g.spread[0];
    out.spread = { line: h === 0 ? "PK" : h < 0 ? `${g.home} ${h}` : `${g.away} ${-h}`, home_spread: h, ...(h !== g.spread[3] ? { home_spread_opened: g.spread[3] } : {}) };
  }
  if (g.total) out.total = { points: g.total[0], over_prob: round(noVig(g.total[1], g.total[2]), 3), ...moved(g.total) };
  if (g.total && g.spread) {
    const p = impliedPoints(g.total[0], g.spread[0]);
    out.implied_points = { [g.away]: round(p.away), [g.home]: round(p.home) };
  }
  if (g.moneyline) {
    const home = noVig(g.moneyline[0], g.moneyline[1]);
    out.win_prob = { [g.away]: round(1 - home, 3), [g.home]: round(home, 3) };
    out.moneyline = { [g.away]: g.moneyline[1], [g.home]: g.moneyline[0] };
  }
  out.players_with_props = playerCount;
  return out;
}

const oneSided = (o: number | null) => (o === null ? null : { odds: o, implied_prob: round(impliedProb(o), 3) });

function playerView(d: Loaded, p: NbaPlayerProps) {
  const g = d.games.get(p.game);
  const props = Object.fromEntries(
    (Object.entries(p.lines) as Array<[NbaStat, Line]>).map(([stat, l]) => [stat, { line: l[0], over: l[1], under: l[2], over_prob: round(noVig(l[1], l[2]), 3), ...moved(l) }]),
  );
  const opp = g && p.team ? (p.team === g.home ? g.away : p.team === g.away ? g.home : null) : null;
  return {
    name: p.name,
    team: p.team,
    opponent: opp,
    game: g ? label(g) : p.game,
    tipoff: g?.kickoff ?? null,
    started: g ? hasStarted(d, g) : false,
    props,
    double_double: oneSided(p.double_double),
    triple_double: oneSided(p.triple_double),
  };
}

function findGame(query: string, games: NbaGame[]): NbaGame {
  const id = games.find((g) => g.id === query.trim());
  if (id) return id;
  const parts = query.split(/\s*@\s*|\s+(?:vs\.?|v\.?|at)\s+/i).map((s) => s.trim()).filter(Boolean);
  const teams = parts.map(resolveNbaTeam);
  if (!teams.length || teams.some((t) => t === null)) throw new Error(`Unknown NBA team in "${query}". Use a team name or abbreviation, e.g. "BOS" or "Knicks @ Heat".`);
  const hits = games.filter((g) => teams.every((t) => g.home === t || g.away === t));
  if (hits.length === 0) throw new Error(`No upcoming NBA game for ${teams.join(" and ")}. Listed: ${games.map(label).join(", ") || "none"}`);
  return hits[0]; // soonest first
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export async function getNbaGames(deps: Deps, team?: string, date?: string) {
  const d = await load(deps);
  if (date && !DATE_RE.test(date)) throw new Error(`date must be YYYY-MM-DD (US Eastern), got "${date}".`);
  let games = liveGames(d, date);
  if (date && games.length === 0) {
    const listed = [...new Set(liveGames(d).map((g) => etDate(g.kickoff)))];
    throw new Error(`FanDuel lists no NBA games on ${date}. Dates listed: ${listed.join(", ") || "none"}.`);
  }
  if (team) {
    const t = resolveNbaTeam(team);
    if (!t) throw new Error(`Unknown NBA team "${team}".`);
    games = games.filter((g) => g.home === t || g.away === t);
  }
  const counts = new Map<string, number>();
  for (const p of d.slate.players) counts.set(p.game, (counts.get(p.game) ?? 0) + 1);
  return envelope(d, { today: etDate(d.now), games: games.map((g) => gameView(d, g, counts.get(g.id) ?? 0)) }, scopeGaps(d, games));
}

export async function getNbaPlayerProps(deps: Deps, names: string[]) {
  const d = await load(deps);
  const ids = new Set(liveGames(d).map((g) => g.id));
  const pool = d.slate.players.filter((p) => ids.has(p.game)).sort((a, b) => d.games.get(a.game)!.kickoff.localeCompare(d.games.get(b.game)!.kickoff));
  const players = names.map((name) => {
    const r = resolvePlayer(pool, name, resolveNbaTeam);
    if (r.hit) return { query: name, ...playerView(d, r.hit) };
    // A player in two listed games (tonight and tomorrow) is one person: take the sooner game.
    const people = new Set(r.candidates?.map((p) => `${p.norm}|${p.team}`));
    if (r.candidates?.length && people.size === 1) return { query: name, ...playerView(d, r.candidates[0]) };
    if (r.candidates?.length) {
      return { query: name, status: "ambiguous", candidates: r.candidates.slice(0, 8).map((p) => ({ name: p.name, team: p.team, game: d.games.get(p.game) ? label(d.games.get(p.game)!) : p.game })) };
    }
    return {
      query: name,
      status: "no_props",
      reason: "FanDuel has no props for this name in the listed NBA games. It skips players who are out or questionable, and posts props on game day.",
    };
  });
  return envelope(d, { players }, scopeGaps(d, liveGames(d)), true);
}

export async function getNbaGameProps(deps: Deps, game: string) {
  const d = await load(deps);
  const g = findGame(game, liveGames(d));
  const players = d.slate.players.filter((p) => p.game === g.id).map((p) => playerView(d, p));
  players.sort((a, b) => ((b.props as any).pts?.line ?? 0) - ((a.props as any).pts?.line ?? 0));
  return envelope(d, { ...gameView(d, g, players.length), players }, scopeGaps(d, [g]), true);
}

export const NBA_RANK_STATS = [...NBA_STATS, "double_double", "triple_double"] as const;
export type NbaRankStat = (typeof NBA_RANK_STATS)[number];

export async function rankNbaPlayers(deps: Deps, stat: NbaRankStat, opts: { team?: string; date?: string; limit: number; include_started?: boolean }) {
  const d = await load(deps);
  if (opts.date && !DATE_RE.test(opts.date)) throw new Error(`date must be YYYY-MM-DD (US Eastern), got "${opts.date}".`);
  const all = liveGames(d, opts.date);
  const games = all.filter((g) => opts.include_started || !hasStarted(d, g));
  const ids = new Set(games.map((g) => g.id));
  const team = opts.team ? resolveNbaTeam(opts.team) : null;
  if (opts.team && !team) throw new Error(`Unknown NBA team "${opts.team}".`);
  const pool = d.slate.players.filter((p) => ids.has(p.game) && (!team || p.team === team));
  const value = (p: NbaPlayerProps) =>
    stat === "double_double" || stat === "triple_double" ? (p[stat] === null ? null : round(impliedProb(p[stat]!), 3)) : p.lines[stat]?.[0] ?? null;
  const ranked = pool
    .map((p) => ({ p, value: value(p) }))
    .filter((x) => x.value !== null)
    .sort((a, b) => b.value! - a.value!)
    .slice(0, opts.limit)
    .map(({ p, value }, i) => ({ rank: i + 1, value, ...playerView(d, p) }));
  const gaps = scopeGaps(d, games);
  if (!opts.include_started && games.length < all.length) gaps.push("Games that already started are left out (pass include_started to keep them).");
  return envelope(d, { stat, ...(team ? { team } : {}), ...(opts.date ? { date: opts.date } : {}), players: ranked }, gaps, true);
}
