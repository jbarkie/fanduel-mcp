# fanduel-mcp

A read-only remote MCP server that lets Claude explore FanDuel Sportsbook's NFL and NBA betting markets: spreads, totals, moneylines, player prop lines, anytime touchdown odds and double-double odds, with the sportsbook's margin removed where possible. It runs statelessly on Cloudflare Workers Free.

It never logs in to FanDuel and never places bets. It only reads the public odds that the sportsbook website shows to logged-out visitors, and it covers FanDuel alone, so it can't compare prices across sportsbooks.

| Tool | What it returns |
|---|---|
| `get_games` | This week's (or a given week's) games: spread, total, moneyline, implied team points, win probability, line movement, number of players with props |
| `get_player_props` | For named players: over/under lines (pass/rush/rec yards, receptions, pass TDs, rush+rec yards) with odds, no-vig over probability and movement, anytime and 2+ TD odds, QB interception odds |
| `get_game_props` | One game's lines plus every player's props, listed by anytime TD probability |
| `rank_players` | Players across this week's slate ranked by anytime TD probability or a prop line; filter by position or team |
| `get_nba_games` | Upcoming NBA games (FanDuel lists about two days ahead): spread, total, moneyline, implied team points, win probability, line movement, number of players with props; filter by team or Eastern-time date |
| `get_nba_player_props` | For named NBA players: over/under lines for points, rebounds, assists, made threes and combos (PRA, pts+reb, pts+ast, reb+ast) with no-vig over probability and movement, plus double-double and triple-double odds |
| `get_nba_game_props` | One NBA game's lines plus every player's props, listed by points line |
| `rank_nba_players` | NBA players across upcoming games ranked by a prop line or by double-double / triple-double probability; filter by team or date |

**How the numbers are derived** (`src/odds.ts`, `src/tools.ts`):
- Two-way markets (over/under, spread, moneyline, interception yes/no) have the margin removed by normalizing both sides. Anytime and 2+ TD markets, and NBA double-double and triple-double markets, are one-sided, so their probabilities still include FanDuel's margin and run a little high.
- Implied team points = total / 2 ∓ spread / 2.
- A prop line is roughly the median outcome, not the average.

**Keeping requests under the free plan's 10 ms CPU limit.** FanDuel's pages are about 1 MB per game. A GitHub Action fetches them hourly (every 20 minutes on Sunday late mornings, when inactives come out) and writes one compact slate per sport to Workers KV (`slate` for the NFL, about 80 KB; `nba_slate` for the NBA, about 35 KB). If one sport fails, the job still writes the other, and KV keeps the failed sport's last slate. The Worker only reads that slate, and it uses the small hand-written MCP handler, so it has no runtime dependencies. In a local benchmark on 2026-10-21, a cold request (parse plus ranking all 388 players) took a few milliseconds, and warm requests took under 1 ms.

**Data sources.** Every response includes `as_of`, `sources` and `data_gaps`.
- FanDuel Sportsbook's public web API (`sbapi.nj.sportsbook.fanduel.com`), which is unofficial and undocumented. It uses the web app's public `_ak` key. The `content-managed-page` endpoint lists games and their main lines, and the `event-page` endpoint (passing, receiving, rushing and TD-scorer tabs) has player props.
- NBA uses the same API: the `content-managed-page` endpoint with `customPageId=nba` for games, and the event page's `player-points`, `player-rebounds`, `player-assists`, `player-threes` and `player-combos` tabs for props. Props are fetched for games within 30 hours of tip-off, since FanDuel posts them on game day. Futures, awards and FanDuel's virtual-basketball games on the same page are skipped. NBA players have a team (from FanDuel) but no position.
- ESPN's scoreboard calendar maps games to NFL weeks. ESPN's public player list supplies positions, matched on name and team; passers default to QB.
- Once a game kicks off, FanDuel switches to live odds. The cache job stops fetching that game and keeps its last pre-game lines and props from the previous slate.
- "Opened" values are the first line *this job* saw, not FanDuel's true opening line.

## Development

```sh
npm install
npm test                       # unit + tool tests on saved live data
npm run typecheck
npm run build-cache -- --out .cache/bulk.json
npx wrangler kv bulk put .cache/bulk.json --binding CACHE --local
echo MCP_PATH_TOKEN=devtoken > .dev.vars
npm run dev                    # serves /mcp/devtoken
npx tsx scripts/smoke.ts http://localhost:8787/mcp/devtoken
```

To refresh test fixtures, run `npm run build-cache -- --save-raw .cache/raw`, then run `npx tsx scripts/make-fixtures.ts .cache/raw <event id> <event id>` (NFL) or `npx tsx scripts/make-fixtures.ts .cache/raw --nba <event id> <event id>` (NBA) and update the assertions in `tests/`.

## Deploy (one time)

1. Run `npx wrangler login` .
2. Run `npx wrangler kv namespace create fanduel-mcp-cache` (the name must be unique in your account) and put the returned id in `wrangler.toml`. Keep the binding name `CACHE`.
3. Run `openssl rand -hex 16 | npx wrangler secret put MCP_PATH_TOKEN`, then `npm run deploy`.
4. In this GitHub repo, set:
   - Secrets: `CLOUDFLARE_API_TOKEN` (needs the "Workers KV Storage: Edit" permission) and `CLOUDFLARE_ACCOUNT_ID`.
   - Variable: `KV_NAMESPACE_ID`.
   Then run the "Refresh cache" workflow manually and check its log for the game and player counts.
5. On claude.ai, go to Settings → Connectors → Add custom connector. Enter `https://fanduel-mcp.<subdomain>.workers.dev/mcp/<token>` with no sign-in.
6. Paste the block in `docs/claude-project-instructions.md` into a Claude Project's instructions.

The URL token is the only access control. Keep the URL private so nobody else uses up the free quota.

## Notes

- FanDuel doesn't offer a public API, and its terms don't cover automated access. This reads only public, logged-out odds pages, for personal use: about 60 requests an hour for the NFL, plus 1 + 5 per NBA game in the next 30 hours (roughly 40 to 80 on a typical NBA day). Don't run it commercially or at a higher rate. If FanDuel starts blocking GitHub's runners, the workflow fails with the HTTP status, and the Worker keeps serving the last slate and marks it stale after 3 hours.
- FanDuel usually posts props for the next week's games on Monday or Tuesday, and adds more players as the week goes on. Players who are out or have small roles get no props, and the tools say so instead of guessing.
- GitHub Actions on a private repo has 2,000 free minutes a month. This schedule runs about 780 times a month, and each run is billed as 1–2 minutes. Fetching NBA props adds time to each run, so check the Actions usage page after the first week.
- Fanatics Sportsbook was looked at as a second NBA source in December 2026. Its site returns an Akamai "Access Denied" page to cloud servers (including GitHub's runners), and it has no known public odds feed, so it isn't included. A paid aggregator such as The Odds API (bookmaker key `fanatics`) is the realistic way to add it.
- GitHub disables scheduled workflows after 60 days without repo activity. If that happens, re-enable the workflow from the Actions tab.
