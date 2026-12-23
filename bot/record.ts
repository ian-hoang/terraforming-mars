/*
 * Records positions from self-play games, with how each game ended, for training the position judge (bot/train.py).
 *
 * The seats play the bot's own policy with some of its picks shaken up: random openings, off-beat strategy knobs, and
 * now and then a lower-ranked move. That way a card's record shows what the card is worth, not only that the bot
 * holds it when it is winning anyway.
 *
 * With --led, a bot that looks ahead leads each game, and every generation is played on from several times without it.
 * That records the positions the judge's own advice leads to, which are the ones it will be asked about.
 *
 *   npx tsx bot/record.ts --games 20000 --jobs 4 --out local/positions
 *   npx tsx bot/record.ts --help
 */
import {ChildProcess, fork} from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import {Game} from '@/server/Game';
import {IGame} from '@/server/IGame';
import {IPlayer} from '@/server/IPlayer';
import {Player} from '@/server/Player';
import {GameOptions} from '@/server/game/GameOptions';
import {Phase} from '@/common/Phase';
import {PlayerId} from '@/common/Types';
import {CardName} from '@/common/cards/CardName';
import {BoardName} from '@/common/boards/BoardName';
import {DEFAULT_EXPANSIONS, Expansion} from '@/common/cards/GameModule';
import {InputResponse} from '@/common/inputs/InputResponse';
import {PlayerInputModel, SelectCardModel} from '@/common/models/PlayerInputModel';
import {PlayerViewModel} from '@/common/models/PlayerModel';
import {SeededRandom, StrongRandom} from '@/common/utils/Random';
import {DEFAULT_PARAMS, Knob, Params} from '@/server/bot/econ';
import {PLAN_NAMES, Playbook} from '@/server/bot/plans';
import {Policy, SmartPolicy} from '@/server/bot/policy';
import {Judge} from '@/server/bot/judge';
import {isGamePolicy, Lookahead, SearchOptions, SearchPolicy} from '@/server/bot/search';
import {Position} from '@/server/bot/position';
import {Snapshot} from '@/server/bot/snapshot';
import {Responder} from '@/server/bot/Responder';
import {BotView} from '@/server/bot/view';
import {mentions, titleText} from '@/server/bot/text';
import {Flags} from './arena';
import {isScript} from './params';

/* Every card name, in the order positions number them. */
const CARD_NAMES: ReadonlyArray<CardName> = Object.values(CardName);
const CARD_INDEX: ReadonlyMap<CardName, number> = new Map(CARD_NAMES.map((name, i) => [name, i]));

/* Chances of recording an action turn: the first of a generation, and any other. */
const FIRST_TURN = 0.5;
const ANY_TURN = 0.05;

/*
 * How often each kind of pick is shaken up.
 *
 * Openings set a game's course and cost little to vary. Everything else is varied sparingly: positions are only worth
 * what the bot's usual play makes of them, and a game full of odd moves is somebody else's game.
 */
const WANDER = {opening: 0.4, buy: 0.12, draft: 0.1, move: 0.04, space: 0.05};

/* Share of seats that play with the bot's own strategy knobs, and of seats that play toward one plan all game. */
const PLAIN = 0.55;
const PLANNED = 0.25;

/* Spread of the strategy knobs in the other seats: factors for some, offsets for others. */
const STYLE_FACTORS: Partial<Record<Knob, [number, number]>> = {
  vpEarly: [0.75, 1.4],
  vpLate: [0.9, 1.12],
  cardDraw: [0.8, 1.25],
  tagWeight: [0.4, 2],
  attackFactor: [0.8, 1.2],
  fairPrice: [0.92, 1.12],
  heatDiscount: [0.8, 1.1],
};
const STYLE_OFFSETS: Partial<Record<Knob, [number, number]>> = {
  discount: [-0.03, 0.03],
  holdValue: [-0.08, 0.05],
  clockShift: [-0.8, 1],
  buyThreshold: [-1.5, 1],
  playThreshold: [-0.7, 1],
};

/*
 * Numbers per led game, and most games that may branch off at one generation. A game's number is stored as a 32-bit
 * float, which counts exactly up to 16 million.
 */
const BRANCHING = 1000;
const MOST_BRANCHES = 20;

/* How the bot that leads a game looks ahead: quickly, since what follows its moves is what gets recorded. */
const THINKING: Partial<SearchOptions> = {
  candidates: 6,
  details: 3,
  openings: 6,
  maxSimulations: 14,
  patience: {opening: 3},
  giveUp: 0.8,
  budgetMs: Infinity,
  choices: ['turn', 'detail', 'buy', 'draft', 'opening'],
};

/* Described with the prices today's judge knows, new positions can be added to the ones it learned from. */
const PRICES: Params = Judge.standard().prices;

type Rng = () => number;

/* A policy that plays like the bot but sometimes makes a different pick. */
class Explorer implements Policy {
  public readonly name = 'explorer';
  private readonly policy: SmartPolicy;

  constructor(params: Params, private readonly rng: Rng) {
    this.policy = new SmartPolicy(params);
  }

  /* Draws strategy knobs: the bot's own most of the time, otherwise those for some plan or scattered around its own. */
  public static style(rng: Rng): Params {
    const params: Params = {...DEFAULT_PARAMS};
    const style = rng();
    if (style < PLAIN) {
      return params;
    }
    if (style < PLAIN + PLANNED) {
      return Playbook.tilted(params, PLAN_NAMES[Math.floor(rng() * PLAN_NAMES.length)]);
    }
    const between = ([lo, hi]: [number, number]) => lo + (hi - lo) * rng();
    for (const [key, range] of Object.entries(STYLE_FACTORS) as Array<[Knob, [number, number]]>) {
      params[key] *= between(range);
    }
    for (const [key, range] of Object.entries(STYLE_OFFSETS) as Array<[Knob, [number, number]]>) {
      params[key] += between(range);
    }
    return params;
  }

  public respond(view: PlayerViewModel): Array<InputResponse> {
    const answers = this.policy.respond(view);
    const input = view.waitingFor;
    if (input === undefined || answers.length === 0) {
      return answers;
    }
    const other = this.wander(input, answers);
    return other === undefined ? answers : [other, ...answers];
  }

  private wander(input: PlayerInputModel, answers: ReadonlyArray<InputResponse>): InputResponse | undefined {
    const rng = this.rng;
    const title = titleText(input.title);
    switch (input.type) {
    case 'initialCards': {
      const first = answers[0];
      if (first.type !== 'initialCards') {
        return undefined;
      }
      const responses = input.options.map((opt, i): InputResponse => {
        const answer = first.responses[i];
        if (opt.type !== 'card' || answer.type !== 'card' || rng() >= WANDER.opening) {
          return answer;
        }
        return mentions(titleText(opt.title), 'project', 'initial cards') ?
          this.flip(opt, answer.cards) :
          {type: 'card', cards: this.sample(opt.cards.map((c) => c.name), opt.max)};
      });
      return {type: 'initialCards', responses};
    }
    case 'card':
      if (mentions(title, 'to buy') && answers[0].type === 'card' && rng() < WANDER.buy) {
        return this.flip(input, answers[0].cards);
      }
      if (mentions(title, 'keep and pass') && rng() < WANDER.draft) {
        return {type: 'card', cards: this.sample(input.cards.map((c) => c.name), input.min)};
      }
      return undefined;
    case 'or':
      // The answers are ranked, so nearby ones are plausible moves. Now and then any legal move will do.
      if (rng() < WANDER.move) {
        const reach = rng() < 0.1 ? answers.length : Math.min(5, answers.length);
        return answers[Math.floor(rng() * reach)];
      }
      return undefined;
    case 'space':
      return rng() < WANDER.space ? answers[Math.floor(rng() * Math.min(5, answers.length))] : undefined;
    default:
      return undefined;
    }
  }

  /* Changes a pick of cards by flipping some of them in or out. */
  private flip(input: SelectCardModel, chosen: ReadonlyArray<CardName>): InputResponse {
    const cards = input.cards.map((c) => c.name).filter((name) => chosen.includes(name) !== (this.rng() < 0.3));
    return {type: 'card', cards: cards.slice(0, input.max)};
  }

  private sample<T>(items: ReadonlyArray<T>, count: number): Array<T> {
    const rest = [...items];
    const picked: Array<T> = [];
    while (picked.length < count && rest.length > 0) {
      picked.push(...rest.splice(Math.floor(this.rng() * rest.length), 1));
    }
    return picked;
  }
}

/* Appends positions to the files of one worker, all of them plain little-endian arrays. */
export class Recorder {
  private readonly numbers: number;
  private readonly cards: number;
  private readonly rows: number;
  private names: ReadonlyArray<string> | undefined;

  /* `branching` is how many numbers in a row belong to games that branched off the same one. */
  constructor(private readonly dir: string, worker: string, private readonly branching = 1) {
    fs.mkdirSync(dir, {recursive: true});
    const open = (kind: string) => fs.openSync(path.join(dir, `${worker}.${kind}`), 'w');
    this.numbers = open('numbers.f32');
    this.cards = open('cards.u16');
    this.rows = open('rows.f32');
  }

  /*
   * Writes the positions of one finished game. Each row is: cards mine, cards theirs, cards in hand, final margin, 1
   * for a win (0.5 for a tie), final generation, game, seat.
   */
  public write(positions: ReadonlyArray<Seen>, number: number, players: ReadonlyArray<IPlayer>): void {
    const vp = players.map((p) => p.getVictoryPoints().total);
    const ranks = players.map((p, i) => vp[i] + p.megaCredits / 1000);
    const generation = players[0].game.generation;
    const rows: Array<number> = [];
    const cards: Array<number> = [];
    const numbers: Array<number> = [];
    for (const {position, seat} of positions) {
      if (this.names === undefined) {
        this.names = position.names;
        fs.writeFileSync(path.join(this.dir, 'meta.json'), JSON.stringify({numbers: this.names, cards: CARD_NAMES, prices: PRICES, branching: this.branching}));
      }
      numbers.push(...position.numbers);
      for (const list of [position.mine, position.theirs, position.hand]) {
        cards.push(...list.map((name) => CARD_INDEX.get(name) ?? 0));
      }
      const win = ranks[seat] > ranks[1 - seat] ? 1 : ranks[seat] === ranks[1 - seat] ? 0.5 : 0;
      rows.push(position.mine.length, position.theirs.length, position.hand.length, vp[seat] - vp[1 - seat], win, generation, number, seat);
    }
    fs.writeSync(this.numbers, new Uint8Array(Float32Array.from(numbers).buffer));
    fs.writeSync(this.cards, new Uint8Array(Uint16Array.from(cards).buffer));
    fs.writeSync(this.rows, new Uint8Array(Float32Array.from(rows).buffer));
  }
}

/* A position as one seat saw it. */
type Seen = {position: Position, seat: number};

/*
 * Watches a game of two and picks the moments to record: the end of every generation, before anyone has seen the new
 * cards, and some action turns. Both seats' views are taken every time.
 */
export class Watcher {
  public readonly seen: Array<Seen> = [];
  private recordedGeneration = 1;
  private actedGeneration = 0;

  constructor(private readonly game: IGame, private readonly rng: Rng) {}

  /* Call before every answer `player` gives. */
  public look(player: IPlayer): void {
    const game = this.game;
    if (game.generation > this.recordedGeneration) {
      this.recordedGeneration = game.generation;
      this.record();
    } else if (game.phase === Phase.ACTION && game.deferredActions.length === 0 && mentions(titleText(player.getWaitingFor()?.title), 'take your')) {
      const first = this.actedGeneration < game.generation;
      this.actedGeneration = game.generation;
      if (this.rng() < (first ? (game.generation === 1 ? 1 : FIRST_TURN) : ANY_TURN)) {
        this.record();
      }
    }
  }

  private record(): void {
    this.game.players.forEach((p, seat) => {
      this.seen.push({position: Position.of(BotView.of(p), PRICES), seat});
    });
  }
}

/* The expansions a game may have on top of the play-vs-bot screen's default. */
export const ADDED_EXPANSIONS: ReadonlyArray<Expansion> = ['prelude2', 'venus', 'colonies', 'turmoil', 'promo'];

/* The setup of game `seed`: mostly the play-vs-bot screen's default, sometimes another board or more expansions. */
export function setup(rng: Rng, mix: number): Partial<GameOptions> {
  const expansions: Partial<Record<Expansion, boolean>> = {...DEFAULT_EXPANSIONS, corpera: true, prelude: true};
  let boardName = BoardName.THARSIS;
  let draftVariant = true;
  if (rng() < mix) {
    boardName = [BoardName.THARSIS, BoardName.HELLAS, BoardName.ELYSIUM][Math.floor(rng() * 3)];
    draftVariant = rng() < 0.8;
    for (const e of ADDED_EXPANSIONS) {
      expansions[e] = rng() < 0.35;
    }
    expansions.prelude = rng() < 0.85;
  }
  return {expansions: {...DEFAULT_EXPANSIONS, ...expansions}, boardName, draftVariant};
}

function owes(player: IPlayer): boolean {
  const input = player.getWaitingFor();
  return input !== undefined && input.optional !== true;
}

/* A source of chance for game `seed`. */
function chance(seed: number): Rng {
  const random = new SeededRandom((Math.imul(seed, 0x9e3779b1) >>> 0) / 4294967296);
  return () => random.nextInt(1 << 30) / (1 << 30);
}

function deal(seed: number, rng: Rng, mix: number): Game {
  const players = [0, 1].map((i) => new Player(`seat${i}`, i === 0 ? 'red' : 'blue', false, 0, `prec${i}x${seed}` as PlayerId));
  const game = Game.newInstance(`grec${seed}`, players, players[0].id, `srec${seed}`, setup(rng, mix), new SeededRandom(rng()));
  // Nothing about these games is worth saving, and a saved game stays in memory.
  game.simulation = true;
  return game;
}

/* Plays `game` to its end, a policy per seat. Calls `look` before every answer. Throws if a seat gets stuck. */
function playToEnd(game: IGame, policies: ReadonlyArray<Policy>, look: (player: IPlayer) => void): void {
  const players = game.players;
  let decisions = 0;
  while (game.phase !== Phase.END) {
    const waiting = players.filter(owes);
    if (waiting.length === 0) {
      throw new Error(`Nobody can move (phase ${game.phase}, generation ${game.generation})`);
    }
    for (const player of waiting) {
      if (!owes(player)) {
        continue;
      }
      look(player);
      const policy = policies[players.indexOf(player)];
      Responder.respond(player, policy, isGamePolicy(policy) ? policy.respondInGame(game, player, BotView.of(player)) : undefined);
      if (++decisions > 5000) {
        throw new Error('Game ran too long');
      }
    }
  }
}

/* Plays `game` to its end and records it as game `number`. */
function playRecorded(game: IGame, number: number, rng: Rng, recorder: Recorder): void {
  const watcher = new Watcher(game, rng);
  playToEnd(game, game.players.map(() => new Explorer(Explorer.style(rng), rng)), (player) => watcher.look(player));
  recorder.write(watcher.seen, number, game.players);
}

/*
 * Plays game `seed` with a bot that looks ahead in one seat or both. From the start of every generation, records
 * `branches` games that go on from there without looking ahead, dealt again as that bot would imagine them.
 */
function playLed(seed: number, rng: Rng, recorder: Recorder, mix: number, branches: number): void {
  const game = deal(seed, rng, mix);
  const both = rng() < 0.5;
  const leader = game.players[rng() < 0.5 ? 0 : 1];
  const policies = game.players.map((p) => p === leader || both ?
    new SearchPolicy(new Lookahead(new SmartPolicy(), {...THINKING, seed}, Judge.standard())) :
    new Explorer(Explorer.style(rng), rng));
  let generation = 1;
  playToEnd(game, policies, () => {
    if (game.generation === generation) {
      return;
    }
    generation = game.generation;
    const start = Snapshot.of(game);
    for (let i = 0; i < branches; i++) {
      const random = StrongRandom.newInstance([seed, generation, i, 1]);
      playRecorded(start.rerandomised(leader.id, random).restore(), seed * BRANCHING + generation * MOST_BRANCHES + i, rng, recorder);
    }
  });
}

const WORKER_ENV = 'BOT_RECORD_WORKER';

/* `branches` is 0 for games nobody leads. */
type Job = {dir: string, worker: number, jobs: number, games: number, seed: number, mix: number, branches: number};

function work(job: Job): void {
  const recorder = new Recorder(job.dir, String(job.worker), job.branches > 0 ? BRANCHING : 1);
  let done = 0;
  let failed = 0;
  for (let i = job.worker; i < job.games; i += job.jobs) {
    try {
      const seed = job.seed + i;
      const rng = chance(seed);
      if (job.branches > 0) {
        playLed(seed, rng, recorder, job.mix, job.branches);
      } else {
        playRecorded(deal(seed, rng, job.mix), seed, rng, recorder);
      }
      done++;
    } catch (e) {
      failed++;
      console.error(`Game ${job.seed + i} left out: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (job.branches > 0 || (done + failed) % 250 === 0) {
      process.send?.({done, failed});
    }
  }
  process.send?.({done, failed});
}

const USAGE = `Usage: npx tsx bot/record.ts [flags]

  --games N    games to play (default 1000)
  --jobs K     worker processes (default 1)
  --seed S     first game's seed (default 1)
  --mix P      share of games on other boards and with other expansions (default 0.2)
  --led N      have a bot that looks ahead lead each game, and play on from every generation N times without it (up
               to ${MOST_BRANCHES}). Seeds must stay below 16000
  --out DIR    where to write (default local/positions)`;

async function main(): Promise<void> {
  if (process.argv.includes('--help')) {
    console.log(USAGE);
    return;
  }
  const flags = new Flags(process.argv.slice(2), ['games', 'jobs', 'seed', 'mix', 'led', 'out']);
  const dir = path.resolve(flags.string('out', 'local/positions'));
  const jobs = flags.number('jobs', 1);
  const games = flags.number('games', 1000);
  const branches = flags.number('led', 0, (n) => Number.isInteger(n) && n >= 0 && n <= MOST_BRANCHES);
  const started = Date.now();
  const progress = new Map<number, {done: number, failed: number}>();
  let reported = 0;
  await Promise.all(Array.from({length: jobs}, (_, worker) => new Promise<void>((resolve, reject) => {
    const job: Job = {dir, worker, jobs, games, seed: flags.number('seed', 1), mix: flags.number('mix', 0.2), branches};
    const child: ChildProcess = fork(__filename, [], {
      env: {...process.env, [WORKER_ENV]: JSON.stringify(job)},
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    child.on('message', (m: {done: number, failed: number}) => {
      progress.set(worker, m);
      const done = [...progress.values()].reduce((acc, p) => acc + p.done, 0);
      if (done >= reported + (branches > 0 ? 50 : 5000)) {
        reported = done;
        console.log(`${done} games, ${((Date.now() - started) / 1000).toFixed(0)}s`);
      }
    });
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`Worker ${worker} exited with code ${code}`))));
  })));
  const total = [...progress.values()].reduce((acc, p) => ({done: acc.done + p.done, failed: acc.failed + p.failed}), {done: 0, failed: 0});
  console.log(`Recorded ${total.done} games in ${((Date.now() - started) / 1000).toFixed(0)}s, ${total.failed} left out, to ${dir}`);
}

if (isScript('record')) {
  const job = process.env[WORKER_ENV];
  if (job !== undefined) {
    work(JSON.parse(job));
    process.disconnect?.();
  } else {
    void main();
  }
}
