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

It plays by your rules: its answers go through the same checks as yours, and it only knows what its seat may know. One
test plays whole games and fails on any answer the game's screens would not let you give (`Legality.spec.ts`). Another
checks that hidden cards leave no trace in the copies of the game it thinks in (`Snapshot.spec.ts`).

The built-in bot thinks ahead at every choice (see [Lookahead](#lookahead)), on as many threads as the machine can
spare. Settings, all environment variables of the server:

| Variable | What it does |
| --- | --- |
| `BOT_SEARCH_MS` | Most thinking time per decision, in ms (default 2000). It often needs less. The opening gets 4 times as much, a turn 3 times, and settling on a plan twice |
| `BOT_THREADS` | Threads to think on. By default one less than the machine has cores, up to 8, at 100 to 150 MB each. 0 thinks on the server's own thread |
| `BOT_SEARCH=0` | No thinking ahead: an instant, weaker opponent |
| `BOT_EXPLAIN=1` | Prints what the bot is up to in the server's console, whenever it changes its plan. Don't peek mid-game |

Most choices take about a second and a hard turn up to 6, which adds up to 3 to 4 minutes over a whole game. With all
expansions on there is much more to choose from, and it adds up to about 11 minutes. On a small server it takes longer.
Set `BOT_SEARCH_MS` to 1000 if that's too long.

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
  opening card of the official expansions turned out to be worth over tens of thousands of openings.
- **Turmoil** (`politics.ts`): it works out who will be chairman and which party rules next generation, sends
  delegates where one more flips that, and prices the Reds tax. When it pays for a card under the Reds it keeps
  the M€ for the tax, bonus steps included. **Colonies** (`colonies.ts`): it values a trade by what the colony
  pays now, not by the highest track marker.

### Lessons

Rules of thumb only go so far, so the bot also learned from its own games. That goes in a circle:

1. **Play and record** (`bot/record.ts`). Bots play tens of thousands of games, with openings, styles and the odd
   move shaken up. About 50 positions of each game are written down, with how the game ended.
2. **Train a judge** (`bot/train.py`, `src/server/bot/judge.ts`). Four small neural networks learn to say from a
   position who will win and by how much. They get what a seat can see: the board, both players' resources, tags and
   production, and every card by name. Each card has a learned fingerprint, and the network mixes the fingerprints of all
   the cards on the table with each other and with the state of the game. That is where the bot's sense of card
   combinations comes from: nobody wrote down that Insects and Birds are better with Ecoline, or Mass Converter and
   Quantum Extractor with Mars University, but the judge says so. See for yourself with
   `npx tsx bot/synergies.ts Ecoline`.
3. **Teach the bot** (`bot/teach.ts`, `lessons.json`, `book.json`). The judge is good but slow, and the prices are fast
   but rough. So the judge is asked what every card is worth in hand and on the table in hundreds of games, and where it
   disagrees with the bot's prices on average, the difference becomes a lesson. The same goes for the opening
   book. Then back to step 1 with the better bot.
4. **Check the judge** (`bot/teach.ts`, `blindspots.json`). The judge met most cards from the expansions in few games,
   and some of them do things that don't show on the table: Polyphemos pays more for every card, and Preservation Program
   loses you a TR every generation. It took both for bargains, and was off by 7 and 12 points. So 6,000 games with
   expansions were played to the end, and what the judge gets wrong about a card on average is added to its opinion from
   then on. On games it hadn't seen, that opinion now accounts for 28% of the final lead early on instead of 23%, and for
   45% instead of 42% in generations 4 and 5. In games it shows less: most of the gain with expansions comes from the
   opening book.

### Lookahead

At every choice (`search.ts`), from the opening to the last action, the bot plays its best options forward in many
copies of the game, through this generation and the next two. The judge looks at each copy after every generation, and
the bot goes with the option that does best. That covers corporations and preludes, drafting, buying, every action, and
details like where a tile goes. Near the end there's nothing left to judge: the copies are played to the final score.

In those copies every hidden card is re-dealt at random: the deck order, the discard pile and your hand. The
copies never see the real ones, so this is still a bot that only knows what its seat knows. All options are tried in the
same copies, so luck cancels out. And because a few lucky copies prove little, an option has to beat the bot's own first
choice by more than its second choices usually seem to (`contest.ts`).

### Plans

At the start of every generation the bot settles on a goal (`plans.ts`): race to end the game, build an engine, grow
greeneries around its cities, collect science tags, hold you back, and so on. Each plan makes some things worth more to
it. It plays a few generations toward every one of them, has the judge compare where that leads, and sticks to its plan
unless another looks clearly better, which happens about three times a game. Choosing plans is worth about 3 points a
game to a bot that does no other thinking. All generation long it then prices its options with the plan in mind.

## How strong is it

All of this is bot against bot, on paired deals (every deal is played twice, once from each seat, so both bots
get the same cards and the same luck). 2 players, Tharsis, Corporate Era + Prelude, draft on, unless it says otherwise.

| Match | Win rate | 95% interval | Average lead |
| --- | --- | --- | --- |
| The full bot vs the last version without a judge, lookahead on for both | 81% | 70 to 89 | 16 points |
| The plain bot (no lookahead) vs that version's plain bot | 62% | 58 to 66 | 5 points |
| The same with Venus, Colonies, Turmoil, Prelude 2 and promo cards | 68% | 63 to 73 | 15 points |
| The full bot vs the plain one, with the same five expansions (16 games) | 94% | 72 to 99 | 46 points |
| The last version vs the first one in `bot/baseline/` | 96% and up | | 38 points |
| The plain bot with the expansions in its opening book vs without (500 games, each expansion on in 60% of the deals) | 55% | 51 to 60 | 3 points |
| The same with the judge's blind spots corrected too, for a bot that only looks ahead in the opening (292 games) | 56% | 50 to 61 | 3 points |
| The same for the full bot, thinking less than usual (46 games) | 54% | 40 to 68 | 5 points |
| The full bot with up to 3 times as long for its turns vs without, at the speed of a small server, no draft (46 games) | 59% | 44 to 72 | 5 points |

The full bot also won 7 of 8 games against the plain one on Hellas and 5 of 8 without the draft. That's too few games to
say more than that it works there.

It thought through about 30 simulated futures per decision in most of these matches. Against you it gets as many as fit
into its thinking time, several times that on most machines.

How long it thinks matters most on its turns. On 118 of them, 5 times the simulations found moves worth 0.2 points more
each, by the judge's reckoning, and there are about 60 in a game. Openings, draft picks and purchases gain next to
nothing from it. So a turn may take 3 times as long as other choices. Hopeless options are dropped early, which makes up
for most of it: on one thread of a fast laptop a whole game takes 3.7 minutes of thinking, where it took 3.4.

Part of every game is luck. In the first match the full bot won 20 of the 32 deals from both seats and none was lost from
both. But in the other 12 the same seat won no matter which bot sat in it: the cards decided. So no bot or person wins
them all.

For comparison with people: two copies of the plain bot finish a game in about 11 generations with 100 points each. The
top-100 players on Board Game Arena average 10.3 generations and 95 points in 2-player games with Prelude. That says its
pace is in the right place, not that it would beat them. None of this is a measurement against people. Games against you
are the real test.

What thinking further ahead is worth was measured directly. For 117 turns from its games, every option was played out to
the real end of the game 24 times, and the judge's opinions were checked against that:

| The judge looks after | A claimed point is really worth | Share of the truth it explains |
| --- | --- | --- |
| this generation | 0.70 | 60% |
| the next one | 0.95 | 75% |
| the one after that | 0.92 | 76% |

So the bot weighs all three views together, which works best with the handful of simulations it can afford.

Before the judge, these moved the needle, each measured against the bot just before the change:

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

### Against AI agents

Above, bots only ever meet bots. So AI agents played 8 games against the full bot: large language models that knew the
rules and saw what their seat sees, typing their moves (see [Let an AI agent play it](#let-an-ai-agent-play-it)). They got 4
deals from both seats, and bots played the same seats of the same deals:

| In those seats, against the full bot | Won | Average lead |
| --- | --- | --- |
| AI agents | 6 of 8 | 14 points |
| The plain bot | 1 of 8 | -21 points |
| The first version, in `bot/baseline/` | 0 of 8 | -53 points |

Eight games are too few to put a number on it (the 95% interval for the win rate is 41 to 93%), but not to say who is
better: over the 4 deals the lead is 14 ± 3 points. All of it is terraform rating (7 points) and milestones (7.5). In
tiles, awards and points on cards the bot kept up.

What the records of those games show:

- **It puts off milestones it has completed, and loses them.** Of the 9 it could have claimed it put off 5, and the agents
  took 3 of those: 10 points each time. Its prices wanted every one of them, and lookahead overruled them. To lookahead,
  waiting looks free. The opponent it imagines plays like the plain bot, and at four of the five it took the milestone first
  in 1 of 480 simulations. That leaves it to luck: thinking the same decisions over with other luck, it claims half the
  time (35 of 72). Thinking harder doesn't help. With the live server's settings, 9 times as many simulations, it claims a
  third of the time (13 of 36).
- **It leaves free steps lying around.** A game, it passed on 2.4 greeneries and temperature steps it already had the plants
  or the heat for, the agents on 0.5. It ended with 20 heat, they with 9.
- **Passing early looks like its worst habit, and isn't.** Five of the eight agents called it out. But where lookahead passed
  against the bot's own prices (about 3 times a game), playing both choices to the end 100 times over put the cost at 0.2 to
  0.5 points each. The opponent there was the plain bot, so against a better one it may be somewhat more.

Since then the bot claims a milestone as soon as it can, and thinks longer about its turns. In 50 more games (25 deals from
both seats, `--seed 910001`) it came out about even: it won 23 of them (95% interval 30 to 62%) and led by 3.9 ± 1.9
points. It claimed 39 of the 40 milestones it had completed on its next turn, and lost none. But of the 18 games decided by
5 points or less it won 3, and the records of those show:

- **It passed when it could have ended the game and won.** Its end-game model said so 17 times in 14 games, and lookahead
  overruled it: the opponent it imagines hardly ever ends the game after a pass, so saving up looked free. The agents did
  end it, and three of the close losses came straight from that. Lookahead no longer gets to pass then. Other agents took
  over those 14 games at that moment, and the bot won 12 instead of 10, by 18 points on average instead of 14.
- **It gave up Thermalist to end the game.** It turned all its heat into temperature, and the end-game model didn't see
  the award go: halfway to the end it found itself behind after all, and stopped. Now it compares that with paying for some
  of the steps. It seldom matters (in about 1 of 50 games between bots), and is worth 1.3 ± 0.6 points when it does (94
  games). Agents took over 3 games where it did, 8 times in all: the bot won 5, and had won 1 of the 3 before.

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

Together that was 60% against the bot before (59 to 62, 4,000 games).

The judge has since taken over this job. It agrees with those coin-flip games: its opening book, made by `teach.ts` in a
few minutes, matches theirs with a correlation of 0.96 for corporations and for preludes. On cards in hand it disagreed
with the bot's own prices a lot. On average they were right to half an M€, but for telling one card from another the
bot's prices did no better than giving every card the same one. That is what the lessons fixed.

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

And these, tried on the way to the judge:

| Idea | Result |
| --- | --- |
| Pay for idle M€ by pricing it lower the more there is | 0 to 2 points worse at every setting |
| Nudge 1,100 prices at random in 13,000 games and follow what won | 1 to 8 points worse: with everything shaken up at once, other prices are best |
| For the judge: bigger networks, longer training, a second pass on smoothed results | no better, or worse |
| Score positions by the chance to win instead of the lead | the same |
| Sort the options with short simulations first, then think longer about the best few | only better with under a second to think |

And these, tried on the finished bot:

| Idea | Result |
| --- | --- |
| Work out what the opponent drafted (3 of its 4 cards) and look ahead with those in its hand | 22 of 39 games, 0 ± 2 points |
| Look ahead with the kind of cards players hold on to in the opponent's hand | 3 of 11 games |
| Make every free move before passing | 18 of 36 games, 0 ± 3 points |
| Think 5 times as long over openings, draft picks and purchases | 0.0 ± 0.1 points per purchase, and it hardly changes the rest |
| Look at fewer options when there is little time to think | no better: only more simulations help |
| Train the judge on 3,000 more games | no better on games it hadn't seen |
| Train the judge on 1,300 games with expansions | worse: it learns them by heart. Correcting it card by card is what worked |
| Correct the judge card by card without expansions too | no better: it has no blind spots there |
| Look for holes with 64 scripted plans, from city spam to terraforming rushes | the best one lost to the plain bot by 4 points a game |

## Let an AI agent play it

Matches between bots can't show a mistake that every version of the bot makes. So anyone who can type can take a seat: an
AI agent, or you in a terminal.

```bash
npx tsx bot/guest.ts --games 4 --seed 910001     # 4 deals from both seats: 8 tables, on ports 7001 to 7008
curl -s localhost:7001 -d help                   # the rules, and how to answer
curl -s localhost:7001                           # your first decision
curl -s localhost:7001 -d "play Asteroid; end"   # and so on, until it says GAME OVER
npx tsx bot/guest.ts --help
```

Give every agent its own table and tell it to use nothing but `curl` to that port. It gets the game as text: what just
happened, how things stand, what it may do, and what a card says the first time it turns up. That's what a person in that
seat would see and no more. It plays the full bot, which thinks as it does in the arena. A game takes an agent 100 to 130
messages and about an hour.

The deals are the arena's, so what a guest does can be set beside what any bot does with the same cards. That says more than
counting wins, since a handful of games is mostly luck of the draw:

```bash
npx tsx bot/arena.ts --games 4 --seed 910001 --a default --b judge --jobs 4   # the plain bot in the same seats
```

Every table leaves a record in `local/guest/`: a `.txt` with what the guest saw and typed, and at the end a `.json` with
the whole game, the bot's hidden choices and plans included. What a guest adds after a `#` lands there too, so ask it to
say what it makes of the bot's moves. Take that as a tip, not as proof: agents are good at spotting odd moves and bad at
telling which ones cost points. The arena settles that.

## Making it stronger

Measure first. These play matches:

```bash
npx tsx bot/arena.ts --games 300 --a default --b baseline --jobs 3                         # the plain bot vs the first version
npx tsx bot/arena.ts --games 300 --a default --a-params discount=0.9 --b default --jobs 3  # try a knob
npx tsx bot/arena.ts --games 30 --a judge --b default --jobs 3                             # the full bot vs the plain one
npx tsx bot/arena.ts --games 30 --a judge --a-search '{"candidates":4}' --b judge --jobs 3 # try a search setting
npx tsx bot/arena.ts --games 100 --a default --b baseline --expansions venus,colonies,turmoil --board hellas
npx tsx bot/arena.ts --help
```

And this is one lap of learning. It takes two or three hours on 4 cores, most of it playing games:

```bash
npx tsx bot/record.ts --games 40000 --jobs 4 --out local/positions
npx tsx bot/attributes.ts --out local/cards.json
python3 bot/train.py --data local/positions --cards local/cards.json --out src/server/bot/judge.json  # needs numpy, jax, optax
npx tsx bot/teach.ts --games 400 --openings 30000 --jobs 4 --out local/taught
npx tsx bot/arena.ts --games 300 --a default --a-lessons local/taught/lessons.json --b default --seed 900000 --jobs 4
```

A third of the openings have expansions in them and are played to the end, which takes most of the teaching time. If the
new lessons win, copy them, the new opening book and the blind spots from `local/taught` to `src/server/bot/`.

More games make a better judge, and a better judge makes a better bot in every way. Three things to know:

- The judge only understands positions described the way its training data was, so anything that changes
  `position.ts` means recording again from scratch. The prices it was trained with are saved with it, so those are free to
  change.
- The bot has to know how much luck there is in a simulation, or it falls for flukes. That is `priors` in `search.ts`,
  and it depends on how far ahead the bot looks: after `looks` changed from one generation to three, the old numbers had
  it change its mind on two out of three purchases, for nothing. Measure them again when you change `looks`.
- Bundling the scripts with esbuild first makes them about a third faster.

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

Files: the bot's brain lives in `src/server/bot/`.

- Prices: `policy.ts` (decisions), `econ.ts` (valuations and knobs), `lessons.json` (what the judge taught it),
  `endgame.ts` (game clock and endings), `race.ts` (milestones and awards), `knowledge.ts` (code-only cards),
  `picks.ts` (openings, buying, drafting), `book.ts` and `book.json` (opening book), `politics.ts` (Turmoil),
  `colonies.ts`, `territory.ts` (map play, switched off).
- Thinking ahead: `search.ts` (what to look ahead on), `plans.ts` (goals), `simulator.ts` (plays options out),
  `contest.ts` (picks the winner), `snapshot.ts` (copies and re-deals games), `position.ts` and `judge.ts` with
  `judge.json` (who is winning) and `blindspots.json` (what that misses), `ThreadCrew.ts` and `crewWorker.ts` (threads).
- The rest: `view.ts` (what a seat sees), `board.ts` (map adjacency), `payment.ts`, `cards.ts` (static card data),
  `Responder.ts` (answers a prompt, and again when the game rejects a move), and `BotDriver.ts` (plays bot seats on
  the server).

The play-vs-bot screen is `src/client/components/create/PlayBotForm.vue`, created through
`src/server/routes/ApiCreateBotGame.ts`. This folder has the tools: `live.ts`, `arena.ts`, `tune.ts`, `record.ts`,
`attributes.ts`, `train.py`, `teach.ts`, `synergies.ts`, `guest.ts` with its helpers (`narrator.ts` tells the game,
`answers.ts` reads what is typed, `cardText.ts` has what is printed on the cards), and the frozen `baseline/`. Tests are in
`tests/bot/`.

## Known weaknesses

- It has hardly been measured against people, and a bot that learns from its own games overfits to beating itself: AI
  agents hold it about even (see above).
- Lookahead imagines an opponent that plays like the plain bot, which hardly ever takes a milestone or ends the game. That
  used to talk the bot out of claiming milestones, and into passing when it could have ended the game and won. Now
  lookahead stays out of the first choice and can't pass in the second. Other mistakes of that kind may be left, and
  matches between bots are bad at showing them. AI agents are good at it.
- The end-game model doesn't count what spending steel or titanium does to Miner.
- When it could end the game with a small lead, it may play on for a bigger one. Against AI agents that has backfired.
- The judge only knows games of two. With three or more players the bot plays by its prices (which the lessons improved
  there too) and only looks ahead late in the game, to the end of the generation.
- Lookahead guesses your hand as random draws, which are weaker than the cards you chose to keep, and expects you to play
  like the plain bot.
- The judge has seen few games with expansions: 1 in 8, each with some of them on, and none with the fan expansions.
  What it gets wrong about single cards is corrected, but not what it doesn't know about how they work together.
- A choice that depends on cards just drawn, like which of four to keep, is made without looking ahead.
- It still loses about 1 in 12 awards it pays for.
- Venus, Prelude 2 and promo cards are valued by the general rules, the lessons and the opening book; there's no logic
  specific to them. It does pay with the resources they add (Dirigibles floaters, graphene, Kuiper Cooperative asteroids,
  Spire science). Games with all five expansions run long (14 generations).
- Blue-card actions that raise a global parameter (Ironworks, Venus Magnetizer) aren't counted as steps when it
  plans to end the game or to keep it going.
- Solo and 3+ player games work, but the game clock, the endings and the tuning are built for 2 players.
- The game server doesn't undo a move that fails halfway, and then shows the menu it built before the move. The
  bot steers clear of the cases it knows (it holds back the Reds tax, and skips a Board of Directors prelude it
  can't pay for in full) and re-reads the table after any rejected move. A move that still fails halfway costs it
  whatever it had already paid.
