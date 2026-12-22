/*
 * Bot-vs-bot games, run in-process at full speed, to measure whether a strategy change actually helps.
 *
 * Every deal is played twice, once from each seat, so both bots get the same cards and the same luck.
 *
 *   npx tsx bot/arena.ts --games 100 --a smart --b baseline --jobs 3
 *   npx tsx bot/arena.ts --games 300 --a default --a-params discount=0.88 --b default --jobs 3
 *   npx tsx bot/arena.ts --help
 */
import {ChildProcess, fork} from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import {Database} from '@/server/database/Database';
import {IDatabase} from '@/server/database/IDatabase';
import {SerializedGame} from '@/server/SerializedGame';
import {globalInitialize} from '@/server/globalInitialize';
import {markAsLiveServer} from '@/server/utils/server';
import {Game} from '@/server/Game';
import {Player} from '@/server/Player';
import {GameOptions} from '@/server/game/GameOptions';
import {Phase} from '@/common/Phase';
import {Color} from '@/common/Color';
import {PlayerId} from '@/common/Types';
import {SeededRandom} from '@/common/utils/Random';
import {BoardName} from '@/common/boards/BoardName';
import {DEFAULT_EXPANSIONS, EXPANSIONS, Expansion} from '@/common/cards/GameModule';
import {Policy, RandomPolicy, SmartPolicy} from '@/server/bot/policy';
import {DEFAULT_PARAMS} from '@/server/bot/econ';
import {PLAN_NAMES, PlanName, Playbook} from '@/server/bot/plans';
import {Choice, ChoiceStats, isGamePolicy, Lookahead, SearchOptions, SearchPolicy, SearchStats} from '@/server/bot/search';
import {Judge} from '@/server/bot/judge';
import {Responder} from '@/server/bot/Responder';
import {BotView} from '@/server/bot/view';
import {SmartPolicy as BaselineSmartPolicy} from './baseline/policy';
import {DEFAULT_PARAMS as BASELINE_PARAMS} from './baseline/econ';
import {isScript, loadParams, ParamSpec, withParams} from './params';

// Games run entirely in memory; nothing is saved. Same trick the test suite uses.
const NO_DATABASE: IDatabase = {
  markFinished: () => Promise.resolve(),
  deleteGameNbrSaves: () => Promise.resolve(),
  getPlayerCount: () => Promise.resolve(0),
  getGame: () => Promise.resolve({} as SerializedGame),
  getGameId: () => Promise.resolve('g'),
  getGameVersion: () => Promise.resolve({} as SerializedGame),
  getGameIds: () => Promise.resolve([]),
  getSaveIds: () => Promise.resolve([]),
  initialize: () => Promise.resolve(),
  saveGameResults: () => {},
  saveGame: () => Promise.resolve(),
  purgeUnfinishedGames: () => Promise.resolve([]),
  compressCompletedGames: () => Promise.resolve(),
  stats: () => Promise.resolve({}),
  storeParticipants: () => Promise.resolve(),
  getParticipants: () => Promise.resolve([]),
  createSession: () => Promise.resolve(),
  deleteSession: () => Promise.resolve(),
  getSessions: () => Promise.resolve([]),
  deleteExpiredSessions: () => Promise.resolve(0),
};
Database.getInstance = () => NO_DATABASE;
// Cards carry no artwork here, as on a live server.
markAsLiveServer();
globalInitialize();

// The game cache logs a line per finished game and one at startup. Thousands of them bury the results.
const serverLog = console.log.bind(console);
console.log = (...args: Array<unknown>) => {
  const first = typeof args[0] === 'string' ? args[0] : '';
  if (/^Marking \S+ to be evicted/.test(first) || /^Preload(ing|ed)/.test(first)) {
    return;
  }
  serverLog(...args);
};

export type GameResult = {
  /* Final VP, in seat order. */
  scores: Array<number>;
  /* Final M€, in seat order. The game breaks VP ties on these. */
  megacredits: Array<number>;
  generations: number;
  fallbacks: number;
};

const COLORS: Array<Color> = ['red', 'blue', 'green', 'yellow', 'black'];

/* Scrambles a 32-bit integer; distinct inputs give distinct outputs (murmur3's finalizer). */
function mix32(x: number): number {
  let h = x >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

/* The 32-bit shuffle state for `seed`. Every integer seed from 0 to 2^32 - 1 gets its own state, so its own deal. */
function dealState(seed: number): number {
  return mix32(mix32(seed) ^ Math.imul(Math.floor(seed / 4294967296), 0x9e3779b9));
}

/* Deals game number `seed` to the given policies, in seat order. */
export function newDeal(policies: ReadonlyArray<Policy>, seed: number, options: Partial<GameOptions>): {game: Game, players: ReadonlyArray<Player>} {
  const players = policies.map((policy, i) =>
    new Player(`${policy.name}-${i}`, COLORS[i], false, 0, `pbot${i}x${seed}` as PlayerId));
  // SeededRandom starts from floor(fraction * 2^32), so this fraction starts it at exactly dealState(seed).
  const random = new SeededRandom(dealState(seed) / 4294967296);
  const game = Game.newInstance(`gbot${seed}`, players, players[0].id, `sbot${seed}`, options, random);
  // Nothing about these games is worth saving, and a saved game stays in memory.
  game.simulation = true;
  return {game, players};
}

/* Plays one full game between the given policies, in seat order. Throws if a bot gets stuck. */
export function playGame(policies: ReadonlyArray<Policy>, seed: number, options: Partial<GameOptions>): GameResult {
  const {game, players} = newDeal(policies, seed, options);
  let fallbacks = 0;
  let steps = 0;
  while (game.phase !== Phase.END) {
    // Optional inputs (like re-picking a drafted card) just mean "waiting on the others".
    const waiting = players.filter((p) => {
      const w = p.getWaitingFor();
      return w !== undefined && w.optional !== true;
    });
    if (waiting.length === 0) {
      throw new Error(`Nobody can move (phase ${game.phase}, generation ${game.generation})`);
    }
    for (const player of waiting) {
      if (player.getWaitingFor() === undefined || player.getWaitingFor()?.optional === true) {
        continue;
      }
      const policy = policies[players.indexOf(player)];
      const view = BotView.of(player);
      const firstAnswers = isGamePolicy(policy) ? policy.respondInGame(game, player, view) : policy.respond(view);
      if (Responder.respond(player, policy, firstAnswers) > 0) {
        fallbacks++;
      }
    }
    if (++steps > 5000) {
      throw new Error('Game ran too long');
    }
  }
  return {
    scores: players.map((p) => p.getVictoryPoints().total),
    megacredits: players.map((p) => p.megaCredits),
    generations: game.generation,
    fallbacks,
  };
}

export const POLICY_KINDS = ['smart', 'default', 'baseline', 'random', 'plan', 'search', 'judge'] as const;
/*
 * A kind of bot.
 *
 * smart: today's brain with DEFAULT_PARAMS, then bot/tuned-params.json if present.
 * default: today's brain with DEFAULT_PARAMS only.
 * baseline: the frozen brain in bot/baseline, with its own DEFAULT_PARAMS.
 * random: legal nonsense.
 * plan: the default brain, playing toward one plan all game.
 * search: the smart brain, looking ahead late in the game.
 * judge: the smart brain, looking ahead at every choice with the position judge.
 */
export type PolicyKind = typeof POLICY_KINDS[number];

/*
 * A bot described in plain data, so a worker process can build the same one.
 *
 * `params` overrides knobs last. `search` overrides search settings, and `judge` names a judge file to use instead of
 * the bot's own; both are only for the kinds that look ahead. `plan` is only for the plan bot.
 */
export type PolicySpec = {kind: PolicyKind, params?: ParamSpec, search?: Partial<SearchOptions>, judge?: string, plan?: PlanName};

const judges = new Map<string, Judge>();

/* The judge saved in `file`, read once per process. */
function loadJudge(file: string): Judge {
  let judge = judges.get(file);
  if (judge === undefined) {
    judge = new Judge(JSON.parse(fs.readFileSync(file, 'utf8')));
    judges.set(file, judge);
  }
  return judge;
}

/* Builds the bot `spec` describes. `seed` only matters to the random bot. */
export function makePolicy(spec: PolicySpec, label: string, seed: number): Policy {
  switch (spec.kind) {
  case 'random':
    if (spec.params !== undefined) {
      throw new Error('The random bot has no params');
    }
    return new RandomPolicy(seed);
  case 'smart':
    return new SmartPolicy(loadParams(spec.params), label);
  case 'default':
    return new SmartPolicy(withParams(DEFAULT_PARAMS, spec.params), label);
  case 'baseline':
    return new BaselineSmartPolicy(withParams(BASELINE_PARAMS, spec.params), label);
  case 'plan':
    return new SmartPolicy(Playbook.tilted(withParams(DEFAULT_PARAMS, spec.params), spec.plan ?? 'balanced'), label);
  case 'search':
    // Time is no object: results must not depend on how busy the machine is.
    return new SearchPolicy(new Lookahead(new SmartPolicy(loadParams(spec.params), label), {seed, budgetMs: Infinity, ...spec.search}), label);
  case 'judge':
    return new SearchPolicy(
      new Lookahead(new SmartPolicy(loadParams(spec.params), label), {seed, budgetMs: Infinity, ...spec.search}, loadJudge(spec.judge ?? JUDGE_FILE)),
      label);
  }
}

/* Describes `spec` for output, e.g. "default (discount=0.88)". */
export function describePolicy(spec: PolicySpec): string {
  const notes: Array<string> = [];
  if (spec.params !== undefined) {
    notes.push(typeof spec.params === 'string' ? spec.params : 'its own lessons');
  }
  if (spec.search !== undefined) {
    notes.push(JSON.stringify(spec.search));
  }
  if (spec.judge !== undefined) {
    notes.push(spec.judge);
  }
  if (spec.plan !== undefined) {
    notes.push(spec.plan);
  }
  return notes.length === 0 ? spec.kind : `${spec.kind} (${notes.join('; ')})`;
}

/* Who won one game: the game's own rule, most VP and then most M€. */
export type Outcome = 'A' | 'B' | 'tie';

/* One game of a deal, from A's point of view. */
export type SeatedGame = {
  seed: number;
  /* True when A sat first. */
  aFirst: boolean;
} & ({
  error: string;
} | {
  outcome: Outcome;
  vpA: number;
  vpB: number;
  /* True when VP was level and M€ decided the game. */
  decidedOnMegacredits: boolean;
  generations: number;
  fallbacks: number;
  /* What A's lookahead did, when A has one. */
  search?: SearchStats;
});

/* One deal, played once with A first and once with B first. */
export type DealResult = {
  seed: number;
  games: [SeatedGame, SeatedGame];
};

/* What `result` comes to for A, who sat first if `aFirst`. */
export function seatedGame(result: GameResult, seed: number, aFirst: boolean): SeatedGame {
  const [a0, b0] = aFirst ? [0, 1] : [1, 0];
  const vpA = result.scores[a0];
  const vpB = result.scores[b0];
  const mcA = result.megacredits[a0];
  const mcB = result.megacredits[b0];
  return {
    seed,
    aFirst,
    outcome: vpA !== vpB ? (vpA > vpB ? 'A' : 'B') : mcA !== mcB ? (mcA > mcB ? 'A' : 'B') : 'tie',
    vpA,
    vpB,
    decidedOnMegacredits: vpA === vpB && mcA !== mcB,
    generations: result.generations,
    fallbacks: result.fallbacks,
  };
}

function playSeated(a: PolicySpec, b: PolicySpec, seed: number, aFirst: boolean, options: Partial<GameOptions>): SeatedGame {
  // Each side keeps its own random stream whichever seat it takes.
  const state = dealState(seed);
  const policyA = makePolicy(a, 'A', mix32(state ^ 0x5bd1e995));
  const policyB = makePolicy(b, 'B', mix32(state ^ 0x1b873593));
  try {
    const result = playGame(aFirst ? [policyA, policyB] : [policyB, policyA], seed, options);
    return {...seatedGame(result, seed, aFirst), search: policyA instanceof SearchPolicy ? policyA.lookahead.stats : undefined};
  } catch (e) {
    return {seed, aFirst, error: e instanceof Error ? e.message : String(e)};
  }
}

/* Plays the deal for `seed` from both seats. Never throws: a game that fails comes back with its error. */
export function playDeal(a: PolicySpec, b: PolicySpec, seed: number, options: Partial<GameOptions>): DealResult {
  return {
    seed,
    games: [playSeated(a, b, seed, true, options), playSeated(a, b, seed, false, options)],
  };
}

const WORKER_ENV = 'BOT_ARENA_WORKER';

type DealRequest = {index: number, a: PolicySpec, b: PolicySpec, seed: number, options: Partial<GameOptions>};
type DealReply = {index: number, deal: DealResult};

/*
 * A pool of arena processes that plays deals in parallel. With one job it plays in this process.
 *
 * Results don't depend on the number of jobs: a deal's games depend only on its seed. Call `close` when done, or
 * the worker processes keep this one alive.
 */
export class ArenaPool {
  private readonly workers: Array<ChildProcess> = [];

  constructor(public readonly jobs: number) {}

  /* Plays every deal in `seeds`, A against B, and returns them in seed order. `onDeal` sees each as it finishes. */
  public playDeals(
    a: PolicySpec,
    b: PolicySpec,
    seeds: ReadonlyArray<number>,
    options: Partial<GameOptions>,
    onDeal?: (deal: DealResult) => void): Promise<Array<DealResult>> {
    // Fail here rather than once per game inside the workers.
    makePolicy(a, 'A', 1);
    makePolicy(b, 'B', 1);
    if (this.jobs <= 1) {
      const deals = seeds.map((seed) => {
        const deal = playDeal(a, b, seed, options);
        onDeal?.(deal);
        return deal;
      });
      return Promise.resolve(deals);
    }
    return this.playInWorkers(a, b, seeds, options, onDeal);
  }

  /* Stops the worker processes. */
  public close(): void {
    for (const worker of this.workers) {
      worker.kill();
    }
    this.workers.length = 0;
  }

  private startWorkers(): ReadonlyArray<ChildProcess> {
    while (this.workers.length < this.jobs) {
      // The child inherits tsx's loader through process.execArgv. Its stdout is only server chatter.
      this.workers.push(fork(__filename, [], {
        env: {...process.env, [WORKER_ENV]: '1'},
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      }));
    }
    return this.workers;
  }

  private playInWorkers(
    a: PolicySpec,
    b: PolicySpec,
    seeds: ReadonlyArray<number>,
    options: Partial<GameOptions>,
    onDeal?: (deal: DealResult) => void): Promise<Array<DealResult>> {
    const workers = this.startWorkers();
    return new Promise((resolve, reject) => {
      const deals = new Map<number, DealResult>();
      const detach: Array<() => void> = [];
      let sent = 0;
      const finish = (error?: Error) => {
        detach.forEach((f) => f());
        if (error !== undefined) {
          reject(error);
        } else {
          resolve(seeds.map((_, i) => deals.get(i)).filter((d) => d !== undefined));
        }
      };
      const sendNext = (worker: ChildProcess) => {
        if (sent < seeds.length) {
          const request: DealRequest = {index: sent, a, b, seed: seeds[sent], options};
          sent++;
          worker.send(request);
        }
      };
      for (const worker of workers) {
        const onMessage = (reply: DealReply) => {
          deals.set(reply.index, reply.deal);
          onDeal?.(reply.deal);
          if (deals.size === seeds.length) {
            finish();
          } else {
            sendNext(worker);
          }
        };
        const onExit = (code: number | null, signal: string | null) => {
          finish(new Error(`Arena worker ${worker.pid} exited (code ${code}, signal ${signal})`));
        };
        worker.on('message', onMessage);
        worker.on('exit', onExit);
        detach.push(() => {
          worker.off('message', onMessage);
          worker.off('exit', onExit);
        });
        sendNext(worker);
      }
      if (seeds.length === 0) {
        finish();
      }
    });
  }
}

/* Answers deal requests from the process that forked this one, until it hangs up. */
function serveDeals(): void {
  process.on('message', (request: DealRequest) => {
    const deal = playDeal(request.a, request.b, request.seed, request.options);
    const reply: DealReply = {index: request.index, deal};
    process.send?.(reply);
  });
  process.on('disconnect', () => process.exit(0));
}

/* The z-score that leaves (1 - `confidence`) / 2 in each tail of a standard normal. */
function zScore(confidence: number): number {
  // Abramowitz & Stegun 7.1.26 for erf (error < 1.5e-7), inverted by bisection.
  const cdf = (x: number) => {
    const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
    const poly = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
    const erf = 1 - poly * Math.exp(-x * x / 2);
    return x >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
  };
  const target = 1 - (1 - confidence) / 2;
  let lo = 0;
  let hi = 10;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (cdf(mid) < target) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return (lo + hi) / 2;
}

/* How an interval is computed. wilson: over games, as if independent. paired: over deals, from their spread. */
export type IntervalKind = 'wilson' | 'paired';

/* Where bot/train.py saves the judge the bot plays with. */
const JUDGE_FILE = path.join(__dirname, '../src/server/bot/judge.json');

/* A's results over a set of deals. Deals where any game failed are left out of every number but `failures`. */
export class MatchSummary {
  public readonly deals: number;
  public readonly games: number;
  public readonly wins: number;
  public readonly losses: number;
  public readonly ties: number;
  public readonly decidedOnMegacredits: number;
  /* Deals A won from both seats, lost from both seats, and the rest. */
  public readonly sweptByA: number;
  public readonly sweptByB: number;
  public readonly even: number;
  public readonly vpA: number;
  public readonly vpB: number;
  public readonly generations: number;
  public readonly longest: {generations: number, seed: number} | undefined;
  public readonly fallbacks: number;
  public readonly failures: ReadonlyArray<SeatedGame & {error: string}>;
  /* A's points per deal (win 1, tie 0.5, from each seat), as a fraction of 2. */
  private readonly dealScores: ReadonlyArray<number>;
  /* A's average lead per deal, in VP. */
  private readonly dealLeads: ReadonlyArray<number>;

  constructor(results: ReadonlyArray<DealResult>) {
    const failures: Array<SeatedGame & {error: string}> = [];
    const scores: Array<number> = [];
    const leads: Array<number> = [];
    let wins = 0;
    let losses = 0;
    let ties = 0;
    let onMegacredits = 0;
    let vpA = 0;
    let vpB = 0;
    let generations = 0;
    let fallbacks = 0;
    let longest: {generations: number, seed: number} | undefined;
    for (const deal of results) {
      let points = 0;
      let lead = 0;
      let failed = false;
      for (const game of deal.games) {
        if ('error' in game) {
          failures.push(game);
          failed = true;
        }
      }
      if (failed) {
        continue;
      }
      for (const game of deal.games) {
        if ('error' in game) {
          continue;
        }
        wins += game.outcome === 'A' ? 1 : 0;
        losses += game.outcome === 'B' ? 1 : 0;
        ties += game.outcome === 'tie' ? 1 : 0;
        points += game.outcome === 'A' ? 1 : game.outcome === 'tie' ? 0.5 : 0;
        onMegacredits += game.decidedOnMegacredits ? 1 : 0;
        vpA += game.vpA;
        vpB += game.vpB;
        lead += (game.vpA - game.vpB) / 2;
        generations += game.generations;
        fallbacks += game.fallbacks;
        if (longest === undefined || game.generations > longest.generations) {
          longest = {generations: game.generations, seed: game.seed};
        }
      }
      scores.push(points / 2);
      leads.push(lead);
    }
    this.deals = scores.length;
    this.games = 2 * scores.length;
    this.wins = wins;
    this.losses = losses;
    this.ties = ties;
    this.decidedOnMegacredits = onMegacredits;
    this.sweptByA = scores.filter((s) => s === 1).length;
    this.sweptByB = scores.filter((s) => s === 0).length;
    this.even = scores.length - this.sweptByA - this.sweptByB;
    this.vpA = this.games === 0 ? 0 : vpA / this.games;
    this.vpB = this.games === 0 ? 0 : vpB / this.games;
    this.generations = this.games === 0 ? 0 : generations / this.games;
    this.longest = longest;
    this.fallbacks = fallbacks;
    this.failures = failures;
    this.dealScores = scores;
    this.dealLeads = leads;
  }

  /* A's average lead in VP, and its standard error over deals. Settles a comparison sooner than counting wins. */
  public get lead(): {mean: number, error: number} {
    const n = this.dealLeads.length;
    const mean = this.dealLeads.reduce((acc, x) => acc + x, 0) / Math.max(1, n);
    const variance = this.dealLeads.reduce((acc, x) => acc + (x - mean) ** 2, 0) / Math.max(1, n - 1);
    return {mean, error: Math.sqrt(variance / Math.max(1, n))};
  }

  /* A's share of the points, ties counting half. 0.5 when nothing finished. */
  public get rate(): number {
    return this.games === 0 ? 0.5 : (this.wins + this.ties / 2) / this.games;
  }

  /* The `confidence` interval around `rate`, as [low, high]. */
  public interval(confidence = 0.95, kind: IntervalKind = 'wilson'): [number, number] {
    if (this.games === 0) {
      return [0, 1];
    }
    const z = zScore(confidence);
    if (kind === 'paired') {
      const n = this.dealScores.length;
      const mean = this.rate;
      const variance = n < 2 ? 0.25 : this.dealScores.reduce((s, x) => s + (x - mean) ** 2, 0) / (n - 1);
      const half = z * Math.sqrt(variance / n);
      return [Math.max(0, mean - half), Math.min(1, mean + half)];
    }
    const n = this.games;
    const p = this.rate;
    const denominator = 1 + z * z / n;
    const center = (p + z * z / (2 * n)) / denominator;
    const half = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / denominator;
    return [Math.max(0, center - half), Math.min(1, center + half)];
  }

  /* Describes a failed game in one line. */
  public static describeFailure(game: SeatedGame & {error: string}): string {
    return `seed ${game.seed}, ${game.aFirst ? 'A' : 'B'} first: ${game.error}`;
  }
}

/* The largest entries of `counts`, per game. */
function most(counts: ReadonlyMap<string, number>, games: number, top: number): string {
  return [...counts].sort((a, b) => b[1] - a[1]).slice(0, top).map(([name, n]) => `${name} ${(n / games).toFixed(1)}`).join(', ');
}

/*
 * Describes what A's lookahead did per game: a line per kind of choice, the plans it followed, and the changes of mind
 * it made most. Empty when A doesn't look ahead.
 */
function describeSearch(results: ReadonlyArray<DealResult>): ReadonlyArray<string> {
  const totals = new Map<Choice, ChoiceStats>();
  const plans = new Map<string, number>();
  const changes = new Map<string, number>();
  let games = 0;
  let ms = 0;
  let errors = 0;
  for (const game of results.flatMap((deal) => deal.games)) {
    if ('error' in game || game.search === undefined) {
      continue;
    }
    games++;
    ms += game.search.totalMs;
    errors += game.search.errors;
    for (const [choice, stats] of Object.entries(game.search.choices) as Array<[Choice, ChoiceStats]>) {
      const t = totals.get(choice) ?? {searched: 0, changed: 0, simulations: 0, gain: 0};
      totals.set(choice, {
        searched: t.searched + stats.searched,
        changed: t.changed + stats.changed,
        simulations: t.simulations + stats.simulations,
        gain: t.gain + stats.gain,
      });
    }
    for (const [plan, count] of Object.entries(game.search.plans)) {
      plans.set(plan, (plans.get(plan) ?? 0) + count);
    }
    for (const [change, count] of Object.entries(game.search.changes)) {
      const kind = change.replace(/, .* gen left$/, '');
      changes.set(kind, (changes.get(kind) ?? 0) + count);
    }
  }
  if (games === 0) {
    return [];
  }
  const per = (n: number) => (n / games).toFixed(1);
  return [
    `A's lookahead per game: ${(ms / games / 1000).toFixed(1)}s, ${per(errors)} errors`,
    ...[...totals].map(([choice, t]) =>
      `  ${choice}: ${per(t.searched)} searched, ${per(t.changed)} changed, ${per(t.simulations)} simulations, expected gain ${per(t.gain)} VP`),
    `  plans: ${most(plans, games, 12)}`,
    `  changes of mind: ${most(changes, games, 12)}`,
  ];
}

/* Formats a fraction as a percentage with one decimal. */
export function percent(x: number): string {
  return `${(100 * x).toFixed(1)}%`;
}

/* Command-line flags, `--name value` or a bare `--name` switch. Rejects flags it doesn't know. */
export class Flags {
  private readonly values = new Map<string, string>();

  constructor(argv: ReadonlyArray<string>, valueFlags: ReadonlyArray<string>, switches: ReadonlyArray<string> = []) {
    for (let i = 0; i < argv.length; i++) {
      const name = argv[i].replace(/^--/, '');
      if (!argv[i].startsWith('--') || (!valueFlags.includes(name) && !switches.includes(name))) {
        throw new Error(`Unknown argument ${argv[i]}. Try --help.`);
      }
      if (switches.includes(name)) {
        this.values.set(name, 'true');
        continue;
      }
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`--${name} needs a value`);
      }
      this.values.set(name, value);
      i++;
    }
  }

  public has(name: string): boolean {
    return this.values.has(name);
  }

  public get(name: string): string | undefined {
    return this.values.get(name);
  }

  public string(name: string, fallback: string): string {
    return this.values.get(name) ?? fallback;
  }

  public number(name: string, fallback: number, check: (n: number) => boolean = Number.isFinite): number {
    const raw = this.values.get(name);
    const value = raw === undefined ? fallback : Number(raw);
    if (!check(value)) {
      throw new Error(`--${name} ${raw} is out of range`);
    }
    return value;
  }

  public bool(name: string, fallback: boolean): boolean {
    const raw = this.values.get(name);
    if (raw === undefined) {
      return fallback;
    }
    if (raw !== 'true' && raw !== 'false') {
      throw new Error(`--${name} takes true or false`);
    }
    return raw === 'true';
  }

  /* Seat-independent game setup: --prelude, --draft, --expansions, --board. */
  public gameOptions(): Partial<GameOptions> {
    const extra: Partial<Record<Expansion, boolean>> = {};
    for (const name of (this.get('expansions') ?? '').split(',').filter((x) => x !== '')) {
      const expansion = EXPANSIONS.find((e) => e === name);
      if (expansion === undefined) {
        throw new Error(`Unknown expansion ${name}. Known: ${EXPANSIONS.join(', ')}`);
      }
      extra[expansion] = true;
    }
    const boards: Record<string, BoardName> = {tharsis: BoardName.THARSIS, hellas: BoardName.HELLAS, elysium: BoardName.ELYSIUM};
    const board = boards[this.string('board', 'tharsis')];
    if (board === undefined) {
      throw new Error(`--board takes ${Object.keys(boards).join(', ')}`);
    }
    return {
      expansions: {...DEFAULT_EXPANSIONS, corpera: true, prelude: this.bool('prelude', true), ...extra},
      draftVariant: this.bool('draft', true),
      boardName: board,
    };
  }

  /* Describes `gameOptions()` in one line. */
  public describeGame(): string {
    const options = this.gameOptions();
    const expansions = Object.entries(options.expansions ?? {}).filter(([, on]) => on).map(([name]) => name);
    return `${options.boardName}, ${expansions.join('+')}, draft ${options.draftVariant ? 'on' : 'off'}`;
  }
}

/* Flags every script that plays matches understands. */
export const GAME_FLAGS = ['seed', 'jobs', 'prelude', 'draft', 'expansions', 'board'];

const USAGE = `Usage: npx tsx bot/arena.ts [flags]

  --games N        deals to play (default 100); each is played from both seats, so 2N games
  --seed S         first deal's seed (default 1); deals use seeds S..S+N-1
  --a KIND         bot A: smart | default | baseline | random | plan | search | judge (default smart)
  --b KIND         bot B (default baseline)
  --a-params SPEC  knob overrides for A, e.g. discount=0.88,holdValue=0.8
  --b-params SPEC  knob overrides for B
  --a-lessons FILE lessons for A instead of its own, as bot/teach.ts writes them; --b-lessons for B
  --a-search JSON  search settings for A, e.g. '{"candidates":4,"maxSimulations":48}'; --b-search for B
  --a-plan NAME    the plan A plays toward if it's the plan bot; --b-plan for B
  --a-judge FILE   the judge A uses (default src/server/bot/judge.json); --b-judge for B
  --jobs K         worker processes (default 1)
  --prelude B      true | false (default true)
  --draft B        true | false (default true)
  --expansions L   extra expansions, e.g. venus,colonies,turmoil
  --board NAME     tharsis | hellas | elysium (default tharsis)

  smart = DEFAULT_PARAMS + bot/tuned-params.json if present; default = DEFAULT_PARAMS only;
  baseline = the frozen brain in bot/baseline; random = legal nonsense;
  plan = default, playing toward one plan all game;
  search = smart plus lookahead late in the game; judge = smart plus lookahead all game with the position judge.
  Exits 1 if any game failed.`;

function parsePolicy(flags: Flags, side: 'a' | 'b', fallback: PolicyKind): PolicySpec {
  const kind = POLICY_KINDS.find((k) => k === flags.string(side, fallback));
  if (kind === undefined) {
    throw new Error(`--${side} takes ${POLICY_KINDS.join(', ')}`);
  }
  const plan = PLAN_NAMES.find((p) => p === flags.get(`${side}-plan`));
  if (plan === undefined && (kind === 'plan' || flags.get(`${side}-plan`) !== undefined)) {
    throw new Error(`--${side}-plan takes ${PLAN_NAMES.join(', ')}`);
  }
  const search = flags.get(`${side}-search`);
  const lessons = flags.get(`${side}-lessons`);
  const params = flags.get(`${side}-params`);
  return {
    kind,
    params: lessons === undefined ? params : {...withParams({...DEFAULT_PARAMS}, params), lessons: JSON.parse(fs.readFileSync(lessons, 'utf8'))},
    search: search === undefined ? undefined : JSON.parse(search),
    judge: flags.get(`${side}-judge`),
    plan,
  };
}

async function main(): Promise<number> {
  if (process.argv.includes('--help')) {
    console.log(USAGE);
    return 0;
  }
  const flags = new Flags(process.argv.slice(2), ['games', 'a', 'b', 'a-params', 'b-params', 'a-search', 'b-search', 'a-judge', 'b-judge', 'a-plan', 'b-plan', 'a-lessons', 'b-lessons', ...GAME_FLAGS]);
  const deals = flags.number('games', 100, (n) => Number.isInteger(n) && n > 0);
  const seed0 = flags.number('seed', 1, (n) => Number.isSafeInteger(n) && n >= 0);
  const jobs = flags.number('jobs', 1, (n) => Number.isInteger(n) && n > 0);
  const a = parsePolicy(flags, 'a', 'smart');
  const b = parsePolicy(flags, 'b', 'baseline');
  const options = flags.gameOptions();
  const seeds = Array.from({length: deals}, (_, i) => seed0 + i);

  console.log(`A = ${describePolicy(a)}`);
  console.log(`B = ${describePolicy(b)}`);
  console.log(`${deals} deals (seeds ${seed0}..${seed0 + deals - 1}), each played with A first and with B first = ${2 * deals} games; ${flags.describeGame()}; ${jobs} job(s)`);
  const started = Date.now();
  const pool = new ArenaPool(jobs);
  let results: Array<DealResult>;
  // One character per deal, in seed order: A or B won it from both seats, = split or tied, x a game failed.
  const pending = new Map<number, string>();
  let nextSeed = seed0;
  try {
    results = await pool.playDeals(a, b, seeds, options, (deal) => {
      const [g1, g2] = deal.games;
      if ('error' in g1 || 'error' in g2) {
        pending.set(deal.seed, 'x');
      } else {
        const points = [g1, g2].reduce((s, g) => s + (g.outcome === 'A' ? 1 : g.outcome === 'tie' ? 0.5 : 0), 0);
        pending.set(deal.seed, points === 2 ? 'A' : points === 0 ? 'B' : '=');
      }
      for (let c = pending.get(nextSeed); c !== undefined; c = pending.get(nextSeed)) {
        process.stdout.write(c);
        pending.delete(nextSeed);
        nextSeed++;
      }
    });
  } finally {
    pool.close();
  }
  const secs = (Date.now() - started) / 1000;
  const s = new MatchSummary(results);
  const [lo, hi] = s.interval(0.95, 'wilson');
  const [plo, phi] = s.interval(0.95, 'paired');
  console.log('\n');
  console.log(`Finished ${s.games}/${2 * deals} games in ${secs.toFixed(1)}s (${(2 * deals / secs).toFixed(1)} games/s)`);
  if (s.games > 0) {
    console.log(`A wins ${s.wins}, B wins ${s.losses}, ties ${s.ties}` +
      (s.decidedOnMegacredits > 0 ? ` (${s.decidedOnMegacredits} VP tie(s) decided on M€)` : ''));
    console.log(`A win rate ${percent(s.rate)}, 95% interval ${percent(lo)} to ${percent(hi)} (Wilson over games; ties count half)`);
    console.log(`  paired over deals: ${percent(plo)} to ${percent(phi)}`);
    console.log(`Deals: A won both seats ${s.sweptByA}, B won both ${s.sweptByB}, split or tied ${s.even}`);
    console.log(`Average VP: A ${s.vpA.toFixed(1)}, B ${s.vpB.toFixed(1)}; A leads by ${s.lead.mean.toFixed(1)} ± ${s.lead.error.toFixed(1)}`);
    console.log(`Average length ${s.generations.toFixed(1)} generations; longest ${s.longest?.generations} (seed ${s.longest?.seed})`);
    console.log(`Fallback answers used: ${s.fallbacks}`);
    describeSearch(results).forEach((line) => console.log(line));
  }
  if (s.failures.length > 0) {
    console.log(`\n${s.failures.length} game(s) failed; their deals are left out of the numbers above:`);
    for (const f of s.failures) {
      console.log(`  ${MatchSummary.describeFailure(f)}`);
    }
    return 1;
  }
  return 0;
}

if (isScript('arena')) {
  if (process.env[WORKER_ENV] === '1') {
    serveDeals();
  } else {
    main().then((code) => {
      process.exitCode = code;
    }, (e: unknown) => {
      console.error(e instanceof Error ? e.message : e);
      process.exitCode = 2;
    });
  }
}
