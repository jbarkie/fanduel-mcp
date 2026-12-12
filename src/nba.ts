// FanDuel's NBA pages: game lines from the NBA content page and player props from the
// event page's player tabs. Same unofficial API and page shapes as the NFL (src/fanduel.ts).
import { FD_API, FD_KEY, odds, openMarkets, parseGames } from "./fanduel";
import { normalizeName } from "./names";
import type { NbaGame, NbaPlayerProps, NbaStat } from "./types";

export const NBA_PROP_TABS = ["player-points", "player-rebounds", "player-assists", "player-threes", "player-combos"];
export const nbaPageUrl = () => `${FD_API}/content-managed-page?page=CUSTOM&customPageId=nba&_ak=${FD_KEY}&timezone=America%2FNew_York`;

// FanDuel full team names -> standard NBA abbreviations.
export const NBA_TEAMS: Record<string, string> = {
  "Atlanta Hawks": "ATL", "Boston Celtics": "BOS", "Brooklyn Nets": "BKN", "Charlotte Hornets": "CHA",
  "Chicago Bulls": "CHI", "Cleveland Cavaliers": "CLE", "Dallas Mavericks": "DAL", "Denver Nuggets": "DEN",
  "Detroit Pistons": "DET", "Golden State Warriors": "GSW", "Houston Rockets": "HOU", "Indiana Pacers": "IND",
  "Los Angeles Clippers": "LAC", "Los Angeles Lakers": "LAL", "Memphis Grizzlies": "MEM", "Miami Heat": "MIA",
  "Milwaukee Bucks": "MIL", "Minnesota Timberwolves": "MIN", "New Orleans Pelicans": "NOP", "New York Knicks": "NYK",
  "Oklahoma City Thunder": "OKC", "Orlando Magic": "ORL", "Philadelphia 76ers": "PHI", "Phoenix Suns": "PHX",
  "Portland Trail Blazers": "POR", "Sacramento Kings": "SAC", "San Antonio Spurs": "SAS", "Toronto Raptors": "TOR",
  "Utah Jazz": "UTA", "Washington Wizards": "WAS",
};

// Common alternate abbreviations people type.
const ALIASES: Record<string, string> = { gs: "GSW", ny: "NYK", no: "NOP", nop: "NOP", sa: "SAS", phx: "PHX", pho: "PHX", bkn: "BKN", brk: "BKN", uta: "UTA", utah: "UTA", wsh: "WAS", sixers: "PHI", blazers: "POR", wolves: "MIN", cavs: "CLE", mavs: "DAL" };

export function resolveNbaTeam(query: string): string | null {
  const q = query.trim().toLowerCase();
  const exact = Object.values(NBA_TEAMS).find((a) => a.toLowerCase() === q) ?? ALIASES[q];
  if (exact) return exact;
  const hits = Object.entries(NBA_TEAMS).filter(([full]) => {
    const f = full.toLowerCase();
    return f === q || f.endsWith(" " + q) || f.startsWith(q + " ");
  });
  return hits.length === 1 ? hits[0][1] : null;
}

// Player runners carry a headshot as `logo` and the team as `secondaryLogo`: .../team/nba/cleveland_cavaliers.png
const BY_SLUG = Object.fromEntries(Object.entries(NBA_TEAMS).map(([name, abbr]) => [name.toLowerCase().replace(/ /g, "_"), abbr]));
export function nbaTeamFromLogo(url: string | undefined): string | null {
  const slug = url?.match(/\/team\/nba\/([a-z0-9_]+?)(?:_jersey)?\.png/)?.[1];
  return slug ? BY_SLUG[slug] ?? null : null;
}

// The NBA page also lists futures, awards and virtual-sports games; only real games map to two teams.
export const parseNbaGames = (page: any): Omit<NbaGame, "week" | "props_fetched">[] => parseGames(page, NBA_TEAMS);

// marketName suffix ("Jarrett Allen - Pts + Reb + Ast") -> stat key.
const STAT_NAMES: Record<string, NbaStat> = {
  Points: "pts",
  Rebounds: "reb",
  Assists: "ast",
  "Made Threes": "threes",
  "Pts + Reb + Ast": "pra",
  "Pts + Reb": "pts_reb",
  "Pts + Ast": "pts_ast",
  "Reb + Ast": "reb_ast",
};

// Player props for one game, merged across the player tabs (markets repeat between tabs).
// Main lines only: alternate lines ("To Score 25+ Points") and quarter props are skipped.
export function parseNbaProps(eventId: string, tabs: any[]): NbaPlayerProps[] {
  const seen = new Set<string>();
  const markets = tabs.flatMap(openMarkets).filter((m) => String(m.eventId) === eventId && !seen.has(m.marketId) && seen.add(m.marketId));
  const players = new Map<string, NbaPlayerProps>();
  const get = (name: string, team: string | null) => {
    const norm = normalizeName(name);
    let p = players.get(norm);
    if (!p) {
      p = { name, norm, team, game: eventId, lines: {}, double_double: null, triple_double: null };
      players.set(norm, p);
    }
    p.team ??= team;
    return p;
  };
  // Some runners carry a sponsor image instead of a team logo; teamAbbr covers those.
  const teamOf = (r: any) => nbaTeamFromLogo(r.secondaryLogo) ?? nbaTeamFromLogo(r.logo) ?? (r.teamAbbr ? resolveNbaTeam(String(r.teamAbbr)) : null);

  for (const m of markets) {
    const type: string = m.marketType;
    if (/^PLAYER_[A-Z]_TOTAL_/.test(type)) {
      const [name, statName] = String(m.marketName).split(" - ");
      const stat = STAT_NAMES[statName];
      const over = m.runners.find((r: any) => r.runnerName === `${name} Over`);
      const under = m.runners.find((r: any) => r.runnerName === `${name} Under`);
      if (!stat || !over || !under || odds(over) === null || odds(under) === null) continue;
      get(name, teamOf(over)).lines[stat] = [over.handicap, odds(over)!, odds(under)!, over.handicap];
    } else if (type === "TO_RECORD_A_DOUBLE_DOUBLE" || type === "TO_RECORD_A_TRIPLE_DOUBLE") {
      for (const r of m.runners) {
        const o = odds(r);
        if (o === null) continue;
        const p = get(r.runnerName, teamOf(r));
        if (type === "TO_RECORD_A_DOUBLE_DOUBLE") p.double_double = o;
        else p.triple_double = o;
      }
    }
  }
  return [...players.values()];
}
