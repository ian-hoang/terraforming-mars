/*
 * Has the position judge teach the bot what things are worth, and writes what it learned to src/server/bot/.
 *
 * The judge learned from how whole games ended. The bot's own prices are rules of thumb, but it needs them: they are
 * fast, and the lookahead plays by them. So this plays games between bots, stops along the way and asks the judge:
 *
 *   hold     How much better off is a seat with one more card in hand? For every card in the game.
 *   play     How much better off is it right after each move on its menu than right before?
 *   opening  How do seats fare that open with a random corporation, random preludes and half their cards?
 *
 * What the judge says and the bot doesn't, on average, is the lesson. The first two go to lessons.json, the last to
 * book.json.
 *
 * About cards from the expansions the judge itself has a lot to learn: it met them in few games. So every third opening
 * has some of the expansions in it and is played to the end, asking the judge along the way, to see what it missed. That
 * goes to blindspots.json.
 *
 *   npx tsx bot/teach.ts --games 400 --jobs 4
 *   npx tsx bot/teach.ts --help
 *
 * After teaching, check with bot/arena.ts on fresh seeds that the bot really plays better (`--out` writes elsewhere).
 */
import {ChildProcess, fork} from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import {CardName} from '@/common/cards/CardName';
import {CardType} from '@/common/cards/CardType';
import {DEFAULT_EXPANSIONS, Expansion} from '@/common/cards/GameModule';
import {Phase} from '@/common/Phase';
import {InputResponse} from '@/common/inputs/InputResponse';
import {SelectCardModel} from '@/common/models/PlayerInputModel';
import {SeededRandom, StrongRandom} from '@/common/utils/Random';
import {IGame} from '@/server/IGame';
import {IPlayer} from '@/server/IPlayer';
import {IProjectCard} from '@/server/cards/IProjectCard';
import {newCard} from '@/server/createCard';
import {cardInfo} from '@/server/bot/cards';
import {DEFAULT_PARAMS, Econ, Lesson, LESSON_SPAN, Params} from '@/server/bot/econ';
import {BLIND_SPAN, Judge} from '@/server/bot/judge';
import networks from '@/server/bot/judge.json';
import {Policy, SmartPolicy} from '@/server/bot/policy';
import {Position} from '@/server/bot/position';
import {Lookahead} from '@/server/bot/search';
import {Simulator} from '@/server/bot/simulator';
import {Snapshot} from '@/server/bot/snapshot';
import {mentions, titleText} from '@/server/bot/text';
import {BotView} from '@/server/bot/view';
import {Flags, newDeal} from './arena';
import {isScript} from './params';
import {ADDED_EXPANSIONS, setup} from './record';

/* Share of the cards in the game asked about at each stop for `hold`, and of the turns stopped at for `play`. */
const HOLD_SHARE = 0.35;
const PLAY_SHARE = 0.12;
/* Moves on a menu to ask about, best first. */
const PLAY_MOVES = 14;

/* How far the bot's price for a move goes in the judge's eyes: what looks 1 M€ better to one is this to the other. */
const PLAY_SCALE = 0.68;

/* M€ it takes to keep a card in the opening. */
const CARD_PRICE = 3;

/* M€ handed to a seat to see what the judge makes of money. */
const GIFT = 6;

/* Chance of each expansion to be in a game that tries openings with expansions. */
const EXPANSION_SHARE = 0.6;

/*
 * Doubt about what the judge misses: a card has to be in play in many games before much is made of it.
 *
 * It is what luck does to the end of a game over what the judge may miss about a card, squared. A corporation or prelude
 * is there from the start and may do anything, and most project cards do what others do.
 */
const PICK_DOUBT = 200;
const CARD_DOUBT = 1500;

/* Fewest opinions on a thing for a lesson about it. */
const FEWEST = 25;

/*
 * One thing the judge was asked about: its name, the generations left, how much better off it leaves the seat in VP,
 * and what the bot thinks of it in M€. `stop` numbers the moments the questions were asked at.
 */
type Opinion = {name: string, stop: number, left: number, gain: number, price: number};

/* What the judge makes of 1 M€, in VP, with some generations left. */
type Money = {left: number, worth: number};

/*
 * How an opening did: what one seat took (+1) and the other did (-1), the lead of the first in VP as the judge saw it,
 * whether there were expansions in the game, and the generations left.
 */
type Opening = {took: Record<string, number>, lead: number, expanded: boolean, left: number};

/*
 * What the judge missed at some moment of a game: how much more one seat won by in the end than the judge thought, in VP.
 *
 * `cards` has every card in play, by how many times `BLIND_SPAN` generations were left: + for that seat's, - for the other's.
 */
type Miss = {cards: Record<string, number>, missed: number};

/* What came of some mixture of causes: how much there was of each, by name. */
type Effect = {causes: Record<string, number>, effect: number};

/* The opening book, in M€ by name. */
type Book = Record<'corporations' | 'preludes' | 'cards', Record<string, number>>;

type Findings = {
  hold: Array<Opinion>,
  play: Array<Opinion>,
  money: Array<Money>,
  openings: Array<Opening>,
  openingMoney: Array<Money>,
  misses: Array<Miss>,
};

type Job = {worker: number, jobs: number, games: number, openings: number, seed: number, mix: number};

/* The bot's prices with no lessons about cards, to compare the judge's with. */
const OWN: Params = {...DEFAULT_PARAMS, lessons: {}};

/* Asks the judge about positions from games between bots. */
class Interview {
  public readonly findings: Findings = {hold: [], play: [], money: [], openings: [], openingMoney: [], misses: []};
  private readonly judge = Judge.standard();
  /* The judge without what this script found out before. */
  private readonly untaught = new Judge(networks);
  private readonly policy = new SmartPolicy();
  private readonly unlearned = new SmartPolicy(OWN);
  private stops = 0;

  constructor(private readonly rng: () => number) {}

  private margin(game: IGame, seat: IPlayer, judge = this.judge): number {
    return Simulator.verdict(judge, game, seat.id).margin;
  }

  /* What 1 M€ more is worth to `seat`, in VP. */
  private moneyFor(game: IGame, seat: IPlayer, base = this.margin(game, seat)): number {
    seat.megaCredits += GIFT;
    const gain = this.margin(game, seat) - base;
    seat.megaCredits -= GIFT;
    return gain / GIFT;
  }

  /* Plays one game, asking about cards in hand between generations and about moves on some turns. */
  public game(seed: number, mix: number): void {
    const {game, players} = newDeal([this.policy, this.policy], seed, setup(this.rng, mix));
    let generation = 1;
    Simulator.playOut(game, this.policy, () => {
      if (game.generation > generation) {
        generation = game.generation;
        players.forEach((p) => this.askAboutHands(game, p));
      }
      if (game.phase === Phase.ACTION && Lookahead.choice(game, game.activePlayer) === 'turn' && this.rng() < PLAY_SHARE) {
        this.askAboutMoves(game, game.activePlayer);
      }
      return false;
    });
  }

  private askAboutHands(game: IGame, seat: IPlayer): void {
    // Only the seat's own view changes with its hand.
    const own = () => this.judge.assess(Position.of(BotView.of(seat), this.judge.prices)).margin;
    const base = own();
    const econ = new Econ(BotView.of(seat), OWN);
    const left = econ.gensLeft;
    this.findings.money.push({left, worth: this.moneyFor(game, seat)});
    const stop = this.stops++;
    const hand = seat.cardsInHand;
    const unseen = [...game.projectDeck.drawPile, ...game.projectDeck.discardPile];
    for (const {name} of unseen.filter(() => this.rng() < HOLD_SHARE)) {
      const info = cardInfo(name);
      if (info === undefined || econ.requirements(info).impossible) {
        continue;
      }
      const card = newCard(name) as IProjectCard;
      seat.cardsInHand = [...hand, card];
      const gain = own() - base;
      seat.cardsInHand = hand;
      this.findings.hold.push({name, stop, left, gain, price: econ.cardPotential(name, seat.getCardCost(card))});
    }
  }

  private askAboutMoves(game: IGame, seat: IPlayer): void {
    const view = BotView.of(seat);
    const {gensLeft: left} = new Econ(view, OWN);
    const moves = this.unlearned.explain(view).filter((m) => m.label !== 'pass' && m.label !== 'end turn').slice(0, PLAY_MOVES);
    const random = StrongRandom.newInstance([this.rng() * 2 ** 32, 1, 2, 3]);
    const before = Snapshot.of(game).rerandomised(seat.id, random, 30);
    const base = this.margin(before.restore(), seat);
    const stop = this.stops++;
    for (const move of moves) {
      const sim = before.restore();
      try {
        sim.getPlayerById(seat.id).process(move.response);
      } catch {
        // The game rejects this move.
        continue;
      }
      Simulator.playOut(sim, this.policy, (s) =>
        s.phase !== Phase.ACTION || s.generation !== game.generation || s.players.some((p) => Lookahead.choice(s, p) === 'turn'));
      const gain = (sim.phase === Phase.END ? Simulator.score(sim, seat.id) : this.margin(sim, seat)) - base;
      this.findings.play.push({name: move.label, stop, left, gain, price: move.value});
    }
  }

  /* Has both seats open at random and play one generation. With `expanded`, adds some expansions and plays to the end. */
  public opening(seed: number, expanded: boolean): void {
    const took: Record<string, number> = {};
    const seats: Array<string> = [];
    const chance: Policy = {
      name: 'chance',
      respond: (view) => {
        const answers = this.policy.respond(view);
        const input = view.waitingFor;
        if (input?.type !== 'initialCards') {
          return answers;
        }
        const sign = seats.length === 0 ? 1 : -1;
        seats.push(view.thisPlayer.color);
        const responses = input.options.map((option): InputResponse => {
          const cards = this.pick(option as SelectCardModel);
          for (const name of cards) {
            took[name] = (took[name] ?? 0) + sign;
          }
          return {type: 'card', cards};
        });
        return [{type: 'initialCards', responses}, ...answers];
      },
    };
    const options = setup(this.rng, 0);
    const expansions: Record<Expansion, boolean> = {...DEFAULT_EXPANSIONS, ...options.expansions};
    if (expanded) {
      ADDED_EXPANSIONS.forEach((e) => expansions[e] = this.rng() < EXPANSION_SHARE);
    }
    const {game, players} = newDeal([chance, chance], seed, {...options, expansions});
    Simulator.playOut(game, chance, (g) => g.generation > 1);
    const first = players.find((p) => p.color === seats[0]) ?? players[0];
    const lead = this.margin(game, first, this.untaught);
    const {gensLeft: left} = new Econ(BotView.of(first), DEFAULT_PARAMS);
    this.findings.openings.push({took, lead, expanded, left});
    this.findings.openingMoney.push({left: 9, worth: this.moneyFor(game, first)});
    if (expanded) {
      this.askToTheEnd(game, first);
    }
  }

  /* Plays `game` to its end, asking the judge about `seat` after every generation, and notes what it missed. */
  private askToTheEnd(game: IGame, seat: IPlayer): void {
    const asked: Array<{cards: Record<string, number>, margin: number}> = [];
    let generation = 1;
    Simulator.playOut(game, this.policy, () => {
      if (game.generation > generation) {
        generation = game.generation;
        const span = new Econ(BotView.of(seat), DEFAULT_PARAMS).gensLeft / BLIND_SPAN;
        const cards: Record<string, number> = {};
        for (const player of game.players) {
          for (const {name} of player.tableau.asArray()) {
            cards[name] = (cards[name] ?? 0) + (player === seat ? span : -span);
          }
        }
        asked.push({cards, margin: this.margin(game, seat, this.untaught)});
      }
      return false;
    });
    const lead = Simulator.score(game, seat.id);
    asked.forEach(({cards, margin}) => this.findings.misses.push({cards, missed: lead - margin}));
  }

  /* A random corporation, random preludes, or a random half of the project cards. */
  private pick(option: SelectCardModel): Array<CardName> {
    const names = option.cards.map((c) => c.name);
    if (mentions(titleText(option.title), 'initial cards', 'project')) {
      return names.filter(() => this.rng() < 0.5).slice(0, option.max);
    }
    const picked: Array<CardName> = [];
    while (picked.length < option.max) {
      picked.push(...names.splice(Math.floor(this.rng() * names.length), 1));
    }
    return picked;
  }
}

/* Turns what the judge said into lessons. */
class Lessons {
  /* What 1 M€ is worth in VP with `left` generations to go, a straight line between averages. */
  private static exchange(money: ReadonlyArray<Money>): (left: number) => number {
    const points = [[0, 1], [1, 2], [2, 3], [3, 5], [5, 7], [7, 20]].map(([lo, hi]) => {
      const at = money.filter((m) => m.left >= lo && m.left < hi);
      return {left: average(at.map((m) => m.left)), worth: average(at.map((m) => m.worth)), count: at.length};
    }).filter((p) => p.count > 0);
    return (left) => {
      const next = points.findIndex((p) => p.left >= left);
      if (next <= 0) {
        return Math.max(0.02, points[next === 0 ? 0 : points.length - 1].worth);
      }
      const [a, b] = [points[next - 1], points[next]];
      return Math.max(0.02, a.worth + (b.worth - a.worth) * (left - a.left) / (b.left - a.left));
    };
  }

  /* Fits, for every name, a line through its `y` from late to early in the game. Few opinions make for small lessons. */
  private static lines(rows: ReadonlyArray<{name: string, left: number, y: number}>, caution: number): Map<string, {early: number, late: number, count: number}> {
    const sums = new Map<string, {n: number, x: number, y: number, xx: number, xy: number}>();
    for (const {name, left, y} of rows) {
      const s = sums.get(name) ?? {n: 0, x: 0, y: 0, xx: 0, xy: 0};
      const x = Math.min(1, left / LESSON_SPAN);
      sums.set(name, {n: s.n + 1, x: s.x + x, y: s.y + y, xx: s.xx + x * x, xy: s.xy + x * y});
    }
    return new Map([...sums].map(([name, s]) => {
      const center = s.x / s.n;
      const slope = (s.xy - s.x * s.y / s.n) / (s.xx - s.x * center + Math.max(2, caution));
      const mean = s.y / (s.n + caution);
      return [name, {early: mean + slope * (1 - center), late: mean - slope * center, count: s.n}];
    }));
  }

  /* What holding each card is worth next to the share of its own price the bot keeps. */
  public static hold(findings: Findings): Record<string, Lesson> {
    const exchange = this.exchange(findings.money);
    const rows = findings.hold.filter((o) => o.left >= 1)
      .map((o) => ({name: o.name, left: o.left, y: o.gain / exchange(o.left) - DEFAULT_PARAMS.holdTrust * o.price}));
    const lessons: Record<string, Lesson> = {};
    for (const [name, line] of this.lines(rows, 0)) {
      if (line.count >= FEWEST) {
        lessons[name] = {holdEarly: line.early, holdLate: line.late};
      }
    }
    return lessons;
  }

  /*
   * What playing each card, buying each standard project and funding each award is worth on top of the bot's price.
   *
   * The judge says how a move compares with the usual one, so only differences between the moves of one turn count.
   */
  public static play(findings: Findings): Record<string, Lesson> {
    const exchange = this.exchange(findings.money);
    const rows = findings.play.filter((o) => o.left >= 1)
      .map((o) => ({name: o.name, stop: o.stop, left: o.left, y: Math.max(-90, Math.min(90, o.gain / exchange(o.left) / PLAY_SCALE)) - o.price}));
    let lines = new Map<string, {early: number, late: number, count: number}>();
    for (let round = 0; round < 40; round++) {
      const stops = new Map<number, {sum: number, count: number}>();
      const rest = rows.map((r) => {
        const line = lines.get(r.name);
        const ahead = Math.min(1, r.left / LESSON_SPAN);
        return line === undefined ? r.y : r.y - ahead * line.early - (1 - ahead) * line.late;
      });
      rows.forEach((r, i) => {
        const s = stops.get(r.stop) ?? {sum: 0, count: 0};
        stops.set(r.stop, {sum: s.sum + rest[i], count: s.count + 1});
      });
      lines = this.lines(rows.map((r) => {
        const s = stops.get(r.stop);
        return {...r, y: s === undefined ? r.y : r.y - s.sum / s.count};
      }), 6);
    }
    const lessons: Record<string, Lesson> = {};
    for (const [label, line] of lines) {
      const name = /^(?:play|award:) (.*)$/.exec(label)?.[1];
      if (name !== undefined && line.count >= FEWEST) {
        lessons[name] = {early: line.early, late: line.late};
      }
    }
    return lessons;
  }

  /* What the judge misses about the cards in play that only games with expansions have, in VP. See `BlindSpots`. */
  public static blindSpots(findings: Findings): Record<string, number> {
    const known = new Set(findings.openings.filter((o) => !o.expanded).flatMap((o) => Object.keys(o.took)));
    const news = findings.misses.map(({cards, missed}): Effect => ({
      causes: Object.fromEntries(Object.entries(cards).filter(([name]) => !known.has(name))),
      effect: missed,
    }));
    return Object.fromEntries(this.effects(news, (name) => this.shelf(name) === 'cards' ? CARD_DOUBT : PICK_DOUBT));
  }

  /*
   * What each opening pick is worth in M€: a corporation or prelude against the average one, a card before its price.
   *
   * Goes by the openings without expansions where it can. What only expansions have comes from the openings with them, with
   * what the judge missed about it, put on the same scale by the picks that both kinds of opening have.
   */
  public static book(findings: Findings, blindSpots: Readonly<Record<string, number>>): Book {
    const money = average(findings.openingMoney.map((m) => m.worth));
    const [plain, expanded] = [false, true].map((e) => findings.openings.filter((o) => o.expanded === e))
      .map((openings) => this.effects(openings.map(({took, lead}) => ({causes: took, effect: lead})), () => 2));
    const span = average(findings.openings.filter((o) => o.expanded).map((o) => o.left)) / BLIND_SPAN;
    for (const [name, missed] of Object.entries(blindSpots)) {
      if (expanded.has(name) && this.shelf(name) !== 'cards') {
        expanded.set(name, (expanded.get(name) ?? 0) + missed * span);
      }
    }
    const book: Book = {corporations: {}, preludes: {}, cards: {}};
    for (const kind of ['corporations', 'preludes', 'cards'] as const) {
      const names = [...new Set([...plain.keys(), ...expanded.keys()])].filter((name) => this.shelf(name) === kind).sort();
      const shift = average(names.map((name) => [plain.get(name), expanded.get(name)])
        .map(([a, b]) => (a === undefined || b === undefined ? undefined : a - b))
        .filter((x) => x !== undefined));
      const worth = names.map((name) => (plain.get(name) ?? shift + (expanded.get(name) ?? 0)) / money);
      const level = kind === 'cards' ? -CARD_PRICE : average(worth);
      names.forEach((name, i) => book[kind][name] = worth[i] - level);
    }
    return book;
  }

  /* The part of the opening book that `name` goes in. */
  private static shelf(name: string): keyof Book {
    const type = cardInfo(name as CardName)?.type;
    return type === CardType.CORPORATION ? 'corporations' : type === CardType.PRELUDE ? 'preludes' : 'cards';
  }

  /*
   * What each cause does by itself, given what came of many mixtures of them.
   *
   * `doubt` is how many cases it takes to believe half of what is seen of a cause.
   */
  private static effects(cases: ReadonlyArray<Effect>, doubt: (name: string) => number): Map<string, number> {
    const names = [...new Set(cases.flatMap(({causes}) => Object.keys(causes)))];
    const index = new Map(names.map((name, i) => [name, i]));
    const size = names.length;
    const normal = names.map((name, i) => Array.from({length: size + 1}, (_, j) => (i === j ? doubt(name) : 0)));
    for (const {causes, effect} of cases) {
      const entries = Object.entries(causes).filter(([, amount]) => amount !== 0).map(([name, amount]): [number, number] => [index.get(name) ?? 0, amount]);
      for (const [i, a] of entries) {
        for (const [j, b] of entries) {
          normal[i][j] += a * b;
        }
        normal[i][size] += a * effect;
      }
    }
    const effects = solve(normal);
    return new Map(names.map((name, i) => [name, effects[i]]));
  }
}

function average(xs: ReadonlyArray<number>): number {
  return xs.length === 0 ? 0 : xs.reduce((acc, x) => acc + x, 0) / xs.length;
}

/* Solves a square system of equations, each row its factors and then its right-hand side. Overwrites `rows`. */
function solve(rows: Array<Array<number>>): Array<number> {
  const n = rows.length;
  for (let i = 0; i < n; i++) {
    let best = i;
    for (let r = i + 1; r < n; r++) {
      best = Math.abs(rows[r][i]) > Math.abs(rows[best][i]) ? r : best;
    }
    [rows[i], rows[best]] = [rows[best], rows[i]];
    for (let r = i + 1; r < n; r++) {
      const factor = rows[r][i] / rows[i][i];
      for (let c = i; factor !== 0 && c <= n; c++) {
        rows[r][c] -= factor * rows[i][c];
      }
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let i = n - 1; i >= 0; i--) {
    x[i] = (rows[i][n] - x.reduce((acc, v, c) => (c > i ? acc + v * rows[i][c] : acc), 0)) / rows[i][i];
  }
  return x;
}

/* Writes a table of rounded numbers by name, one name per line. */
function save(file: string, table: Record<string, unknown>): void {
  const rounded = (value: unknown): string => JSON.stringify(value, (_, v) => (typeof v === 'number' ? Math.round(v * 10) / 10 : v));
  const lines = Object.keys(table).sort().map((name) => `  ${JSON.stringify(name)}: ${rounded(table[name])}`);
  fs.writeFileSync(file, `{\n${lines.join(',\n')}\n}\n`);
}

const WORKER_ENV = 'BOT_TEACH_WORKER';
const BRAIN = path.join(__dirname, '..', 'src', 'server', 'bot');

function work(job: Job): void {
  const random = new SeededRandom(((job.seed + job.worker) * 0.61803398875) % 1);
  const interview = new Interview(() => random.nextInt(1 << 30) / (1 << 30));
  for (let i = job.worker; i < job.games; i += job.jobs) {
    interview.game(job.seed + i, job.mix);
  }
  for (let i = job.worker, n = 0; i < job.openings; i += job.jobs, n++) {
    interview.opening(job.seed + job.games + i, n % 3 === 2);
  }
  process.send?.(interview.findings, undefined, undefined, () => process.disconnect?.());
}

const USAGE = `Usage: npx tsx bot/teach.ts [flags]

  --games N      games to ask about cards and moves in (default 400)
  --openings N   openings to try, a third of them with expansions and played to the end (default 40000); 0 to leave the
                 opening book and the judge's blind spots alone
  --jobs K       worker processes (default 1)
  --seed S       first game's seed (default 1)
  --mix P        share of games on other boards and with other expansions (default 0.25)
  --out DIR      where to write lessons.json, book.json and blindspots.json (default src/server/bot)`;

async function main(): Promise<void> {
  if (process.argv.includes('--help')) {
    console.log(USAGE);
    return;
  }
  const flags = new Flags(process.argv.slice(2), ['games', 'openings', 'jobs', 'seed', 'mix', 'out']);
  const jobs = flags.number('jobs', 1);
  const out = path.resolve(flags.string('out', BRAIN));
  const all: Findings = {hold: [], play: [], money: [], openings: [], openingMoney: [], misses: []};
  await Promise.all(Array.from({length: jobs}, (_, worker) => new Promise<void>((resolve, reject) => {
    const job: Job = {
      worker, jobs,
      games: flags.number('games', 400),
      openings: flags.number('openings', 40000),
      seed: flags.number('seed', 1),
      mix: flags.number('mix', 0.25),
    };
    const child: ChildProcess = fork(__filename, [], {
      env: {...process.env, [WORKER_ENV]: JSON.stringify(job)},
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      serialization: 'advanced',
    });
    child.on('message', (found: Findings) => {
      // Stops are numbered per worker.
      const renumbered = found.play.map((o) => ({...o, stop: o.stop * jobs + worker}));
      for (const [mine, theirs] of [[all.hold, found.hold], [all.play, renumbered], [all.money, found.money], [all.openings, found.openings], [all.openingMoney, found.openingMoney], [all.misses, found.misses]] as Array<[Array<unknown>, Array<unknown>]>) {
        theirs.forEach((x) => mine.push(x));
      }
    });
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`Worker ${worker} exited with code ${code}`))));
  })));
  fs.mkdirSync(out, {recursive: true});
  if (all.hold.length > 0) {
    const lessons = Lessons.play(all);
    for (const [name, lesson] of Object.entries(Lessons.hold(all))) {
      lessons[name] = {...lesson, ...lessons[name]};
    }
    save(path.join(out, 'lessons.json'), lessons);
    console.log(`${all.hold.length} opinions on cards in hand, ${all.play.length} on moves: ${Object.keys(lessons).length} lessons`);
  }
  if (all.openings.length > 0) {
    const blindSpots = Lessons.blindSpots(all);
    save(path.join(out, 'blindspots.json'), blindSpots);
    save(path.join(out, 'book.json'), Lessons.book(all, blindSpots));
    console.log(`${all.openings.length} openings`);
  }
}

if (isScript('teach')) {
  const job = process.env[WORKER_ENV];
  if (job !== undefined) {
    work(JSON.parse(job));
  } else {
    void main();
  }
}
