import {IGame} from '@/server/IGame';
import {IPlayer} from '@/server/IPlayer';
import {Phase} from '@/common/Phase';
import {PlayerId} from '@/common/Types';
import {InputResponse} from '@/common/inputs/InputResponse';
import {StrongRandom} from '@/common/utils/Random';
import {sum} from '@/common/utils/utils';
import {EndGame} from './endgame';
import {Judge, Verdict} from './judge';
import {PlanName, Playbook} from './plans';
import {Policy} from './policy';
import {Position} from './position';
import {Responder} from './Responder';
import {Snapshot} from './snapshot';
import {BotView} from './view';

/* One way to go on from a decision: an answer, and the plan the seat plays toward from there. */
export type Line = {
  /* Undefined to go on as the plan says. */
  answer?: InputResponse;
  plan: PlanName;
};

/* A decision to think through, in plain data, so that any thread can play worlds of it. */
export type Problem = {
  /* The game before the decision, or before the move the decision is a detail of. See `Snapshot.toString`. */
  before: string;
  seat: PlayerId;
  /* The seat's answers since then. */
  since: ReadonlyArray<InputResponse>;
  /* What the seat is being asked after those, in full. Undefined when the decision is not a detail. */
  prompt: string | undefined;
  /* What to compare, the bot's own choice first. */
  lines: ReadonlyArray<Line>;
  /*
   * How much the seat's standing counts at the end of each generation simulated, the current one first. None to play
   * to the end of the game.
   */
  looks: ReadonlyArray<number>;
  /* Three numbers that seed the worlds. */
  seed: ReadonlyArray<number>;
};

/* What a decision comes to in a world where the move drew other cards, so that the seat is asked something else. */
export type Incomparable = 'incomparable';

/* How every line did in one world, in VP. Undefined for one the game rejected or that wasn't played. */
export type WorldResults = ReadonlyArray<number | undefined>;

/* Several threads that play worlds at the same time. */
export type Crew = {
  /* How many worlds to give them at once. 0 when they can't take any. */
  readonly size: number;
  play(problem: Problem, world: number, live: ReadonlyArray<number>): Promise<WorldResults | Incomparable>;
};

/* Upper bound on decisions in one playout, against a simulation that never ends. */
const MAX_PLAYOUT_DECISIONS = 5000;

/* Project cards kept at either end of a simulated deck: more than a generation ever draws. */
const DECK_DEPTH = 30;

/*
 * What a sure win counts for against an even chance, in VP.
 *
 * Midway through an even game, 1 VP more adds about as much to this as it does to the margin.
 */
const WIN_WORTH = 15;

/* Plays the lines of a decision out in re-dealt worlds. */
export class Simulator {
  /* `winShare` is how much of a position's worth goes by the chance to win, 0 to 1. The rest goes by the margin. */
  constructor(private readonly playbook: Playbook, private readonly judge: Judge | undefined, private readonly winShare = 0) {}

  /* World number `number` of `problem`: the same for every line and on every thread. */
  public world(problem: Problem, number: number): Snapshot {
    const [a, b, c] = problem.seed;
    const depth = problem.looks.length === 0 ? undefined : DECK_DEPTH * problem.looks.length;
    return Snapshot.parse(problem.before).rerandomised(problem.seat, StrongRandom.newInstance([a, b, c, number]), depth);
  }

  /* Plays line `c` in `world` and returns how well it does, in VP. Undefined when the game rejects its answer. */
  public play(problem: Problem, world: Snapshot, c: number): number | undefined | Incomparable {
    const views = this.views(problem, world, c);
    if (views === undefined || views === 'incomparable') {
      return views;
    }
    const weights = problem.looks.length === 0 ? [1] : problem.looks;
    const worth = ({margin, win}: Verdict) => (1 - this.winShare) * margin + this.winShare * WIN_WORTH * (2 * win - 1);
    return views.reduce((acc, view, i) => acc + weights[i] * worth(view), 0) / sum(weights);
  }

  /*
   * Plays line `c` in `world` and returns how the seat stands after every generation, one verdict per look (the final
   * one when there are none). Undefined when the game rejects its answer.
   */
  public views(problem: Problem, world: Snapshot, c: number): ReadonlyArray<Verdict> | undefined | Incomparable {
    const sim = world.restore();
    const player = sim.getPlayerById(problem.seat);
    const {answer, plan} = problem.lines[c];
    try {
      problem.since.forEach((answer) => player.process(answer));
    } catch {
      return 'incomparable';
    }
    if (problem.prompt !== undefined && Simulator.prompt(player) !== problem.prompt) {
      return 'incomparable';
    }
    if (answer !== undefined) {
      try {
        player.process(answer);
      } catch {
        // The game rejects this answer; so would the real one.
        return undefined;
      }
    }
    const mine = new Map([[problem.seat, this.playbook.policy(plan)]]);
    const start = sim.generation;
    const lasts = problem.looks.length === 0 ? [Infinity] : problem.looks.map((_, i) => start + i);
    return lasts.map((last) => {
      Simulator.playOut(sim, this.playbook.base, (g) => g.generation > last, mine);
      return this.standing(sim, problem.seat);
    });
  }

  /* Plays all of `live` in world number `number`. */
  public playAll(problem: Problem, number: number, live: ReadonlyArray<number>): WorldResults | Incomparable {
    const run = this.playing(problem, number, live);
    let step = run.next();
    while (step.done !== true) {
      step = run.next();
    }
    return step.value;
  }

  /* Like `playAll`, one simulation at a time. */
  public* playing(problem: Problem, number: number, live: ReadonlyArray<number>): Generator<void, WorldResults | Incomparable, void> {
    const world = this.world(problem, number);
    const results: Array<number | undefined> = [];
    for (const c of live) {
      const result = this.play(problem, world, c);
      if (result === 'incomparable') {
        return result;
      }
      results[c] = result;
      yield;
    }
    return results;
  }

  /* What `player` is being asked, in full. */
  public static prompt(player: IPlayer): string {
    return JSON.stringify(player.getWaitingFor()?.toModel(player));
  }

  /*
   * Plays `game` on with `policy` in every seat but those in `others`, to its end or until `until` holds before an
   * answer.
   *
   * Throws if a seat finds no answer the game accepts, or the game does not end.
   */
  public static playOut(
    game: IGame, policy: Policy, until: (game: IGame) => boolean = () => false, others: ReadonlyMap<PlayerId, Policy> = new Map()): void {
    const owes = (p: IPlayer) => {
      const input = p.getWaitingFor();
      return input !== undefined && input.optional !== true;
    };
    let decisions = 0;
    // Same order as the arena: everyone who owes an answer, in seat order, then look again.
    while (game.phase !== Phase.END) {
      const waiting = game.players.filter(owes);
      if (waiting.length === 0) {
        throw new Error(`Simulation stalled (phase ${game.phase}, generation ${game.generation})`);
      }
      for (const player of waiting) {
        if (!owes(player)) {
          continue;
        }
        if (until(game)) {
          return;
        }
        Simulator.answer(player, others.get(player.id) ?? policy);
        decisions++;
      }
      if (decisions > MAX_PLAYOUT_DECISIONS) {
        throw new Error('Simulation ran too long');
      }
    }
  }

  /* How well `playerId` stands in `sim`. Certain when it is over, and up to the judge, if there is one, when it isn't. */
  private standing(sim: IGame, playerId: PlayerId): Verdict {
    if (sim.phase !== Phase.END && this.judge !== undefined && sim.players.length === 2) {
      return Simulator.verdict(this.judge, sim, playerId);
    }
    const margin = sim.phase === Phase.END ? Simulator.score(sim, playerId) : Simulator.estimate(sim, playerId);
    return {margin, win: (1 + Math.sign(margin)) / 2};
  }

  /*
   * What `judge` makes of an unfinished game of two, for `playerId`.
   *
   * It is asked from both seats and the difference is split, which it gets right more often than from one.
   */
  public static verdict(judge: Judge, game: IGame, playerId: PlayerId): Verdict {
    const [mine, theirs] = [game.getPlayerById(playerId), ...game.players.filter((p) => p.id !== playerId)]
      .map((p) => judge.assess(Position.of(BotView.of(p), judge.prices)));
    return {margin: (mine.margin - theirs.margin) / 2, win: (mine.win + 1 - theirs.win) / 2};
  }

  /*
   * Standing of `playerId` in an unfinished game: VP margin over the best opponent, counting for each player the VP
   * it could still gain in a last generation from what it holds, as the end-game model sees it from its own seat.
   */
  public static estimate(game: IGame, playerId: PlayerId): number {
    const outlook = (p: IPlayer) => p.getVictoryPoints().total + new EndGame(BotView.of(p)).lastGenerationGain();
    const me = game.getPlayerById(playerId);
    const mine = outlook(me);
    const theirs = game.players.filter((p) => p !== me).map(outlook);
    return theirs.length === 0 ? mine : mine - Math.max(...theirs);
  }

  /*
   * Final standing of `playerId` in a finished game: VP margin over the best opponent.
   *
   * VP ties are broken on M€ as the game does, by a term too small to outweigh one VP.
   */
  public static score(game: IGame, playerId: PlayerId): number {
    const me = game.getPlayerById(playerId);
    const mine = {vp: me.getVictoryPoints().total, mc: me.megaCredits};
    let best: {vp: number, mc: number} | undefined;
    for (const p of game.players) {
      if (p === me) {
        continue;
      }
      const theirs = {vp: p.getVictoryPoints().total, mc: p.megaCredits};
      if (best === undefined || theirs.vp > best.vp || (theirs.vp === best.vp && theirs.mc > best.mc)) {
        best = theirs;
      }
    }
    if (best === undefined) {
      return mine.vp;
    }
    return mine.vp - best.vp + (mine.mc - best.mc) / 1000;
  }

  /*
   * Gives `player` an answer from `policy` that the game accepts, asking again after any rejection.
   *
   * Throws if the game accepts none.
   */
  private static answer(player: IPlayer, policy: Policy): void {
    try {
      Responder.respond(player, policy, policy.quick?.(BotView.of(player)));
    } catch (e) {
      throw new Error(`Simulated ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
