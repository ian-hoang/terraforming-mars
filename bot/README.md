# Mars bot

An AI opponent for this repo's Terraforming Mars server. It takes a normal seat and only sees what a human in
that seat would see: its own hand, plus public info.

## Play against it

1. Start the server: `npm start` (after `npm install` and `npm run build`).
2. Open http://localhost:8080 and click **Play vs Bot**.
3. Pick your options and click **Start game**. You land in your seat, and the bot plays the other one by itself.

The bot runs inside the server (`src/server/bot/BotDriver.ts`). It waits about 0.6s before each choice so you can
watch its moves land; set `BOT_DELAY_MS` to change that. Bot seats are saved with the game, so it carries on
after a server restart. If the game rejects one of its moves, the bot looks at the table again and answers from
there (`Responder.ts`), so a rejected move can't freeze your game.

Late in the game the built-in bot also looks a few moves ahead (see [Lookahead](#lookahead)). `BOT_SEARCH=0`
turns that off, and `BOT_SEARCH_MS` (default 1000) caps its thinking time per decision. It rarely needs the whole
second: about a quarter of one per late move in a standard game, about half with every expansion on.

### Or: put the bot in any seat from a terminal

Useful for games made with the normal **New game** form. Create the game, copy the link of the seat the bot
should take, and run this from the repo root:

   ```bash
   npx tsx bot/live.ts "http://localhost:8080/player?id=<bot's id>"
   ```

The terminal shows each move the bot makes and what it thinks the move is worth in M€. It never shows its
hand, so it's safe to keep open while you play. After a game (or in a game you don't care about), add
`--explain` to see its top 3 options every turn and the cards it drafted and kept. That's hidden information,
so it's basically cheating mid-game. Other flags: `--delay 1500` slows it down, `--quiet` prints only the result.

This client plays from the valuations alone. Lookahead needs the server's own copy of the game, so only the
built-in bot has it.

## How it thinks

Every choice turns into one question: *how many M€ is this worth right now?* The bot takes the best move,
or passes when nothing beats doing nothing. The rules of thumb it runs on (`src/server/bot/econ.ts`):

- **Production is front-loaded.** Future income is discounted about 12% per generation, because money now
  snowballs. So +1 M€ production is worth about 6 M€ in generation 1 and close to nothing at the end.
- **VP gets more valuable as the game goes on.** 1 VP is worth about 3 M€ early and about 11 M€ in the final
  generation. Early on, money spent on engine beats points.
- **TR counts twice.** Each TR is a VP *and* +1 M€ every remaining generation.
- **Idle money is dead money.** Cash in the bank is worth less than its face value, and nothing at game end.
- **Heat is worth a bit less than it looks.** Once the temperature maxes out it's useless, and the bot counts that.
- **Requirements cost time.** A card needing 9% oxygen when it's at 3% gets valued as if played later.
- **Steel and titanium count as about 80% of face value**, since they only pay for building and space cards.
- **8 plants are a greenery.** Plants in stock and plant production are priced at the greenery they turn into.
- **A card's action is priced turn by turn:** each future use at what it will be worth that generation, and only
  while the track it raises is still open.
- **2-player is zero-sum.** Taking 3 plants from your opponent is worth as much as gaining 3 yourself.
- **Tiles are priced by the hex they land on:** the placement bonus, the neighbours (cities want greeneries,
  greeneries want its own cities), ocean money, and the bonus steps a raise sets off (oxygen 8% bumps the
  temperature, 0°C places an ocean, and so on).

On top of the single-move valuations:

- **A game clock and an ending** (`endgame.ts`). The bot estimates how many generations are left from how fast
  the table can finish the three tracks. When it can end the game this generation and its own count of the final
  score says it's ahead, it ends it: free steps first, then the spots you could take from it, then the cheapest
  paid steps. When it's behind it stops feeding the tracks. The last generation is a shopping trip: the most
  points its money buys, and it sells the cards it can't use.
- **Milestones and awards are races** (`race.ts`). It claims a milestone before you can, and counts the moves
  that complete one. It funds an award from a forecast of who finishes first: heat and metal get spent, the last
  production always counts, plants turn into greeneries.
- **Cards the code can't read** (`knowledge.ts`). Most cards describe their effect in data the bot can price.
  About 60 cards, corporations and preludes whose effect only exists as code (discounts, triggers, "an animal
  per city placed") have hand-written values there.
- **Openings, buying and drafting** (`picks.ts`). It values each corporation together with each pair of preludes
  and the cards it would keep, as one package. In the draft it also counts what the card it passes on is worth
  to you. In 2-player games the opening leans on an opening book (`book.ts`): what every corporation, prelude and
  opening card of the base game, Corporate Era and Prelude turned out to be worth over 24,000 games.
- **Turmoil** (`politics.ts`): it works out who will be chairman and which party rules next generation, sends
  delegates where one more flips that, and prices the Reds tax. When it pays for a card under the Reds it keeps
  the M€ for the tax, bonus steps included. **Colonies** (`colonies.ts`): it values a trade by what the colony
  pays now, not by the highest track marker.

### Lookahead

From generation 9 on (or once 12 or fewer global steps are left), the built-in bot double-checks its choice
before each action (`search.ts`). It takes its top 3 moves plus passing, plays each one forward to the end of
the generation in up to 24 copies of the game, and switches away from its first choice only when another move
scores clearly better on average.

In those copies every hidden card is re-dealt at random: the deck order, the discard pile and your hand. The
copies never see the real ones, so this is still a bot that only knows what its seat knows. What it mostly
changes: it sells spare cards before passing, stops buying engine in the second-to-last generation, and reorders
its last-generation spending.

## How strong is it

All of this is bot against bot, on paired deals (every deal is played twice, once from each seat, so both bots
get the same cards and the same luck). 2 players, Tharsis, Corporate Era + Prelude, draft on.

| Match | Win rate | 95% interval |
| --- | --- | --- |
| The bot before its prices were checked (below), no lookahead, vs the first version in `bot/baseline/` | 96% | 95 to 98 |
| That same bot with lookahead vs without | 57% | 55 to 59 |
| Today's bot vs that bot, both without lookahead | 60% | 59 to 62 |

The first row holds up on the other setups too: 93 to 98% on Hellas and Elysium, without the draft, without
Prelude, and with Venus, Colonies, Turmoil, Prelude 2 or all five expansions on. So does the second, by a little
less: 55% with Turmoil (51 to 58) and 56% with all five expansions (51 to 60). The lookahead rows were measured
with its full 24 simulations per decision, which the default thinking time allows on a machine that isn't busy.

Two copies of today's bot finish a game in about 11 generations with 99 points each. For comparison, the
top-100 players on Board Game Arena average 10.3 generations and 95 points in 2-player games with Prelude. So its
points per generation are close to strong human pace (8.8 against 9.2), but it gets there with fewer cards (30
played against 35).

None of this is a measurement against people. Games against you are the real test.

What moved the needle, each measured against the bot just before the change:

| Change | Win rate |
| --- | --- |
| Tiles priced by the hex, bonus chains, and a batch of bug fixes | 81% |
| Game clock, ending the game when ahead, last-generation shopping, milestone and award races | 72% |
| Hand-written values for code-only cards | 64% |
| Retuned knobs (below) | 61% |
| Lookahead | 57% |
| Draft denial and package openings | 53% |
| Prices checked against gifts, and an opening book (below) | 60% |
| Turmoil delegates and Reds tax (Turmoil games) | 76% |
| Colony trades by payout (Colonies games) | 62% |

Two later fixes didn't move the self-play win rate (50 to 51%) but remove mistakes a person would punish: the
order of moves when it ends the game, and the award forecasts (it used to pay for awards you then took).

One thing was built, measured and left switched off: smarter map play (`territory.ts`, behind `mapPlanning`,
`mapDenial` and `mapPricing` in `DEFAULT_PARAMS`, all 0). It prices a city site by the greeneries the bot can
really expect around it, and counts the map points a tile costs you (greenery slots spoiled, the city site you'd
want taken). On the board it does what it says: a fourth city and 2.7 more city points, or 0.8 city points off the
opponent. It doesn't win: the bot pays for those points in cards, and used only to choose the hex it loses the
points it gets from building cities next to the other side's greeneries. Over about 60,000 games every setting
scored between 46% and 51%. Today's bot already averages 3.1 cities and 7.8 greeneries a game for 18 points.

### Checking its prices

The bot's prices were checked by handing one side a gift and counting what it did to the final score: 10 M€, +1 of
each production, two cards, 8 plants or 2 TR, at generations 2, 5 and 8 (about 30,000 games). Most prices were
already right to within 20%: a VP, M€ income, TR, steel, titanium, energy and heat. Two were not. Plants were
priced at 80% of the greenery they turn into and are worth all of it, and a card in hand was priced at 3.5 M€ and is
worth about 4.

The opening picks were checked by making both sides take a random corporation, a random pair of preludes and a
random half of their opening cards (24,000 games). Because the picks are coin flips, the lead that goes with a
pick is what the pick is worth, without the usual trap that a winner looks good in whatever it holds. That found
cards the bot rated highly and lost with: keeping Water Import From Europa cost it 6 points a game, and Steelworks,
Ore Processor, Underground Detonations, Space Mirrors and Pets 2 to 3 each. Two causes were general and are fixed
in `econ.ts`: a card's action was priced as if every future use were worth what one is today, and cards that score
per tag expected too many tags. The rest is the opening book (`book.ts`, behind `book` in `DEFAULT_PARAMS`): the
bot moves its own estimate of an opening pick most of the way to the measured one.

Together that is 60% against the bot before (59 to 62, 4,000 games). On other setups, 300 deals each: 57 to 66%
on Hellas, Elysium, without the draft, without Prelude, and with Turmoil, Prelude 2 or the promo cards; 54% with
Venus and 53% with Colonies (51 to 56). With all five expansions on at once it is level (51%, 49 to 53): those
games run 14 generations, and the prices were measured in 11-generation ones.

What the same measurements ruled out:

| Idea | Win rate |
| --- | --- |
| Keep a bigger opening hand, as top humans do | 48 to 50% |
| Buy more cards each generation | 50% |
| Buy fewer cards each generation | 46% |
| Mark a card down for every generation it has to wait (`waitDiscount` 0.8 to 0.88) | 46 to 48% |
| Expect a shorter game while choosing the opening (`openingClock`) | 50% |
| Count plant production as fading slower than income (`plantPatience`) | no better than full-price plants alone |
| Use the opening book for later buys and draft picks too | no better than the opening alone |

The scripts that made these measurements are not in the repo. The opening book's numbers go with how the bot
plays today, so measure again if its play changes a lot: random openings, then a least-squares fit of the final
lead on what each side took.

## Making it stronger

```bash
npx tsx bot/arena.ts --games 300 --a default --b baseline --jobs 3                         # today's bot vs the first version
npx tsx bot/arena.ts --games 300 --a default --a-params discount=0.9 --b default --jobs 3  # try a knob
npx tsx bot/arena.ts --games 100 --a search --b default --jobs 3                           # lookahead vs none
npx tsx bot/arena.ts --games 100 --a default --b baseline --expansions venus,colonies,turmoil --board hellas
npx tsx bot/tune.ts --knobs discount,vpEarly --games 600 --jobs 3 --dry-run                # self-play tuning
npx tsx bot/arena.ts --help
```

`--games` counts deals, and each deal is two games. The arena prints the win rate with a 95% interval, both over
games and over deals. Believe a change when the low end of the interval clears 50% on seeds you didn't tune on;
a 55% from 100 games is noise.

`bot/baseline/` is a frozen copy of the first version of the brain. It's the yardstick, so don't edit it.

`tune.ts` nudges one strategy knob at a time, plays the nudged bot against the current best, and keeps a nudge
only when the interval's low end clears the bar. It writes what it keeps to `bot/tuned-params.json`, which changes
the arena's `smart` bot and `live.ts`. The in-server bot only uses `DEFAULT_PARAMS` in `src/server/bot/econ.ts`, so
paste the winners there once you trust them.

What the last retune (about 45,000 games) found: value VP less early (4.5 → 3 M€), discount income a little
less (0.85 → 0.88), expect a shorter game (clock shift 3 → 1.5 generations), count heat and attacks at nearly
full value. Together that's 61% against the old knobs, and 61 to 64% with Turmoil, Colonies, Venus or all five
expansions on. The landscape near those values is flat. The losing directions are loud:

| Change from today's defaults | Win rate |
| --- | --- |
| Longer game clock (shift 1.5 → 2.5) | 46% |
| Longer clock and VP worth more early (shift 3, 3.5 M€) | 40% |

Files: the bot's brain lives in `src/server/bot/`: `policy.ts` (decisions), `econ.ts` (valuations and knobs),
`endgame.ts` (game clock and endings), `race.ts` (milestones and awards), `knowledge.ts` (code-only cards),
`picks.ts` (openings, buying, drafting), `book.ts` (opening book), `politics.ts` (Turmoil), `colonies.ts`,
`search.ts` (lookahead), `territory.ts` (map play, switched off),
`board.ts` (map adjacency), `payment.ts`, `cards.ts` (static card data), `Responder.ts` (answers a prompt, and
again when the game rejects a move), and `BotDriver.ts` (plays bot seats on the server). The play-vs-bot screen is `src/client/components/create/PlayBotForm.vue`, created through
`src/server/routes/ApiCreateBotGame.ts`. This folder has the tools: `live.ts`, `arena.ts`, `tune.ts`, and the
frozen `baseline/`. Tests are in `tests/bot/`.

## Known weaknesses

- It has never been measured against people, and self-play tuning can overfit to beating itself.
- It gets fewer cards than strong humans do: about 35 a game (26 bought, 9 drawn for free) against 49 for the
  top-100 players, who keep 8 opening cards to its 4 and draw twice as many. Buying more of the cards it is offered
  doesn't help it (see "Checking its prices"), so the gap is in which cards it can make pay.
- Lookahead only runs late in the game and only to the end of the generation, and it guesses your hand as random
  draws, which are weaker than the cards you chose to keep.
- It still loses about 1 in 12 awards it pays for.
- Venus, Prelude 2 and promo cards are valued by the general rules; there's no logic specific to them, and the
  opening book has no entries for expansion corporations, preludes or cards. It does pay
  with the resources they add (Dirigibles floaters, graphene, Kuiper Cooperative asteroids, Spire science). Games
  with all five expansions run long (14 generations).
- Blue-card actions that raise a global parameter (Ironworks, Venus Magnetizer) aren't counted as steps when it
  plans to end the game or to keep it going.
- Solo and 3+ player games work, but the game clock, the endings and the tuning are built for 2 players.
- The game server doesn't undo a move that fails halfway, and then shows the menu it built before the move. The
  bot steers clear of the cases it knows (it holds back the Reds tax, and skips a Board of Directors prelude it
  can't pay for in full) and re-reads the table after any rejected move. A move that still fails halfway costs it
  whatever it had already paid.
