// Fetches FanDuel's NFL and NBA lines and player props and writes one compact slate per sport
// as a wrangler `kv bulk put` file. FanDuel's pages run to ~1 MB per game, far too much for a
// Workers Free request, so the Worker only ever reads these prebuilt slates.
//   npx tsx scripts/build-cache.ts --out .cache/bulk.json [--prev prev.json] [--prev-nba prev-nba.json] [--save-raw dir]
// --prev and --prev-nba are the slates currently in KV (`wrangler kv key get slate` / `nba_slate`);
// they carry opening lines and keep pre-game lines for games in progress.
// A sport that fails is left out of the file, so KV keeps its last slate; the run fails only
// when both sports fail.
// --save-raw keeps every fetched page, for refreshing test fixtures (scripts/make-fixtures.ts).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { KEYS } from "../src/cache";
import { eventTabUrl, nflPageUrl, PROP_TABS } from "../src/fanduel";
import { NBA_PROP_TABS, nbaPageUrl } from "../src/nba";
import { buildNbaSlate, buildSlate, gamesFromPages, nbaGamesFromPage, wantsNbaProps, wantsProps } from "../src/slate";
import type { Cached, NbaSlate, Slate } from "../src/types";

const args = process.argv.slice(2);
const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const out = flag("--out") ?? ".cache/bulk.json";
const prevFile = flag("--prev");
const prevNbaFile = flag("--prev-nba");
const rawDir = flag("--save-raw");
if (rawDir) mkdirSync(rawDir, { recursive: true });

async function getJson(url: string, saveAs: string, headers: Record<string, string> = {}): Promise<any> {
  const res = await fetch(url, { headers: { "user-agent": "Mozilla/5.0 (fanduel-mcp cache builder)", accept: "application/json", ...headers } });
  if (!res.ok) throw new Error(`${url.split("?")[0]} returned HTTP ${res.status}`);
  const body = await res.json();
  if (rawDir) writeFileSync(join(rawDir, saveAs), JSON.stringify(body));
  return body;
}

const entries: Array<{ key: string; value: string }> = [];
const failed: string[] = [];

// `wrangler kv key get` prints a message instead of JSON when the key is missing (first run).
function readPrev<T>(file: string | null): T | null {
  if (!file || !existsSync(file)) return null;
  try {
    return (JSON.parse(readFileSync(file, "utf8")) as Cached<T>).data ?? null;
  } catch {
    console.log(`${file} is not a cached slate; starting without opening lines.`);
    return null;
  }
}

async function fetchTabs(games: Array<{ id: string; away: string; home: string }>, tabNames: string[], warnings: string[]) {
  const tabs = new Map<string, any[]>();
  for (const g of games) {
    try {
      const pages = [];
      for (const tab of tabNames) pages.push(await getJson(eventTabUrl(g.id, tab), `event_${g.id}_${tab}.json`));
      tabs.set(g.id, pages);
    } catch (e) {
      warnings.push(`${g.away} @ ${g.home} props: ${(e as Error).message}`);
    }
  }
  return tabs;
}

async function nfl() {
  const warnings: string[] = [];
  const scoreboard = await getJson("https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard", "espn_scoreboard.json");
  const games = gamesFromPages(await getJson(nflPageUrl(), "nfl_page.json"), scoreboard);
  if (!games.length) throw new Error("FanDuel's NFL page listed no games; keeping the cached NFL slate.");
  const now = new Date();
  const tabs = await fetchTabs(games.filter((g) => wantsProps(g, now)), PROP_TABS, warnings);

  // ESPN's public player list (no login) supplies positions.
  let espnPlayers: any[] | null = null;
  try {
    espnPlayers = await getJson(
      `https://lm-api-reads.fantasy.espn.com/apis/v3/games/ffl/seasons/${scoreboard?.season?.year}/players?scoringPeriodId=0&view=players_wl`,
      "espn_players.json",
      { "x-fantasy-filter": JSON.stringify({ filterActive: { value: true } }) },
    );
  } catch (e) {
    warnings.push(`ESPN player list: ${(e as Error).message}`);
  }

  const built = buildSlate({ scoreboard, games, tabs, espnPlayers, prev: readPrev<Slate>(prevFile), now: new Date() });
  const slate: Cached<Slate> = {
    data: built.slate,
    fetched_at: new Date().toISOString(),
    source: "fanduel-sportsbook-unofficial:content-managed-page + event-page; espn-unofficial:scoreboard + players_wl",
    warnings: [...warnings, ...built.warnings],
  };
  entries.push({ key: KEYS.slate, value: JSON.stringify(slate) });
  const s = slate.data;
  console.log(`NFL season ${s.season} week ${s.week}: ${s.games.length} games (${s.games.filter((g) => g.props_fetched).length} with props), ${s.players.length} players, ${(JSON.stringify(slate).length / 1024).toFixed(0)} KB`);
  console.log(`NFL warnings: ${slate.warnings.length ? slate.warnings.join(" | ") : "none"}`);
}

async function nba() {
  const warnings: string[] = [];
  const games = nbaGamesFromPage(await getJson(nbaPageUrl(), "nba_page.json"));
  if (!games.length) throw new Error("FanDuel's NBA page listed no games; keeping the cached NBA slate.");
  const now = new Date();
  const tabs = await fetchTabs(games.filter((g) => wantsNbaProps(g, now)), NBA_PROP_TABS, warnings);
  const built = buildNbaSlate({ games, tabs, prev: readPrev<NbaSlate>(prevNbaFile), now: new Date() });
  const slate: Cached<NbaSlate> = {
    data: built.slate,
    fetched_at: new Date().toISOString(),
    source: "fanduel-sportsbook-unofficial:content-managed-page (nba) + event-page",
    warnings: [...warnings, ...built.warnings],
  };
  entries.push({ key: KEYS.nba, value: JSON.stringify(slate) });
  const s = slate.data;
  console.log(`NBA: ${s.games.length} games (${s.games.filter((g) => g.props_fetched).length} with props), ${s.players.length} players, ${(JSON.stringify(slate).length / 1024).toFixed(0)} KB`);
  console.log(`NBA warnings: ${slate.warnings.length ? slate.warnings.join(" | ") : "none"}`);
}

for (const [sport, run] of [["NFL", nfl], ["NBA", nba]] as const) {
  try {
    await run();
  } catch (e) {
    failed.push(sport);
    console.log(`::warning::${sport} not refreshed: ${(e as Error).message}`);
  }
}
if (!entries.length) throw new Error(`No sport refreshed (${failed.join(", ")} failed); refusing to write an empty cache file.`);
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(entries));
