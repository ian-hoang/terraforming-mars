/*
 * Tables where guests play the bot by typing: AI agents, or you in a terminal.
 *
 * Every deal is played twice, as in the arena: at one table the guest sits first, at the other the bot does.
 *
 *   npx tsx bot/guest.ts --games 1 --port 7001
 *   curl -s localhost:7001 -d help
 *   curl -s localhost:7001 -d "play Asteroid"
 *   npx tsx bot/guest.ts --help
 */
import {ChildProcess, fork} from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import {VictoryPointsBreakdown} from '@/common/game/VictoryPointsBreakdown';
import {InputResponse} from '@/common/inputs/InputResponse';
import {PlayerInputModel} from '@/common/models/PlayerInputModel';
import {Phase} from '@/common/Phase';
import {toName} from '@/common/utils/utils';
import {Game} from '@/server/Game';
import {GameOptions} from '@/server/game/GameOptions';
import {IPlayer} from '@/server/IPlayer';
import {GameLogs} from '@/server/routes/GameLogs';
import {Policy} from '@/server/bot/policy';
import {isGamePolicy, SearchPolicy} from '@/server/bot/search';
import {Responder} from '@/server/bot/Responder';
import {titleText} from '@/server/bot/text';
import {BotView} from '@/server/bot/view';
import {Answers} from './answers';
import {DealResult, Flags, GAME_FLAGS, makePolicy, MatchSummary, newDeal, percent, POLICY_KINDS, PolicyKind, SeatedGame, seatedGame} from './arena';
import {CardText} from './cardText';
import {Narrator} from './narrator';
import {isScript} from './params';

const RULES = `You are playing Terraforming Mars against one bot. Most victory points (VP) wins; M€ break ties.

THE GAME
- It ends after the generation in which temperature is +8°C, oxygen is 14% and all 9 oceans are placed.
- Generation 1 opens with choosing a corporation, 2 preludes and any of 10 cards for 3 M€ each. Later ones start with a
  draft: keep 1 of 4 cards and pass on the rest, three times over, and the last card comes to you by itself. Then buy any
  of your four for 3 M€ each.
- Then you take turns of 1 or 2 actions until both have passed. Who has passed is out until the next generation.
- Then everyone's energy turns into heat, and they gain M€ equal to TR plus M€ production, and their other production.
  Who goes first alternates.
- Every step you raise temperature or oxygen, and every ocean you place, is +1 TR (none once a track is full). TR is
  both income and VP. Bonus steps: 0°C also places an ocean, 8% oxygen also warms by a step, -24 and -20°C give +1 heat
  production.
- 8 plants make a greenery (raises oxygen), 8 heat a temperature step. Steel (2 M€ each) pays for building cards,
  titanium (3 M€ each) for space cards.
- Standard projects need no card: Power Plant is +1 energy production, Asteroid a temperature step, Aquifer an ocean,
  Greenery a greenery, and City a city and +1 M€ production.
- A tile next to oceans gains 2 M€ for each. A greenery has to go next to one of your own tiles if it can. A city can't
  go next to another city. Spaces kept for oceans only take oceans, unless a card says so.
- A card's requirements have to be met when you play it. "Any player" on a card means you pick who: usually the bot.
- Final VP: your TR; 5 for each milestone you claimed; 5 for each funded award you are first in, whoever funded it (a tie
  pays both of you, and second place pays nothing); 1 per greenery; for each city, 1 per greenery next to it, whoever's; and
  VP on cards.
- After the last generation you can still turn plants into greeneries. Everything else left over is worth nothing.

HOW TO PLAY
- Everything you send is a line of text. The reply is what happened since, and your next decision.
- Answer in the form the decision shows, e.g. "play Asteroid", "project Aquifer", "fund Banker", "35" for a space,
  "Mine, Trees" for cards, "EcoLine | Donation, Supplier | Trees, Bushes" where it asks for several answers at once.
- Cards are paid for automatically, titanium and steel first. To pay otherwise, name all of it: "play Comet pay 15 mc 2
  titanium".
- Send several answers at once with ; between them, e.g. "play Mine; play Trees" or "greenery 35; end". If the bot moves
  in between or one of them doesn't work, the rest is dropped and you are told. Where there is only one thing you could
  answer, it is done for you and the game goes on to the next question.
- The rest of a line after a # is a note to yourself, even past a ;. It goes into the record of the game, and the bot never
  sees it.
- "VP so far" counts the awards you lead now, so it can drop. The bot's isn't shown, as in any game. What it says for Miner
  and Thermalist is what you will have after the next production.
- To look things up, at any time and for free: state, map, card <name>, help. An empty line repeats the decision.`;

/* One answer given at a table. */
type Entry = {
  generation: number;
  side: 'guest' | 'bot';
  asked: string;
  answer: string;
  /* What the guest said after the #. */
  note?: string;
  /* What the bot was up to. */
  plan?: string;
  /* How long it took to answer, in ms. */
  ms: number;
};

/* A finished game, hidden cards and all. */
type TableRecord = {
  result: SeatedGame;
  points: Record<Entry['side'], VictoryPointsBreakdown>;
  /* VP at the end of every generation. */
  progress: Record<Entry['side'], ReadonlyArray<number>>;
  /* Things the guest typed that weren't answers, or that the game rejected. */
  mistakes: number;
  entries: ReadonlyArray<Entry>;
  log: ReadonlyArray<string>;
};

/* One game between a bot and a guest who types. */
export class Table {
  private readonly game: Game;
  private readonly guest: IPlayer;
  private readonly bot: IPlayer;
  private readonly narrator: Narrator;
  private readonly entries: Array<Entry> = [];
  private mistakes = 0;
  private fallbacks = 0;
  private askedAt = 0;

  constructor(private readonly policy: Policy, private readonly seed: number, private readonly guestFirst: boolean, options: Partial<GameOptions>, cards: CardText) {
    const guest: Policy = {name: 'guest', respond: () => []};
    const {game, players} = newDeal(guestFirst ? [guest, policy] : [policy, guest], seed, options);
    this.game = game;
    [this.guest, this.bot] = guestFirst ? players : [players[1], players[0]];
    this.narrator = new Narrator(this.guest, cards);
    this.advance();
  }

  public get over(): boolean {
    return this.game.phase === Phase.END;
  }

  /* Takes what the guest typed, and returns what to tell them. */
  public hear(text: string): string {
    const {answers, note, missed} = Answers.split(text);
    if (answers.length === 1) {
      const found = this.lookUp(answers[0]);
      if (found !== undefined) {
        return found;
      }
    }
    const told: Array<string> = [];
    for (let i = 0; i < answers.length && !this.over; i++) {
      const botMoves = this.moves('bot');
      const dropped = i + 1 < answers.length ? ` Not played: ${answers.slice(i + 1).join('; ')}.` : '';
      try {
        this.answer(answers[i], note);
      } catch (e) {
        this.mistakes++;
        told.push(`!! "${answers[i]}" didn't work: ${e instanceof Error ? e.message : String(e)}.${dropped}`);
        break;
      }
      if (this.moves('bot') > botMoves && dropped !== '') {
        told.push(`!! The bot has moved.${dropped}`);
        break;
      }
    }
    if (missed.length > 0) {
      told.push(`!! Not played, since it came after the #: ${missed.join('; ')}.`);
    }
    const decision = this.over ? this.narrator.result() : this.narrator.prompt(answers.length === 0);
    return [this.narrator.news(), ...told, decision].filter((part) => part !== '').join('\n');
  }

  /* The game for the record. Only makes sense when it's over. */
  public record(): TableRecord {
    const players = this.guestFirst ? [this.guest, this.bot] : [this.bot, this.guest];
    return {
      result: seatedGame({
        scores: players.map((p) => p.getVictoryPoints().total),
        megacredits: players.map((p) => p.megaCredits),
        generations: this.game.generation,
        fallbacks: this.fallbacks,
      }, this.seed, this.guestFirst),
      points: {guest: this.guest.getVictoryPoints(), bot: this.bot.getVictoryPoints()},
      progress: {guest: this.guest.victoryPointsByGeneration, bot: this.bot.victoryPointsByGeneration},
      mistakes: this.mistakes,
      entries: this.entries,
      log: new GameLogs().getLogsForGameEnd(this.game),
    };
  }

  private moves(side: Entry['side']): number {
    return this.entries.filter((entry) => entry.side === side).length;
  }

  /* The answer to a question about the game, or undefined when `typed` isn't one. */
  private lookUp(typed: string): string | undefined {
    const [word, ...rest] = typed.split(/\s+/);
    switch (word.toLowerCase()) {
    case 'help':
      return RULES;
    case 'state':
      return this.narrator.state();
    case 'map':
      return this.narrator.map();
    case 'card':
      return this.narrator.lookUp(rest.join(' '));
    default:
      return undefined;
    }
  }

  /* Gives the guest's answer to the game, and lets the game go on until it's the guest's turn to decide again. */
  private answer(typed: string, note: string): void {
    const view = this.narrator.view;
    const input = view.waitingFor;
    if (input === undefined) {
      throw new Error('there is nothing to decide');
    }
    const generation = this.game.generation;
    this.guest.process(new Answers(view).read(typed, input));
    this.entries.push({generation, side: 'guest', asked: titleText(input.title), answer: typed, note: note || undefined, ms: Date.now() - this.askedAt});
    this.advance();
  }

  /* Has the bot answer whatever it is asked, until the guest has something to decide or the game is over. */
  private advance(): void {
    while (!this.over) {
      if (Table.owes(this.bot)) {
        this.answerForBot();
        continue;
      }
      if (!Table.owes(this.guest)) {
        throw new Error(`Nobody can move (phase ${this.game.phase}, generation ${this.game.generation})`);
      }
      const input = this.narrator.view.waitingFor;
      const only = input === undefined ? undefined : Table.onlyAnswer(input);
      if (only === undefined) {
        this.askedAt = Date.now();
        return;
      }
      this.guest.process(only);
    }
  }

  private answerForBot(): void {
    const view = BotView.of(this.bot);
    const input = view.waitingFor;
    const generation = this.game.generation;
    const started = Date.now();
    const answers = isGamePolicy(this.policy) ? this.policy.respondInGame(this.game, this.bot, view) : this.policy.respond(view);
    const ms = Date.now() - started;
    const answer = input === undefined || answers.length === 0 ? '?' : new Answers(view).write(answers[0], input);
    if (Responder.respond(this.bot, this.policy, answers) > 0) {
      this.fallbacks++;
    }
    const plan = this.policy instanceof SearchPolicy ? this.policy.lookahead.plan(this.bot) : undefined;
    this.entries.push({generation, side: 'bot', asked: titleText(input?.title), answer, plan, ms});
  }

  /* Whether the game waits for `player`. Optional inputs (like re-picking a drafted card) don't count. */
  private static owes(player: IPlayer): boolean {
    const input = player.getWaitingFor();
    return input !== undefined && input.optional !== true;
  }

  /* The answer to `input` when there is just one, so the guest needn't be asked. */
  private static onlyAnswer(input: PlayerInputModel): InputResponse | undefined {
    switch (input.type) {
    case 'option':
      return {type: 'option'};
    case 'or': {
      const response = input.options.length === 1 ? Table.onlyAnswer(input.options[0]) : undefined;
      return response === undefined ? undefined : {type: 'or', index: 0, response};
    }
    case 'card': {
      const cards = input.cards.filter((card) => card.isDisabled !== true);
      if (Math.min(input.max, cards.length) === input.min) {
        return cards.length === input.min || input.min === 0 ? {type: 'card', cards: cards.slice(0, input.min).map(toName)} : undefined;
      }
      return undefined;
    }
    case 'space':
      return input.spaces.length === 1 ? {type: 'space', spaceId: input.spaces[0]} : undefined;
    case 'player':
      return input.players.length === 1 ? {type: 'player', player: input.players[0]} : undefined;
    case 'amount':
      return input.min === input.max ? {type: 'amount', amount: input.min} : undefined;
    default:
      return undefined;
    }
  }
}

/* What a process needs to know to run a table. */
type TableSettings = {
  bot: PolicyKind;
  seed: number;
  guestFirst: boolean;
  options: Partial<GameOptions>;
  port: number;
  /* Where the record goes: `<file>.txt` for what the guest saw and typed, and `<file>.json` for the whole game. */
  file: string;
};

type TableNews = 'ready' | SeatedGame;

const TABLE_ENV = 'BOT_GUEST_TABLE';

/* Runs a table until the process that started this one goes away. */
function serveTable({bot, seed, guestFirst, options, port, file}: TableSettings): void {
  process.on('disconnect', () => process.exit(0));
  const table = new Table(makePolicy({kind: bot}, 'bot', seed), seed, guestFirst, options, CardText.load());
  let recorded = false;
  const server = http.createServer((req, res) => {
    const chunks: Array<Buffer> = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      let reply: string;
      try {
        reply = table.hear(text);
      } catch (e) {
        reply = `The table broke down: ${e instanceof Error ? e.message : String(e)}`;
        process.send?.({seed, aFirst: guestFirst, error: reply} satisfies TableNews);
      }
      fs.appendFileSync(`${file}.txt`, `> ${text}\n${reply}\n\n`);
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end(`${reply}\n`, () => {
        if (table.over && !recorded) {
          recorded = true;
          const record = table.record();
          fs.writeFileSync(`${file}.json`, JSON.stringify(record, undefined, 1));
          process.send?.(record.result);
        }
      });
    });
  });
  server.listen(port, '127.0.0.1', () => process.send?.('ready' satisfies TableNews));
}

const USAGE = `Usage: npx tsx bot/guest.ts [flags]

  --games N        deals to play (default 1); each is played from both seats, so there are 2N tables
  --seed S         first deal's seed (default 1); the arena deals the same cards for the same seed
  --port P         port of the first table (default 7001); the others get the ports after it
  --bot KIND       ${POLICY_KINDS.join(' | ')} (default judge, the full bot)
  --out DIR        where the records of the games go (default local/guest)
  --prelude B      true | false (default true)
  --draft B        true | false (default true)
  --expansions L   extra expansions, e.g. venus,colonies,turmoil
  --board NAME     tharsis | hellas | elysium (default tharsis)

  Guests play by sending text to their table: curl -s localhost:7001 -d help
  Ends when every game is over.`;

async function main(): Promise<number> {
  if (process.argv.includes('--help')) {
    console.log(USAGE);
    return 0;
  }
  const flags = new Flags(process.argv.slice(2), ['games', 'port', 'bot', 'out', ...GAME_FLAGS.filter((flag) => flag !== 'jobs')]);
  const deals = flags.number('games', 1, (n) => Number.isInteger(n) && n > 0);
  const seed0 = flags.number('seed', 1, (n) => Number.isSafeInteger(n) && n >= 0);
  const port0 = flags.number('port', 7001, (n) => Number.isInteger(n) && n > 0 && n + 2 * deals <= 65536);
  const bot = POLICY_KINDS.find((kind) => kind === flags.string('bot', 'judge'));
  if (bot === undefined) {
    throw new Error(`--bot takes ${POLICY_KINDS.join(', ')}`);
  }
  const out = flags.string('out', 'local/guest');
  fs.mkdirSync(out, {recursive: true});

  const tables: ReadonlyArray<TableSettings> = Array.from({length: 2 * deals}, (_, i) => {
    const seed = seed0 + Math.floor(i / 2);
    const guestFirst = i % 2 === 0;
    return {bot, seed, guestFirst, options: flags.gameOptions(), port: port0 + i, file: path.join(out, `${seed}-${guestFirst ? 'first' : 'second'}`)};
  });
  console.log(`${tables.length} tables against ${bot}; ${flags.describeGame()}`);
  const processes: Array<ChildProcess> = [];
  try {
    const games = await Promise.all(tables.map((table) => new Promise<SeatedGame>((resolve, reject) => {
      const child = fork(__filename, [], {env: {...process.env, [TABLE_ENV]: JSON.stringify(table)}, stdio: ['ignore', 'ignore', 'inherit', 'ipc']});
      processes.push(child);
      const name = `deal ${table.seed}, guest ${table.guestFirst ? 'first' : 'second'}`;
      child.on('message', (news: TableNews) => {
        if (news === 'ready') {
          console.log(`${name}: http://localhost:${table.port}`);
          return;
        }
        console.log(`${name}: ${'error' in news ? news.error : `guest ${news.vpA}, bot ${news.vpB}, ${news.generations} generations`}`);
        resolve(news);
      });
      child.on('exit', (code) => reject(new Error(`The table for ${name} closed (code ${code})`)));
    })));
    const results = Array.from({length: deals}, (_, i): DealResult => ({seed: seed0 + i, games: [games[2 * i], games[2 * i + 1]]}));
    const s = new MatchSummary(results);
    const [lo, hi] = s.interval();
    console.log(`Guests won ${s.wins} of ${s.games}: ${percent(s.rate)}, 95% interval ${percent(lo)} to ${percent(hi)}`);
    console.log(`Average VP: guests ${s.vpA.toFixed(1)}, bot ${s.vpB.toFixed(1)}; guests lead by ${s.lead.mean.toFixed(1)} ± ${s.lead.error.toFixed(1)}`);
    return s.failures.length > 0 ? 1 : 0;
  } finally {
    processes.filter((child) => child.connected).forEach((child) => child.disconnect());
  }
}

if (isScript('guest')) {
  const table = process.env[TABLE_ENV];
  if (table !== undefined) {
    serveTable(JSON.parse(table));
  } else {
    main().then((code) => {
      process.exitCode = code;
    }, (e: unknown) => {
      console.error(e instanceof Error ? e.message : e);
      process.exitCode = 2;
    });
  }
}
