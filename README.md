# Live MLB Scoreboard — Stream Deck Plugin

> **Live MLB Scoreboard has moved to Live MLB Scores 2.0.** This plugin is in maintenance mode (fixes only). The Scoreboard action is now part of [Live MLB Scores](https://github.com/ThatSportsGamer/live-mlb-scores-for-stream-deck), with every level of play, per-board settings, and the run-score flash. Your keys don't carry over, so add them again in 2.0.

![Live MLB Scoreboard in action](assets/LiveMLBScoreboardThumbnail.png)

A Stream Deck plugin that displays today's full MLB schedule across multiple keys — one game per key, updating live every 30 seconds. Designed for the Stream Deck XL or any setup with 15 or more keys.

![Live MLB Scoreboard Plugin](https://img.shields.io/badge/Stream%20Deck-Plugin-blue) ![Version](https://img.shields.io/badge/version-1.0.28-green) [![Elgato Marketplace](https://img.shields.io/badge/Elgato-Marketplace-black)](https://marketplace.elgato.com/product/live-mlb-scoreboard-c550e6e1-4161-49ec-9748-2b53dc164e31)

---

## Features

- **Full day at a glance** — every game on today's schedule gets its own key
- **Live scores** — shows away score, home score, and current inning while a game is in progress
- **Pre-game** — the two teams stacked (`NYM` over `@ LAD`) and the start time
- **Final scores** — shows the final score with a "Final" label
- **Score-change flash** — when a team scores, that game's key blinks in the scoring team's primary color, then shows a short card with the team and how many runs scored (e.g. ATL / +2 RUNS)
- **Special states** — postponed games show `PPD`, suspended games show `SUSP`, rain delays show `DELAY`
- **Doubleheader support** — both games each get their own key with G1/G2 labels so you always know which game is which
- **Browser shortcut** — press any key to open that game in MLB Gameday or MLB.tv
- **Overflow indicator** — if there are more games than keys, the last key shows how many are off-screen and opens MLB Scores on press
- **No-flicker updates** — keys only redraw when the display actually changes
- **Shared settings** — fill order, link type, and finals placement apply to all keys at once
- **Completed games to the end** — optionally push finished games to the back of the list so live and upcoming games stay up front. **Tip for smaller Stream Decks** (Mini, Neo, a 15-key MK.2): turn this on, so live and upcoming games keep their keys and finished games move to the `+N more` key.
- **Multi-device support** — a physical Stream Deck and a Virtual Stream Deck (or any combination of connected devices) each get their own independent board, starting from game 1, instead of splitting one combined list between them

---

## Recent Updates

**v1.0.28.0**
- Fixed: "today" is now read in Eastern time, which is how MLB dates its schedule. Outside the US the keys could ask for tomorrow's slate while tonight's games were still on. The day now changes at 5:00 AM Eastern (2:00 AM Pacific), so late games and their finals stay on the keys overnight everywhere
- If MLB's data stops responding for a moment, keys keep showing the last scores with a small amber dot instead of "Err" (after 10 minutes without an update they show "Err")
- Now runs on Node.js 24 and needs Stream Deck 7.1 or later (Elgato is retiring Node.js 20)

**v1.0.27.0**
- Pregame keys match the other Live Sports Scores plugins: the teams stack on two lines (away team on top, "@ home" below, with a small "@") and the start time sits underneath
- Doubleheaders show the game number in gray above the time ("Game 2")
- Postponed, canceled, suspended, delayed and warmup keys use the same stacked teams
- A postseason opponent that isn't decided yet shows its placeholder (e.g. `TB/CLE` for a World Series game) instead of "MLB"

**v1.0.26.0**
- Score flash is now 5 solid blinks of the scoring team's color with no text, so it reads at a glance even on light team colors
- New: right after the flash, a 3-second card shows the scoring team and how many runs scored (e.g. ATL / +2 RUNS), then the score returns
- Settings help text now says "key" instead of "button"
- Fixed: with Scoreboard keys on more than one Stream Deck (e.g. a physical deck plus a Virtual Stream Deck or Stream Deck Mobile), only one of them flashed for a run or played the end-of-game fireworks — now every deck does
- Coming back to a page with Scoreboard keys now just shows the current scores, instead of replaying a flash or fireworks for what happened while you were on another page (matches the other plugins)

Older updates: see the full version history in [CHANGELOG.md](CHANGELOG.md).

---

## Requirements

- [Elgato Stream Deck](https://www.elgato.com/stream-deck) hardware (XL or Virtual Stream Deck recommended) or the [Stream Deck Mobile](https://www.elgato.com/stream-deck-mobile) app
- [Stream Deck software](https://www.elgato.com/downloads) version 7.1 or later (Mac or Windows)
- No account required to view scores — the plugin uses MLB's free public stats API
- An MLB.tv subscription is required only if you choose the MLB.tv link option; Gameday is free

---

## Installation

**Elgato Marketplace (recommended)**

1. Open **[Live MLB Scoreboard on the Elgato Marketplace](https://marketplace.elgato.com/product/live-mlb-scoreboard-c550e6e1-4161-49ec-9748-2b53dc164e31)** and install it from there
2. The plugin will appear in the Stream Deck action picker under **Live MLB Scoreboard**

**Manual install**

1. Download the latest **`Live MLB Scoreboard.streamDeckPlugin`** from the [Releases](../../releases) page
2. Double-click the file — Stream Deck will install it automatically

---

## Setup

1. Drag the **Live MLB Scoreboard** action onto as many keys as you want
2. In the settings panel, choose your fill order:
   - **Top-to-bottom, left-to-right** (default) — fills each column before moving to the next
   - **Left-to-right, top-to-bottom** — fills each row before moving to the next
3. In the settings panel, choose what happens when you press a key:
   - **MLB Gameday (free)** — opens the game's live Gameday page in your browser
   - **MLB.tv (subscription)** — opens the game's MLB.tv broadcast page

![Settings pane](assets/LiveMLBScoreboardSettingsPane.png)

That's it. All keys will populate within a few seconds and refresh automatically every 30 seconds.

> **Note:** If MLB.tv is selected but the game hasn't started yet (and is more than 60 minutes away), pressing the key will open Gameday instead.

---

## How Many Keys Do I Need?

A full regular season day has up to **15 games**. The Stream Deck XL (32 keys) gives you plenty of room. A virtual Stream Deck works great too.

During **Spring Training**, Split Squad days can push the total above 15 — consider adding extra keys to make sure you catch every game.

---

## What the Keys Show

![Live MLB Scoreboard showing a full 15-game slate](assets/LiveMLBScoreboardInAction.png)

**Before the game:**
```
NYM
@ LAD
10:10 PM
```

**Live game:**
```
NYM  2
LAD  1
 ▲7
```

**Final score:**
```
NYM  2
LAD  1
Final
```

**Postponed / Suspended / Delayed:**
```
NYM
@ LAD
PPD
```
```
NYM
@ LAD
10:10 PM
DELAY
```

---

## How It Works

The plugin polls [MLB's free public Stats API](https://statsapi.mlb.com) once every 30 seconds — a single shared request for all keys at once. Games are sorted by start time and distributed to keys in column-major order (top-to-bottom, left-to-right). No API key or account is required. The plugin is fully self-contained and uses only Node.js built-in modules.

The schedule holds on the current day's games until 5 AM Eastern (2 AM Pacific), so late-running games stay on the board until they finish.

---

## Uninstalling

Open Stream Deck → Preferences → Plugins, select **Live MLB Scoreboard**, and click the **−** key.

---

## Contributing

Bug reports and feature requests are welcome — open an [Issue](../../issues) to get started.

---

## Disclaimer

This plugin is not affiliated with, endorsed by, or sponsored by Major League Baseball or MLB Advanced Media, L.P. All data is sourced from the MLB Stats API and is subject to MLBAM's terms of use. This plugin is intended for individual, personal, non-commercial use only.

---

## Credits

Created by **T.J. Lauerman aka ThatSportsGamer**

Created with Claude Cowork by Anthropic

Data provided by the [MLB Stats API](https://statsapi.mlb.com)
