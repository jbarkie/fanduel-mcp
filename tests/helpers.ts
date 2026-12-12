import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PROP_TABS } from "../src/fanduel";
import { NBA_PROP_TABS } from "../src/nba";

// Fixtures are live FanDuel and ESPN responses captured on 2026-10-21 (NFL week 7, Wednesday),
// trimmed by scripts/make-fixtures.ts.
export const fx = (name: string) => JSON.parse(readFileSync(join(__dirname, "fixtures", name), "utf8"));
export const NE_CHI = "36190129";
export const GB_DET = "36189005";
export const tabsFor = (id: string) => PROP_TABS.map((t) => fx(`event_${id}_${t}.json`));

// NBA fixtures: live FanDuel responses captured on 2026-12-12 around 14:30 UTC (eight games
// that evening), trimmed by `scripts/make-fixtures.ts <raw dir> --nba`.
export const GSW_CLE = "36418352";
export const MIN_PHX = "36418355";
export const NBA_CAPTURED = "2026-12-12T14:30:00.000Z";
export const nbaTabsFor = (id: string) => NBA_PROP_TABS.map((t) => fx(`nba_event_${id}_${t}.json`));
