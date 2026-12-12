import { beforeEach, describe, expect, it } from "vitest";
import { clearMemo, DataCache, KEYS, type KVLike } from "../src/cache";
import { nbaTeamFromLogo, parseNbaGames, parseNbaProps, resolveNbaTeam } from "../src/nba";
import * as nba from "../src/nba-tools";
import { buildNbaSlate, nbaGamesFromPage, wantsNbaProps } from "../src/slate";
import type { Cached, NbaSlate } from "../src/types";
import { fx, GSW_CLE, MIN_PHX, NBA_CAPTURED, nbaTabsFor } from "./helpers";

const tabs = () => new Map([[GSW_CLE, nbaTabsFor(GSW_CLE)], [MIN_PHX, nbaTabsFor(MIN_PHX)]]);

function slate(): Cached<NbaSlate> {
  const built = buildNbaSlate({ games: nbaGamesFromPage(fx("nba_page.json")), tabs: tabs(), prev: null, now: new Date(NBA_CAPTURED) });
  return { data: built.slate, fetched_at: NBA_CAPTURED, source: "test", warnings: built.warnings };
}

class MemoryKV implements KVLike {
  constructor(public store: Map<string, string>) {}
  async get(key: string) { return this.store.get(key) ?? null; }
}

function deps(now = "2026-12-12T15:00:00Z", data: Cached<NbaSlate> | null = slate()) {
  const store = new Map(data ? [[KEYS.nba, JSON.stringify(data)]] : []);
  return { cache: new DataCache(new MemoryKV(store)), now: () => new Date(now) };
}

beforeEach(() => clearMemo());

describe("NBA teams", () => {
  it("maps logos, abbreviations and nicknames", () => {
    expect(nbaTeamFromLogo("https://assets.sportsbook.fanduel.com/images/team/nba/cleveland_cavaliers.png")).toBe("CLE");
    expect(nbaTeamFromLogo("https://assets.sportsbook.fanduel.com/images/team/nba/philadelphia_76ers.png")).toBe("PHI");
    expect(nbaTeamFromLogo("https://cdn.sanity.io/images/pbwem9y5/sportsbook_prod/8e14947947c5-96x96.png")).toBeNull();
    expect(resolveNbaTeam("gsw")).toBe("GSW");
    expect(resolveNbaTeam("GS")).toBe("GSW");
    expect(resolveNbaTeam("Warriors")).toBe("GSW");
    expect(resolveNbaTeam("76ers")).toBe("PHI");
    expect(resolveNbaTeam("Trail Blazers")).toBe("POR");
    expect(resolveNbaTeam("Los Angeles")).toBeNull(); // Lakers or Clippers
  });
});

describe("FanDuel NBA parsing", () => {
  it("parses tonight's games and skips futures, awards and virtual games", () => {
    const games = parseNbaGames(fx("nba_page.json"));
    expect(games.map((g) => `${g.away}@${g.home}`)).toEqual(["MIL@MEM", "CHA@WAS", "ORL@PHI", "GSW@CLE", "NYK@MIA", "MIN@PHX", "DEN@UTA", "ATL@POR"]);
    const g = games.find((x) => x.id === GSW_CLE)!;
    expect(g).toMatchObject({ spread: [-2.5, -112, -108, -2.5], total: [232.5, -114, -106, 232.5], moneyline: [-138, 118] });
  });

  it("parses main player lines and double/triple-double odds, skipping quarter props", () => {
    const players = parseNbaProps(GSW_CLE, nbaTabsFor(GSW_CLE));
    expect(players.length).toBe(12);
    const curry = players.find((p) => p.name === "Stephen Curry")!;
    expect(curry).toMatchObject({ team: "GSW", double_double: 1000, triple_double: null });
    expect(curry.lines).toEqual({
      pts: [25.5, -125, -106, 25.5], reb: [3.5, -112, -118, 3.5], ast: [4.5, -130, -102, 4.5], threes: [4.5, 116, -154, 4.5],
      pra: [34.5, -118, -112, 34.5], reb_ast: [8.5, -104, -128, 8.5], pts_reb: [29.5, -118, -112, 29.5], pts_ast: [30.5, -125, -106, 30.5],
    });
    expect(players.find((p) => p.name === "Donovan Mitchell")!.triple_double).toBe(10000);
  });

  it("falls back to teamAbbr when the team logo is a sponsor image", () => {
    const gobert = parseNbaProps(MIN_PHX, nbaTabsFor(MIN_PHX)).find((p) => p.name === "Rudy Gobert")!;
    expect(gobert.team).toBe("MIN");
    expect(gobert.lines.reb).toEqual([10.5, -125, -106, 10.5]);
  });
});

describe("NBA slate", () => {
  it("only fetches props for games in the next 30 hours", () => {
    const now = new Date(NBA_CAPTURED);
    expect(wantsNbaProps({ kickoff: "2026-12-13T01:10:00Z" }, now)).toBe(true);
    expect(wantsNbaProps({ kickoff: "2026-12-13T21:00:00Z" }, now)).toBe(false);
    expect(wantsNbaProps({ kickoff: "2026-12-12T14:00:00Z" }, now)).toBe(false);
  });

  it.each([null, { games: [], players: [] }])("drops live NBA markets without a matching snapshot (prev: %j)", async (prev) => {
    const game = nbaGamesFromPage(fx("nba_page.json")).find((g) => g.id === GSW_CLE)!;
    const built = buildNbaSlate({ games: [game], tabs: new Map(), prev, now: new Date(game.kickoff) });
    expect(game).toMatchObject({ spread: null, total: null, moneyline: null });
    const r: any = await nba.getNbaGames(deps(game.kickoff, {
      data: built.slate, fetched_at: game.kickoff, source: "test", warnings: built.warnings,
    }));
    expect(r.games[0]).not.toHaveProperty("win_prob");
    expect(r.games[0]).not.toHaveProperty("implied_points");
    expect(r.data_gaps.join(" ")).toContain("No pre-game lines cached for: GSW @ CLE");
    expect(r.data_gaps.join(" ")).not.toContain("show their last pre-game lines");
  });

  it("ignores tabs collected across tip-off", () => {
    const game = nbaGamesFromPage(fx("nba_page.json")).find((g) => g.id === GSW_CLE)!;
    const built = buildNbaSlate({ games: [game], tabs: tabs(), prev: null, now: new Date(game.kickoff) });
    expect(built.slate.players).toEqual([]);
    expect(game.props_fetched).toBe(false);
  });

  it("keeps pre-game lines for started games and carries opening lines", () => {
    const prev = slate().data;
    const curry = prev.players.find((p) => p.name === "Stephen Curry")!;
    curry.lines.pts![3] = 24.5;
    prev.games.find((g) => g.id === GSW_CLE)!.spread![3] = -1.5;

    // An hour after GSW @ CLE tips off: only MIN @ PHX gets fresh props, and GSW @ CLE's page
    // now shows live odds, which the job ignores in favour of the previous slate.
    const games = nbaGamesFromPage(fx("nba_page.json"));
    games.find((g) => g.id === GSW_CLE)!.spread = [7.5, -110, -110, 7.5];
    const built = buildNbaSlate({ games, tabs: new Map([[MIN_PHX, nbaTabsFor(MIN_PHX)]]), prev, now: new Date("2026-12-13T02:10:00Z") });
    const g = built.slate.games.find((x) => x.id === GSW_CLE)!;
    expect(g.spread).toEqual([-2.5, -112, -108, -1.5]);
    expect(g.props_fetched).toBe(true);
    expect(built.slate.players.find((p) => p.name === "Stephen Curry")!.lines.pts).toEqual([25.5, -125, -106, 24.5]);
    expect(built.slate.players.filter((p) => p.game === MIN_PHX).length).toBe(13);
  });
});

describe("NBA tools", () => {
  it("lists games with implied points and props counts", async () => {
    const r: any = await nba.getNbaGames(deps());
    expect(r.sport).toBe("NBA");
    expect(r.today).toBe("2026-12-12");
    expect(r.games.length).toBe(8);
    const g = r.games.find((x: any) => x.game_id === GSW_CLE);
    expect(g).toMatchObject({ game: "GSW @ CLE", date: "2026-12-12", spread: { line: "CLE -2.5", home_spread: -2.5 }, total: { points: 232.5 }, implied_points: { GSW: 115, CLE: 117.5 }, players_with_props: 12, started: false });
    expect(g.win_prob.CLE).toBeCloseTo(0.558, 3);
    expect(r.data_gaps.join(" ")).toMatch(/No player props cached for: MIL @ MEM/);
  });

  it("filters games by team and date", async () => {
    const r: any = await nba.getNbaGames(deps(), "Suns");
    expect(r.games.map((g: any) => g.game)).toEqual(["MIN @ PHX"]);
    await expect(nba.getNbaGames(deps(), undefined, "2026-12-20")).rejects.toThrow(/no NBA games on 2026-12-20.*Dates listed: 2026-12-12/);
    await expect(nba.getNbaGames(deps(), undefined, "Dec 12")).rejects.toThrow(/YYYY-MM-DD/);
    await expect(nba.getNbaGames(deps(), "Nowhere")).rejects.toThrow(/Unknown NBA team/);
  });

  it("drops games that finished and flags a stale or missing cache", async () => {
    const late: any = await nba.getNbaGames(deps("2026-12-13T02:30:00Z"));
    expect(late.games.map((g: any) => g.game)).not.toContain("MIL @ MEM");
    expect(late.data_gaps.join(" ")).toMatch(/stale/);
    expect(late.data_gaps.join(" ")).toMatch(/Started games show their last pre-game lines: .*GSW @ CLE/);
    clearMemo();
    await expect(nba.getNbaGames(deps(undefined, null))).rejects.toThrow(/Refresh cache/);
  });

  it("matches a full surname before trying a trailing team filter", async () => {
    const cached = slate();
    const game = cached.data.games.find((g) => g.id === GSW_CLE)!;
    game.away = "DAL";
    cached.data.players = [
      { name: "P.J. Washington", norm: "pj washington", team: "DAL", game: game.id, lines: {}, double_double: 500, triple_double: null },
    ];
    const r: any = await nba.getNbaPlayerProps(deps(undefined, cached), ["PJ Washington", "P.J. Washington DAL", "P.J. Washington WAS"]);
    expect(r.players.map((p: any) => p.name ?? p.status)).toEqual(["P.J. Washington", "P.J. Washington", "no_props"]);
  });

  it("looks up players by name, with team tiebreaks and no-props answers", async () => {
    const r: any = await nba.getNbaPlayerProps(deps(), ["steph curry", "Gobert MIN", "Anthony Edwards", "Jo"]);
    const [curry, gobert, ant, jo] = r.players;
    expect(curry).toMatchObject({ name: "Stephen Curry", team: "GSW", opponent: "CLE", game: "GSW @ CLE" });
    expect(curry.props.pts).toMatchObject({ line: 25.5, over: -125, under: -106 });
    expect(curry.props.pts.over_prob).toBeCloseTo(0.519, 3);
    expect(curry.double_double).toEqual({ odds: 1000, implied_prob: 0.091 });
    expect(gobert).toMatchObject({ name: "Rudy Gobert", team: "MIN", opponent: "PHX" });
    expect(ant).toMatchObject({ status: "no_props" });
    expect(jo.status).toBe("ambiguous");
    expect(jo.candidates.map((c: any) => c.name).sort()).toEqual(["Jonathan Kuminga", "Jordan Goodwin"]);
    expect(r.method).toMatch(/no-vig/);
  });

  it("shows one game's players by points line", async () => {
    const r: any = await nba.getNbaGameProps(deps(), "Warriors @ Cavaliers");
    expect(r.game).toBe("GSW @ CLE");
    expect(r.players.length).toBe(12);
    expect(r.players.slice(0, 2).map((p: any) => p.name)).toEqual(["Stephen Curry", "Donovan Mitchell"]);
    await expect(nba.getNbaGameProps(deps(), "BOS")).rejects.toThrow(/No upcoming NBA game for BOS/);
  });

  it("ranks players by a line or by double-double probability", async () => {
    const pts: any = await nba.rankNbaPlayers(deps(), "pts", { limit: 3 });
    expect(pts.players.map((p: any) => [p.name, p.value])).toEqual([["Stephen Curry", 25.5], ["Devin Booker", 25.5], ["Donovan Mitchell", 23.5]]);
    const dd: any = await nba.rankNbaPlayers(deps(), "double_double", { limit: 2, team: "MIN" });
    expect(dd.players[0]).toMatchObject({ rank: 1, name: "Rudy Gobert", value: 0.435 });
    const later: any = await nba.rankNbaPlayers(deps("2026-12-13T01:30:00Z"), "pts", { limit: 1 });
    expect(later.players[0].name).toBe("Devin Booker");
    expect(later.data_gaps.join(" ")).toMatch(/already started are left out/);
  });
});
