import {IGame} from '@/server/IGame';
import {IPlayer} from '@/server/IPlayer';
import {ICard} from '@/server/cards/ICard';
import {OrOptions} from '@/server/inputs/OrOptions';
import {SelectCard} from '@/server/inputs/SelectCard';
import {SelectInitialCards} from '@/server/inputs/SelectInitialCards';
import {CardName} from '@/common/cards/CardName';
import {Phase} from '@/common/Phase';
import {GameId, PlayerId} from '@/common/Types';
import {InputResponse} from '@/common/inputs/InputResponse';
import {PlayerViewModel} from '@/common/models/PlayerModel';
import {Contest, Prior} from './contest';
import {EndGame} from './endgame';
import {Judge} from './judge';
import {PLAN_NAMES, PLANS, PlanName, Playbook} from './plans';
import {Policy} from './policy';
import {Crew, Incomparable, Line, Problem, Simulator, WorldResults} from './simulator';
import {Snapshot} from './snapshot';
import {mentions, titleText} from './text';
import {BotView} from './view';

/*
 * The kinds of choice worth looking ahead on: an action, a detail of the action under way (where a tile goes, which
 * card gets the microbes), cards to buy, a card to draft, the opening, and what plan to follow this generation.
 */
export type Choice = 'turn' | 'detail' | 'buy' | 'draft' | 'opening' | 'plan';

/* Settings for `Lookahead`. */
export type SearchOptions = {
  /* How many of the policy's answers to compare at an action, best first. Passing is added when on offer. */
  candidates: number;
  /* How many of the policy's answers to compare for a detail, best first. */
  details: number;
  /* How many of the policy's openings to compare. The best one for every other plan is added. */
  openings: number;
  /* Most re-dealt worlds to play each candidate in. */
  worlds: number;
  /* Time allowed per decision, in ms. Worlds that would not finish in time are not started. */
  budgetMs: number;
  /* Most simulations per decision, whatever the time; 0 for no cap. */
  maxSimulations: number;
  /* Multipliers on the time and simulations for the choices that deserve more. */
  patience: Partial<Record<Choice, number>>;
  /* The choices to look ahead on. Without a judge only actions are, and only late in the game (see below). */
  choices: ReadonlyArray<Choice>;
  /* The plans to choose from at the start of every generation. The bot falls back on the first one. */
  plans: ReadonlyArray<PlanName>;
  /* Without a judge, search when at most this many global-parameter steps are left... */
  maxStepsLeft: number;
  /* ...or from this generation on. */
  minGeneration: number;
  /*
   * How much the judge's view counts at the end of each generation simulated, the current one first. A simulation plays
   * as many generations as there are weights, or to the end of the game when there are none.
   *
   * Without a judge a simulation stops at the end of the current generation at the latest. It is scored on its VP plus
   * what each player could still gain in a last generation, as the end-game model sees it from that player's seat.
   */
  looks: ReadonlyArray<number>;
  /* Standard deviations of doubt by which a candidate must trail the best to be given up on. 0 for never. */
  giveUp: number;
  /* How much of a position's worth goes by the chance to win, 0 to 1. The rest goes by the VP margin. */
  winShare: number;
  /* What to expect of the candidates before simulating them. */
  priors: Readonly<Record<Choice, Prior>>;
  /* Seeds the re-dealt worlds, so runs can be repeated. */
  seed: number;
};

export const DEFAULT_SEARCH_OPTIONS: Readonly<SearchOptions> = {
  candidates: 8,
  details: 4,
  openings: 8,
  worlds: 64,
  budgetMs: 2000,
  maxSimulations: 30,
  patience: {opening: 4, plan: 2},
  choices: ['turn', 'detail', 'buy', 'draft', 'opening', 'plan'],
  plans: PLAN_NAMES,
  maxStepsLeft: 12,
  minGeneration: 9,
  // Early looks are steady but too hopeful, late ones honest but noisy. Fitted to games played to the end.
  looks: [0.2, 0.4, 0.4],
  giveUp: 1,
  winShare: 0.25,
  // Measured on a few hundred decisions, each played out in two dozen worlds. The noise goes with `looks`: the further
  // ahead, the more there is.
  priors: {
    turn: {handicap: 1, spread: 2, noise: 2.5},
    detail: {handicap: 1, spread: 1.1, noise: 2},
    buy: {handicap: 1.5, spread: 1.5, noise: 4},
    draft: {handicap: 1, spread: 1.5, noise: 4},
    opening: {handicap: 3, spread: 3.4, noise: 4},
    // Plans are seldom far apart, and one is worth little unless the bot sticks to it.
    plan: {handicap: 1, spread: 0.7, noise: 2.6},
  },
  seed: 1,
};

/* Running totals over the decisions of one kind that a `Lookahead` searched. */
export type ChoiceStats = {
  /* Decisions searched, including ones where nothing changed. */
  searched: number;
  /* Decisions where search replaced the policy's first answer. */
  changed: number;
  simulations: number;
  /* What the changes were expected to gain, in VP. */
  gain: number;
};

/* Running totals over every decision a `Lookahead` searched. */
export type SearchStats = Omit<ChoiceStats, 'gain'> & {
  /* Searches that threw and fell back to the policy's order. */
  errors: number;
  choices: Partial<Record<Choice, ChoiceStats>>;
  /* Generations played toward each plan. */
  plans: Partial<Record<PlanName, number>>;
  totalMs: number;
  worstMs: number;
  /*
   * Replaced first answers, counted by `"<policy's move> -> <chosen move>, <n> gen left"`: each move named by its
   * action-menu option, and n the end-game clock's generations left after this one.
   */
  changes: Record<string, number>;
};

const ACTION_MENU_TITLES: ReadonlyArray<string> = ['Take your first action', 'Take your next action'];
const PASS_TITLE = 'Pass for this generation';

/* The phases in which players take turns, one move at a time. */
const TURN_PHASES: ReadonlyArray<Phase> = [Phase.PRELUDES, Phase.CEOS, Phase.ACTION];

/* An action under way: the game as it stood at the action menu, and the player's answers since. */
type Move = {readonly player: PlayerId, readonly before: Snapshot, readonly answers: Array<InputResponse>};

/* Most games, or seats, that anything is remembered about at once. */
const MAX_REMEMBERED = 1000;

/* One decision being thought through: hands out worlds to play, and takes in what came of them. */
class Trial {
  public readonly contest: Contest;
  public simulations = 0;
  public abandoned = false;
  private readonly started: number;
  private readonly worlds: number;
  private readonly budgetMs: number;
  private readonly maxSimulations: number;
  private next = 0;
  /* Simulations that are finished, and the time they took together. */
  private finished = 0;
  private spentMs = 0;

  constructor(public readonly choice: Choice, public readonly problem: Problem, options: SearchOptions, private readonly now: () => number) {
    const patience = options.patience[choice] ?? 1;
    this.contest = new Contest(problem.lines.map(() => options.priors[choice]), options.giveUp);
    this.started = now();
    this.worlds = options.worlds;
    this.budgetMs = options.budgetMs * patience;
    this.maxSimulations = options.maxSimulations * patience;
  }

  public get elapsedMs(): number {
    return this.now() - this.started;
  }

  /* The next world to play and the lines to play in it, or undefined when there's no more to learn, or no time. */
  public take(): {world: number, live: ReadonlyArray<number>} | undefined {
    const live = this.contest.live;
    if (this.abandoned || this.contest.settled || this.next >= this.worlds) {
      return undefined;
    }
    if (this.maxSimulations > 0 && this.simulations + live.length > this.maxSimulations) {
      return undefined;
    }
    const elapsed = this.elapsedMs;
    const expected = this.finished === 0 ? 0 : live.length * this.spentMs / this.finished;
    if (elapsed >= this.budgetMs || elapsed + expected > this.budgetMs) {
      return undefined;
    }
    this.simulations += live.length;
    return {world: this.next++, live};
  }

  /* Takes in the results of a world with `count` lines that took `ms` to play. */
  public give(results: WorldResults | Incomparable, count: number, ms: number): void {
    this.finished += count;
    this.spentMs += ms;
    if (results === 'incomparable') {
      this.abandoned = true;
    } else {
      this.contest.add(results);
    }
  }
}

/*
 * Lookahead for one bot brain.
 *
 * At a decision, plays each candidate answer forward in several re-dealt worlds (the same worlds for every answer, so
 * luck cancels) and moves the one that ends best to the front. Whenever nothing is clearly better, the policy's own
 * order stands.
 *
 * With a `Judge` it looks ahead from the first choice of a two-player game to its last. At the start of every
 * generation it also settles on a plan, by playing on toward each of them, and prices everything that generation with
 * the plan in mind. Without a judge, or with more players, it only looks ahead for actions late in the game.
 */
export class Lookahead {
  public readonly options: Readonly<SearchOptions>;
  public readonly stats: SearchStats = {
    searched: 0, changed: 0, errors: 0, simulations: 0, choices: {}, plans: {}, totalMs: 0, worstMs: 0, changes: {},
  };
  private decisions = 0;
  private readonly loggedGames = new Set<string>();
  private readonly playbook: Playbook;
  private readonly simulator: Simulator;
  /* The move under way in each game, by game id. */
  private readonly moves = new Map<GameId, Move>();
  /* The plan each seat follows, and the generation it was last thought over in. */
  private readonly plans = new Map<PlayerId, {plan: PlanName, generation: number}>();

  constructor(
    public readonly policy: Policy,
    options: Partial<SearchOptions> = {},
    private readonly judge?: Judge,
    private readonly now: () => number = () => performance.now(),
    private readonly crew?: Crew) {
    this.options = {...DEFAULT_SEARCH_OPTIONS, ...options};
    this.playbook = new Playbook(policy);
    this.simulator = new Simulator(this.playbook, judge, this.options.winShare);
  }

  /* Global-parameter steps left before Mars is terraformed. */
  public static stepsLeft(game: IGame): number {
    const temperature = Math.max(0, Math.ceil((game.max.temperature - game.getTemperature()) / 2));
    const oxygen = Math.max(0, game.max.oxygen - game.getOxygenLevel());
    const oceans = Math.max(0, game.max.oceans - game.board.getOceanSpaces().length);
    return temperature + oxygen + oceans;
  }

  /*
   * The kind of choice `player` faces in `game`, or undefined when it isn't one to look ahead on.
   *
   * Apart from details, only choices between moves qualify, with nothing left to resolve. A copy of the game is known
   * to play on exactly like the original there.
   */
  public static choice(game: IGame, player: IPlayer): Exclude<Choice, 'plan'> | undefined {
    const input = player.getWaitingFor();
    if (input === undefined || input.optional === true || game.gameOptions.automa === true || game.players.length < 2) {
      return undefined;
    }
    if (TURN_PHASES.includes(game.phase) && game.activePlayer === player) {
      if (Lookahead.startsMove(player)) {
        return game.deferredActions.length === 0 ? 'turn' : undefined;
      }
      return 'detail';
    }
    if (game.deferredActions.length > 0) {
      return undefined;
    }
    if (game.phase === Phase.DRAFTING && player.needsToDraft === true && input instanceof SelectCard && input.config.max === 1) {
      return 'draft';
    }
    if (game.phase === Phase.RESEARCH) {
      if (input instanceof SelectInitialCards) {
        return 'opening';
      }
      if (input instanceof SelectCard && mentions(titleText(input.title), 'to buy')) {
        return 'buy';
      }
    }
    return undefined;
  }

  /* Whether `player` is choosing its next move, rather than how to go through with one: an action or a prelude to play. */
  private static startsMove(player: IPlayer): boolean {
    const input = player.getWaitingFor();
    if (player.game.phase === Phase.PRELUDES) {
      // Some preludes offer others to play. That's a detail of playing them.
      return input instanceof SelectCard && input.cards === player.preludeCardsInHand;
    }
    return input instanceof OrOptions &&
      (ACTION_MENU_TITLES.includes(titleText(input.title)) || input.options.some((o) => mentions(titleText(o.title), 'take first action of')));
  }

  /* Whether search may reorder `player`'s pending answer in `game`. */
  public applies(game: IGame, player: IPlayer): boolean {
    const choice = Lookahead.choice(game, player);
    if (choice === undefined || !this.options.choices.includes(choice)) {
      return false;
    }
    if (choice === 'detail') {
      return this.judges(game) && this.moves.get(game.id)?.player === player.id;
    }
    if (Lookahead.canClaimMilestone(player)) {
      return false;
    }
    if (this.judges(game)) {
      return true;
    }
    return choice === 'turn' && (Lookahead.stepsLeft(game) <= this.options.maxStepsLeft || game.generation >= this.options.minGeneration);
  }

  /*
   * Whether `player` may claim a milestone as its next move.
   *
   * Search stays out of that choice and leaves the policy's order, which claims first. The opponents search imagines
   * hardly ever take a milestone, so to it waiting looks free, and real opponents take the milestone meanwhile.
   */
  private static canClaimMilestone(player: IPlayer): boolean {
    const input = player.getWaitingFor();
    return input instanceof OrOptions && input.options.some((o) => mentions(titleText(o.title), 'claim a milestone'));
  }

  /* The answer that passes for the generation, or undefined when that isn't on offer. */
  private static pass(player: IPlayer): InputResponse | undefined {
    const input = player.getWaitingFor();
    const index = input instanceof OrOptions ? input.options.findIndex((o) => titleText(o.title) === PASS_TITLE) : -1;
    return index < 0 ? undefined : {type: 'or', index, response: {type: 'option'}};
  }

  /*
   * Whether `player` should end the game this generation, by the end-game model.
   *
   * Search doesn't get to pass then, unless the policy wants to. The opponents search imagines hardly ever end the game
   * after a pass, so to it saving up for another generation looks free, and real opponents end the game meanwhile.
   */
  private static shouldPlayOn(player: IPlayer): boolean {
    return new EndGame(BotView.of(player)).shouldClose();
  }

  /* True when the judge has a say in this game. It only knows games of two. */
  private judges(game: IGame): boolean {
    return this.judge !== undefined && game.players.length === 2;
  }

  /* The plan `player` follows. */
  public plan(player: IPlayer): PlanName {
    return this.plans.get(player.id)?.plan ?? this.options.plans[0] ?? 'balanced';
  }

  /*
   * Reorders `answers`, the policy's answers for `player`'s pending input, best first.
   *
   * Returns them as the player's plan would have them when search does not apply or fails; a failure is logged once per
   * game. Expects to be asked about every input of the seat, and the first answer to be played: that is how it knows
   * the move under way.
   */
  public rank(game: IGame, player: IPlayer, answers: ReadonlyArray<InputResponse>): Array<InputResponse> {
    const thoughts = this.thoughts(game, player, answers);
    let step = thoughts.next();
    while (step.done !== true) {
      const trial = step.value;
      try {
        for (let job = trial.take(); job !== undefined; job = trial.take()) {
          const started = this.now();
          const results = this.simulator.playAll(trial.problem, job.world, job.live);
          trial.give(results, job.live.length, this.now() - started);
        }
      } catch (e) {
        this.failed(game, trial, e);
      }
      step = thoughts.next();
    }
    return step.value;
  }

  /* Like `rank`, but has the crew play the worlds, or without one lets the event loop run between simulations. */
  public async rankAsync(game: IGame, player: IPlayer, answers: ReadonlyArray<InputResponse>): Promise<Array<InputResponse>> {
    const thoughts = this.thoughts(game, player, answers);
    let step = thoughts.next();
    while (step.done !== true) {
      const trial = step.value;
      const crew = this.crew;
      const work = async () => {
        for (let job = trial.take(); job !== undefined; job = trial.take()) {
          const started = this.now();
          const results = await (crew !== undefined && crew.size > 0 ? crew.play(trial.problem, job.world, job.live) : this.playSlowly(trial.problem, job.world, job.live));
          trial.give(results, job.live.length, this.now() - started);
        }
      };
      try {
        await Promise.all(Array.from({length: Math.max(1, crew?.size ?? 1)}, work));
      } catch (e) {
        this.failed(game, trial, e);
      }
      step = thoughts.next();
    }
    return step.value;
  }

  /* Plays one world on this thread, with room for other work between simulations. */
  private async playSlowly(problem: Problem, world: number, live: ReadonlyArray<number>): Promise<WorldResults | Incomparable> {
    const run = this.simulator.playing(problem, world, live);
    let step = run.next();
    while (step.done !== true) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      step = run.next();
    }
    return step.value;
  }

  /*
   * Thinks about `player`'s pending input. Yields each trial that has to be run on the way, and returns the answers to
   * try, best first.
   */
  private* thoughts(game: IGame, player: IPlayer, answers: ReadonlyArray<InputResponse>): Generator<Trial, Array<InputResponse>, void> {
    const move = this.moveBefore(game, player);
    const applies = this.applies(game, player);
    if (this.isTimeToPlan(game, player)) {
      const trial = this.trial(game, player, 'plan', this.planLines(player));
      yield trial;
      this.adopt(game, player, trial.problem.lines[this.conclude(trial)].plan);
    }
    let ranked = this.inPlan(player, answers);
    if (applies) {
      const lines = this.lines(player, ranked);
      if (lines.length > 1) {
        const trial = this.trial(game, player, Lookahead.choice(game, player) ?? 'turn', lines, move);
        yield trial;
        ranked = this.answered(game, player, ranked, trial);
      }
    }
    this.remember(game, move, ranked[0]);
    return ranked;
  }

  /* The answers to `player`'s pending input as its plan has them, followed by those in `answers` it doesn't think of. */
  private inPlan(player: IPlayer, answers: ReadonlyArray<InputResponse>): Array<InputResponse> {
    const policy = this.playbook.policy(this.plan(player));
    if (policy === this.policy) {
      return [...answers];
    }
    const own = policy.respond(BotView.of(player));
    const known = new Set(own.map((a) => JSON.stringify(a)));
    return [...own, ...answers.filter((a) => !known.has(JSON.stringify(a)))];
  }

  // ---------- Plans ----------

  /* True at the first choice of every generation that a copy of the game can be taken at, once the opening is made. */
  private isTimeToPlan(game: IGame, player: IPlayer): boolean {
    const choice = Lookahead.choice(game, player);
    return this.judges(game) && this.options.choices.includes('plan') && this.options.plans.length > 1 &&
      (choice === 'draft' || choice === 'buy' || choice === 'turn') && this.plans.get(player.id)?.generation !== game.generation;
  }

  /* The plan the seat has, then every other one. */
  private planLines(player: IPlayer): Array<Line> {
    const now = this.plan(player);
    return [now, ...this.options.plans.filter((p) => p !== now)].map((plan) => ({plan}));
  }

  private adopt(game: IGame, player: IPlayer, plan: PlanName): void {
    if (this.plans.size >= MAX_REMEMBERED) {
      this.plans.clear();
    }
    this.plans.set(player.id, {plan, generation: game.generation});
    this.stats.plans[plan] = (this.stats.plans[plan] ?? 0) + 1;
  }

  /* What `player` is trying to do, in words. */
  public goal(player: IPlayer): string {
    return PLANS[this.plan(player)].goal;
  }

  // ---------- Moves under way ----------

  /* The move `player`'s next answer belongs to: a new one at the action menu, the one under way after that. */
  private moveBefore(game: IGame, player: IPlayer): Move | undefined {
    if (!this.judges(game) || !this.options.choices.includes('detail')) {
      return undefined;
    }
    switch (Lookahead.choice(game, player)) {
    case 'turn':
      return {player: player.id, before: Snapshot.of(game), answers: []};
    case 'detail': {
      const move = this.moves.get(game.id);
      return move?.player === player.id ? move : undefined;
    }
    default:
      return undefined;
    }
  }

  private remember(game: IGame, move: Move | undefined, answer: InputResponse | undefined): void {
    this.moves.delete(game.id);
    if (move === undefined || answer === undefined) {
      return;
    }
    if (this.moves.size >= MAX_REMEMBERED) {
      this.moves.clear();
    }
    move.answers.push(answer);
    this.moves.set(game.id, move);
  }

  // ---------- Candidates ----------

  /*
   * The lines worth comparing, the first of `answers` first.
   *
   * At an action: the first few answers, plus passing when on offer. For cards to buy: that purchase with each card on
   * offer added or left out. In a draft: every card. For the opening: the first few, plus the best for every other
   * plan. For a detail of an action: the first few.
   */
  public lines(player: IPlayer, answers: ReadonlyArray<InputResponse>): Array<Line> {
    const plan = this.plan(player);
    const lines: Array<Line> = [];
    const seen = new Set<string>();
    const add = (answer: InputResponse | undefined, plan: PlanName) => {
      const key = JSON.stringify(answer);
      if (answer !== undefined && !seen.has(key)) {
        seen.add(key);
        lines.push({answer, plan});
      }
    };
    const input = player.getWaitingFor();
    switch (Lookahead.choice(player.game, player)) {
    case 'turn': {
      const pass = Lookahead.pass(player);
      const passing = JSON.stringify(pass);
      const mayPass = JSON.stringify(answers[0]) === passing || !Lookahead.shouldPlayOn(player);
      answers.filter((a) => mayPass || JSON.stringify(a) !== passing).slice(0, this.options.candidates).forEach((a) => add(a, plan));
      if (mayPass) {
        add(pass, plan);
      }
      break;
    }
    case 'buy':
    case 'draft':
      add(answers[0], plan);
      if (input instanceof SelectCard && answers[0]?.type === 'card') {
        const cards: ReadonlyArray<ICard> = input.cards;
        const names = cards.filter((_, i) => input.config.enabled?.[i] !== false).map((c) => c.name);
        const chosen = answers[0].cards;
        for (const name of names) {
          const changed = input.config.max === 1 ? [name] : Lookahead.toggled(names, chosen, [name]);
          if (changed.length >= input.config.min && changed.length <= input.config.max) {
            add({type: 'card', cards: changed}, plan);
          }
        }
      }
      break;
    case 'opening':
      answers.slice(0, this.options.openings).forEach((a) => add(a, plan));
      if (this.options.choices.includes('plan')) {
        const view = BotView.of(player);
        for (const other of this.options.plans) {
          add(this.playbook.policy(other).respond(view)[0], other);
        }
      }
      break;
    case 'detail':
      answers.slice(0, this.options.details).forEach((a) => add(a, plan));
      break;
    }
    return lines;
  }

  /* `chosen` with each of `changes` added if it's missing and left out if it isn't, in the order of `names`. */
  private static toggled(names: ReadonlyArray<CardName>, chosen: ReadonlyArray<CardName>, changes: ReadonlyArray<CardName>): Array<CardName> {
    return names.filter((name) => chosen.includes(name) !== changes.includes(name));
  }

  /* Names `answer` by the action-menu option it picks, for `SearchStats.changes`. */
  private static describe(player: IPlayer, answer: InputResponse | undefined): string {
    const input = player.getWaitingFor();
    if (answer?.type === 'card') {
      return `${answer.cards.length} card(s)`;
    }
    if (answer?.type !== 'or' || !(input instanceof OrOptions)) {
      return answer?.type ?? 'nothing';
    }
    const option = input.options[answer.index];
    return option === undefined ? '?' : titleText(option.title).replace(/\d+/g, 'N');
  }

  // ---------- Trials ----------

  /* Sets up a comparison of `lines` at the decision `player` faces, which is a detail of `move` if that has answers. */
  private trial(game: IGame, player: IPlayer, choice: Choice, lines: ReadonlyArray<Line>, move?: Move): Trial {
    this.decisions++;
    const since = move?.answers ?? [];
    const problem: Problem = {
      before: (move?.before ?? Snapshot.of(game)).toString(),
      seat: player.id,
      since: [...since],
      prompt: since.length === 0 ? undefined : Simulator.prompt(player),
      lines,
      looks: this.judges(game) ? this.options.looks : this.options.looks.slice(0, 1),
      seed: [this.options.seed, this.decisions, game.generation],
    };
    return new Trial(choice, problem, this.options, this.now);
  }

  /* Books a finished trial. Returns the line that won, or the first when it was abandoned. */
  private conclude(trial: Trial): number {
    const chosen = trial.abandoned ? 0 : trial.contest.winner();
    const totals = this.stats.choices[trial.choice] ??= {searched: 0, changed: 0, simulations: 0, gain: 0};
    for (const stats of [this.stats, totals]) {
      stats.searched++;
      stats.simulations += trial.simulations;
      stats.changed += chosen === 0 ? 0 : 1;
    }
    totals.gain += chosen === 0 ? 0 : trial.contest.lead(chosen).mean;
    const ms = trial.elapsedMs;
    this.stats.totalMs += ms;
    this.stats.worstMs = Math.max(this.stats.worstMs, ms);
    return chosen;
  }

  /* Books the finished trial of `player`'s pending answer, and puts what it chose at the front of `answers`. */
  private answered(game: IGame, player: IPlayer, answers: ReadonlyArray<InputResponse>, trial: Trial): Array<InputResponse> {
    const chosen = this.conclude(trial);
    const {lines} = trial.problem;
    if (trial.choice === 'opening') {
      this.adopt(game, player, lines[chosen].plan);
    }
    if (chosen === 0) {
      return [...answers];
    }
    const left = new EndGame(BotView.of(player)).generationsLeft();
    const change = `${Lookahead.describe(player, lines[0].answer)} -> ${Lookahead.describe(player, lines[chosen].answer)}, ${left} gen left`;
    this.stats.changes[change] = (this.stats.changes[change] ?? 0) + 1;
    const best = [lines[chosen].answer].filter((a) => a !== undefined);
    if (trial.choice === 'buy') {
      best.unshift(...this.purchase(player, trial));
    }
    const keys = new Set(best.map((a) => JSON.stringify(a)));
    return [...best, ...answers.filter((a) => !keys.has(JSON.stringify(a)))];
  }

  /* The bot's purchase with every change made that did better than it by itself. */
  private purchase(player: IPlayer, trial: Trial): Array<InputResponse> {
    const input = player.getWaitingFor();
    const [first, ...others] = trial.problem.lines;
    if (!(input instanceof SelectCard) || first.answer?.type !== 'card') {
      return [];
    }
    const cards: ReadonlyArray<ICard> = input.cards;
    const chosen = first.answer.cards;
    const changes: Array<CardName> = [];
    others.forEach(({answer}, i) => {
      if (answer?.type === 'card' && trial.contest.lead(i + 1).mean > 0) {
        changes.push(...cards.map((c) => c.name).filter((name) => answer.cards.includes(name) !== chosen.includes(name)));
      }
    });
    const bought = Lookahead.toggled(cards.map((c) => c.name), chosen, changes);
    return bought.length < input.config.min || bought.length > input.config.max ? [] : [{type: 'card', cards: bought}];
  }

  private failed(game: IGame, trial: Trial, error: unknown): void {
    trial.abandoned = true;
    this.stats.errors++;
    if (!this.loggedGames.has(game.id)) {
      if (this.loggedGames.size >= MAX_REMEMBERED) {
        this.loggedGames.clear();
      }
      this.loggedGames.add(game.id);
      console.error(`Bot search failed in game ${game.id}; using the policy's own order`, error);
    }
  }
}

/* A policy that can also see the real game it plays in, as an in-process runner can offer. */
export type GamePolicy = Policy & {
  respondInGame(game: IGame, player: IPlayer, view: PlayerViewModel): Array<InputResponse>;
};

/* Whether `policy` wants to see the game as well as its view. */
export function isGamePolicy(policy: Policy): policy is GamePolicy {
  return 'respondInGame' in policy;
}

/* A bot that plays as its lookahead's policy, searching wherever the lookahead applies. */
export class SearchPolicy implements GamePolicy {
  constructor(public readonly lookahead: Lookahead, public readonly name = 'search') {}

  public respond(view: PlayerViewModel): Array<InputResponse> {
    return this.lookahead.policy.respond(view);
  }

  public respondInGame(game: IGame, player: IPlayer, view: PlayerViewModel): Array<InputResponse> {
    return this.lookahead.rank(game, player, this.lookahead.policy.respond(view));
  }
}
