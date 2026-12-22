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
import {Phase} from '@/common/Phase';
import {InputResponse} from '@/common/inputs/InputResponse';
import {SelectCardModel} from '@/common/models/PlayerInputModel';
import {SeededRandom, StrongRandom} from '@/common/utils/Random';
import {IGame} from '@/server/IGame';
import {IPlayer} from '@/server/IPlayer';
import {IProjectCard} from '@/server/cards/IProjectCard';
import {newCard} from '@/server/createCard';
import {cardInfo} from '@/server/bot/cards';
import {DEFAULT_PARAMS, Econ, Lesson, Params} from '@/server/bot/econ';
import {Judge} from '@/server/bot/judge';
import {Policy, SmartPolicy} from '@/server/bot/policy';
import {Position} from '@/server/bot/position';
import {Lookahead} from '@/server/bot/search';
import {Simulator} from '@/server/bot/simulator';
import {Snapshot} from '@/server/bot/snapshot';
import {mentions, titleText} from '@/server/bot/text';
import {BotView} from '@/server/bot/view';
import {Flags, newDeal} from './arena';
import {isScript} from './params';
import {setup} from './record';

/* Generations left from which a lesson counts as early in full, as in econ.ts. */
const LESSON_SPAN = 8;

/* Share of the cards in the game asked about at each stop for `hold`, and of the turns stopped at for `play`. */
const HOLD_SHARE = 0.35;
const PLAY_SHARE = 0.12;
/* Moves on a menu to ask about, best first. */
const PLAY_MOVES = 14;

/* How far the bot's price for a move goes in the judge's eyes: what looks 1 M€ better to one is this to the other. */
const PLAY_SCALE = 0.68;

/* M€ handed to a seat to see what the judge makes of money. */
const GIFT = 6;

/* Fewest opinions on a thing for a lesson about it. */
const FEWEST = 25;

/*
 * One thing the judge was asked about: its name, the generations left, how much better off it leaves the seat in VP,
 * and what the bot thinks of it in M€. `stop` numbers the moments the questions were asked at.
 */
type Opinion = {name: string, stop: number, left: number, gain: number, price: number};

/* What the judge makes of 1 M€, in VP, with some generations left. */
type Money = {left: number, worth: number};

/* How an opening did: what one seat took (+1) and the other did (-1), and the lead of the first in VP. */
type Opening = {took: Record<string, number>, lead: number};

type Findings = {hold: Array<Opinion>, play: Array<Opinion>, money: Array<Money>, openings: Array<Opening>, openingMoney: Array<Money>};

type Job = {worker: number, jobs: number, games: number, openings: number, seed: number, mix: number};

/* The bot's prices with no lessons about cards, to compare the judge's with. */
const OWN: Params = {...DEFAULT_PARAMS, lessons: {}};

/* Asks the judge about positions from games between bots. */
class Interview {
  public readonly findings: Findings = {hold: [], play: [], money: [], openings: [], openingMoney: []};
  private readonly judge = Judge.standard();
  private readonly policy = new SmartPolicy();
  private readonly unlearned = new SmartPolicy(OWN);
  private stops = 0;

  constructor(private readonly rng: () => number) {}

  private margin(game: IGame, seat: IPlayer): number {
    return Simulator.verdict(this.judge, game, seat.id).margin;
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

  /* Has both seats open at random and play one generation. */
  public opening(seed: number): void {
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
    const {game, players} = newDeal([chance, chance], seed, setup(this.rng, 0));
    Simulator.playOut(game, chance, (g) => g.generation > 1);
    const first = players.find((p) => p.color === seats[0]) ?? players[0];
    const lead = this.margin(game, first);
    this.findings.openings.push({took, lead});
    this.findings.openingMoney.push({left: 9, worth: this.moneyFor(game, first, lead)});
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

  /* What each opening pick is worth in M€: a corporation or prelude against the average one, a card before its price. */
  public static book(findings: Findings): Record<'corporations' | 'preludes' | 'cards', Record<string, number>> {
    const names = [...new Set(findings.openings.flatMap((o) => Object.keys(o.took)))].sort();
    const index = new Map(names.map((name, i) => [name, i]));
    const size = names.length;
    const normal = Array.from({length: size}, (_, i) => Array.from({length: size + 1}, (_, j) => (i === j ? 2 : 0)));
    for (const {took, lead} of findings.openings) {
      const entries = Object.entries(took).filter(([, sign]) => sign !== 0).map(([name, sign]): [number, number] => [index.get(name) ?? 0, sign]);
      for (const [i, a] of entries) {
        for (const [j, b] of entries) {
          normal[i][j] += a * b;
        }
        normal[i][size] += a * lead;
      }
    }
    const worth = solve(normal);
    const money = average(findings.openingMoney.map((m) => m.worth));
    const book: Record<'corporations' | 'preludes' | 'cards', Record<string, number>> = {corporations: {}, preludes: {}, cards: {}};
    names.forEach((name, i) => {
      const type = cardInfo(name)?.type;
      const kind = type === CardType.CORPORATION ? 'corporations' : type === CardType.PRELUDE ? 'preludes' : 'cards';
      book[kind][name] = worth[i] / money + (kind === 'cards' ? 3 : 0);
    });
    for (const kind of ['corporations', 'preludes'] as const) {
      const mean = average(Object.values(book[kind]));
      for (const name of Object.keys(book[kind])) {
        book[kind][name] -= mean;
      }
    }
    return book;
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
  for (let i = job.worker; i < job.openings; i += job.jobs) {
    interview.opening(job.seed + job.games + i);
  }
  process.send?.(interview.findings, undefined, undefined, () => process.disconnect?.());
}

const USAGE = `Usage: npx tsx bot/teach.ts [flags]

  --games N      games to ask about cards and moves in (default 400)
  --openings N   openings to try (default 40000); 0 to leave the opening book alone
  --jobs K       worker processes (default 1)
  --seed S       first game's seed (default 1)
  --mix P        share of games on other boards and with other expansions (default 0.25)
  --out DIR      where to write lessons.json and book.json (default src/server/bot)`;

async function main(): Promise<void> {
  if (process.argv.includes('--help')) {
    console.log(USAGE);
    return;
  }
  const flags = new Flags(process.argv.slice(2), ['games', 'openings', 'jobs', 'seed', 'mix', 'out']);
  const jobs = flags.number('jobs', 1);
  const out = path.resolve(flags.string('out', BRAIN));
  const all: Findings = {hold: [], play: [], money: [], openings: [], openingMoney: []};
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
      for (const [mine, theirs] of [[all.hold, found.hold], [all.play, renumbered], [all.money, found.money], [all.openings, found.openings], [all.openingMoney, found.openingMoney]] as Array<[Array<unknown>, Array<unknown>]>) {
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
    save(path.join(out, 'book.json'), Lessons.book(all));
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
