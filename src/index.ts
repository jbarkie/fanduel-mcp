import { DataCache, type KVLike } from "./cache";
import { handleMcp, type ToolDef } from "./mcp";
import * as nba from "./nba-tools";
import * as tools from "./tools";

export interface Env {
  CACHE: KVLike;
  // Secret path segment; the server only answers at /mcp/<MCP_PATH_TOKEN>.
  MCP_PATH_TOKEN: string;
}

const TEAM = { type: "string", description: 'Team abbreviation or name, e.g. "CHI" or "Bears"' };
const POSITION = { type: "string", enum: ["QB", "RB", "WR", "TE", "DEF"] };
const ro = { readOnlyHint: true, openWorldHint: true };
const NBA_TEAM = { type: "string", description: 'NBA team abbreviation or name, e.g. "BOS" or "Celtics"' };
const NBA_DATE = { type: "string", maxLength: 10, description: "Game date in US Eastern time, YYYY-MM-DD" };

export function buildTools(deps: tools.Deps): ToolDef[] {
  return [
    {
      name: "get_games",
      description: "FanDuel NFL game lines for this week (or a given week): spread, total, moneyline, implied team points, win probability with the sportsbook margin removed, line movement since first seen, and how many players have props. Good for a quick look at the slate or one team's game.",
      inputSchema: {
        type: "object",
        properties: { team: TEAM, week: { type: "integer", minimum: 1, maximum: 18 } },
        additionalProperties: false,
      },
      annotations: ro,
      handler: (a) => tools.getGames(deps, a.team, a.week),
    },
    {
      name: "get_player_props",
      description: "FanDuel player props for named players this week: over/under lines with odds, the no-vig over probability and line movement, anytime and 2+ TD odds, and QB interception odds. Ambiguous names return candidates; players without props say so.",
      inputSchema: {
        type: "object",
        properties: {
          players: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 20, description: 'Player names; add a team to break ties, e.g. "Mike Williams NYJ"' },
        },
        required: ["players"], additionalProperties: false,
      },
      annotations: ro,
      handler: (a) => tools.getPlayerProps(deps, a.players),
    },
    {
      name: "get_game_props",
      description: "Everything FanDuel prices for one game this week: game lines plus every player's props, listed by anytime TD probability.",
      inputSchema: {
        type: "object",
        properties: { game: { type: "string", description: 'One or both teams, e.g. "CHI" or "Patriots @ Bears", or a FanDuel game id' } },
        required: ["game"], additionalProperties: false,
      },
      annotations: ro,
      handler: (a) => tools.getGameProps(deps, a.game),
    },
    {
      name: "rank_players",
      description: "Rank this week's players across all games by anytime TD probability or by a prop line (yards, receptions, passing TDs). Filter by position or team. Good for browsing the market, e.g. the highest receiving-yard lines or the most likely touchdown scorers.",
      inputSchema: {
        type: "object",
        properties: {
          stat: { type: "string", enum: [...tools.RANK_STATS] },
          position: POSITION,
          team: TEAM,
          limit: { type: "integer", minimum: 1, maximum: 50 },
          include_started: { type: "boolean", description: "Keep games that already kicked off (default false)" },
        },
        required: ["stat"], additionalProperties: false,
      },
      annotations: ro,
      handler: (a) => tools.rankPlayers(deps, a.stat, { position: a.position, team: a.team, limit: a.limit ?? 20, include_started: a.include_started }),
    },
    {
      name: "get_nba_games",
      description: "FanDuel NBA game lines for upcoming games (FanDuel lists about the next two days): spread, total, moneyline, implied team points, win probability with the sportsbook margin removed, line movement since first seen, and how many players have props. Filter by team or Eastern-time date.",
      inputSchema: {
        type: "object",
        properties: { team: NBA_TEAM, date: NBA_DATE },
        additionalProperties: false,
      },
      annotations: ro,
      handler: (a) => nba.getNbaGames(deps, a.team, a.date),
    },
    {
      name: "get_nba_player_props",
      description: "FanDuel NBA player props for named players in upcoming games: over/under lines for points, rebounds, assists, made threes and combos (pra, pts_reb, pts_ast, reb_ast) with odds, no-vig over probability and line movement, plus double-double and triple-double odds. Ambiguous names return candidates; players without props say so.",
      inputSchema: {
        type: "object",
        properties: {
          players: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 20, description: 'Player names; add a team to break ties, e.g. "Jalen Williams OKC"' },
        },
        required: ["players"], additionalProperties: false,
      },
      annotations: ro,
      handler: (a) => nba.getNbaPlayerProps(deps, a.players),
    },
    {
      name: "get_nba_game_props",
      description: "Everything FanDuel prices for one upcoming NBA game: game lines plus every player's props, listed by points line.",
      inputSchema: {
        type: "object",
        properties: { game: { type: "string", description: 'One or both teams, e.g. "BOS" or "Knicks @ Heat", or a FanDuel game id' } },
        required: ["game"], additionalProperties: false,
      },
      annotations: ro,
      handler: (a) => nba.getNbaGameProps(deps, a.game),
    },
    {
      name: "rank_nba_players",
      description: "Rank NBA players across upcoming games by a prop line (points, rebounds, assists, threes, combos) or by double-double / triple-double probability. Filter by team or Eastern-time date.",
      inputSchema: {
        type: "object",
        properties: {
          stat: { type: "string", enum: [...nba.NBA_RANK_STATS] },
          team: NBA_TEAM,
          date: NBA_DATE,
          limit: { type: "integer", minimum: 1, maximum: 50 },
          include_started: { type: "boolean", description: "Keep games that already tipped off (default false)" },
        },
        required: ["stat"], additionalProperties: false,
      },
      annotations: ro,
      handler: (a) => nba.rankNbaPlayers(deps, a.stat, { team: a.team, date: a.date, limit: a.limit ?? 20, include_started: a.include_started }),
    },
  ];
}

// Constant-time check of the path token. Hashing both sides gives timingSafeEqual two
// equal-length buffers, so a shorter or longer path cannot skip the compare (or throw:
// timingSafeEqual rejects different lengths). A thrown compare fails closed.
async function pathTokenMatches(pathname: string, token: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [got, want] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(pathname)),
    crypto.subtle.digest("SHA-256", enc.encode(`/mcp/${token}`)),
  ]);
  try {
    return crypto.subtle.timingSafeEqual(new Uint8Array(got), new Uint8Array(want));
  } catch {
    return false;
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (!env.MCP_PATH_TOKEN || !(await pathTokenMatches(url.pathname, env.MCP_PATH_TOKEN))) return new Response("Not found", { status: 404 });
    return handleMcp(request, buildTools({ cache: new DataCache(env.CACHE), now: () => new Date() }));
  },
};
