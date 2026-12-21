import {Game} from '@/server/Game';
import {IGame} from '@/server/IGame';
import {IPlayer} from '@/server/IPlayer';
import {SerializedGame} from '@/server/SerializedGame';
import {SerializedDeck} from '@/server/cards/SerializedDeck';
import {OrOptions} from '@/server/inputs/OrOptions';
import {Server} from '@/server/models/ServerModel';
import {Phase} from '@/common/Phase';
import {PlayerId} from '@/common/Types';
import {InputResponse} from '@/common/inputs/InputResponse';
import {PlayerViewModel} from '@/common/models/PlayerModel';
import {Clock, Timer} from '@/common/Timer';
import {Random, StrongRandom} from '@/common/utils/Random';
import {EndGame} from './endgame';
import {Policy} from './policy';
import {Responder} from './Responder';
import {titleText} from './text';

/* A clock stuck at one moment, so a simulation's timers leave the shared `Timer` state where it was. */
class FrozenClock extends Clock {
  constructor(private readonly at: number) {
    super();
  }

  public override now(): number {
    return this.at;
  }
}

/*
 * A frozen copy of a game, from which throwaway simulations are restored.
 *
 * A snapshot holds its own copy of the state, so nothing done to a simulation reaches the real game, and nothing
 * done to the real game reaches the snapshot.
 */
export class Snapshot {
  private constructor(private readonly json: string) {}

  /* Copies `game` as it stands. The game log is left out: no rule reads it. */
  public static of(game: IGame): Snapshot {
    return new Snapshot(JSON.stringify({...game.serialize(), gameLog: []}));
  }

  /* The copied state, for tests and diagnostics. */
  public state(): SerializedGame {
    return JSON.parse(this.json);
  }

  /*
   * Copies this snapshot with everything `seat` cannot know dealt again at random.
   *
   * Opponents keep hands of the same sizes, refilled from the cards `seat` cannot see (the draw pile, the discard
   * pile and those hands). Every hidden pile is shuffled and the game's random generator gets a fresh state. The
   * hand of `seat`, and everything public, stay exactly as they are.
   */
  public rerandomised(seat: PlayerId, random: Random): Snapshot {
    const d = this.state();
    const others = d.players.filter((p) => p.id !== seat);
    Snapshot.redeal(d.projectDeck, others.map((p) => p.cardsInHand), random);
    Snapshot.redeal(d.preludeDeck, others.map((p) => p.preludeCardsInHand), random);
    Snapshot.redeal(d.ceoDeck, others.map((p) => p.ceoCardsInHand), random);
    Snapshot.shuffle(d.corporationDeck.drawPile, random);
    const events = d.turmoil?.globalEventDealer;
    if (events !== undefined) {
      Snapshot.shuffle('drawPile' in events ? events.drawPile : events.deck, random);
    }
    d.rng = {kind: 'sfc32', state: [Snapshot.word(random), Snapshot.word(random), Snapshot.word(random), Snapshot.word(random)]};
    return new Snapshot(JSON.stringify(d));
  }

  /*
   * Restores a simulation from this snapshot.
   *
   * The result is a game marked `simulation`, so it never saves or reaches the game cache. Its players' timers
   * run on a frozen clock, so playing it leaves the timer state every game shares unchanged.
   */
  public restore(): Game {
    const lastStopped = Timer.newInstance().serialize().lastStoppedAt;
    const game = Game.deserialize(JSON.parse(this.json), {simulation: true});
    const clock = new FrozenClock(lastStopped);
    for (const player of game.players) {
      player.timer = Timer.newInstance(clock);
    }
    return game;
  }

  /*
   * Pools `deck`'s draw and discard piles with `hands`, shuffles, and deals every hand and pile back its old size.
   *
   * A seat is shown how big the discard pile is, never what is in it, so its cards are as unknown as the rest.
   */
  private static redeal<N extends string>(deck: SerializedDeck<N>, hands: ReadonlyArray<Array<N>>, random: Random): void {
    const pool = [...deck.drawPile, ...deck.discardPile, ...hands.flat()];
    Snapshot.shuffle(pool, random);
    for (const hand of hands) {
      hand.splice(0, hand.length, ...pool.splice(0, hand.length));
    }
    deck.discardPile = pool.splice(0, deck.discardPile.length);
    deck.drawPile = pool;
  }

  private static shuffle<T>(list: Array<T>, random: Random): void {
    for (let i = list.length - 1; i > 0; i--) {
      const j = random.nextInt(i + 1);
      [list[i], list[j]] = [list[j], list[i]];
    }
  }

  private static word(random: Random): number {
    return random.nextInt(4294967296);
  }
}

/* Settings for `Lookahead`. */
export type SearchOptions = {
  /* How many of the policy's answers to compare, best first. Passing is added when on offer. */
  candidates: number;
  /* Most re-dealt worlds to play each candidate in. */
  worlds: number;
  /* Time allowed per decision, in ms. A simulation that would not finish in time is not started. */
  budgetMs: number;
  /* Most simulations per decision, whatever the time; 0 for no cap. */
  maxSimulations: number;
  /* Search when at most this many global-parameter steps are left... */
  maxStepsLeft: number;
  /* ...or from this generation on. */
  minGeneration: number;
  /*
   * How far each simulation plays: -1 to the end of the game, otherwise until `horizon` generations after the
   * current one are over. A game cut short is scored on its VP plus what each player could still gain in a last
   * generation, as the end-game model sees it from that player's seat.
   */
  horizon: number;
  /* How much better, in average final VP margin, a candidate must do than the policy's choice to replace it. */
  minGain: number;
  /* Standard errors, over paired worlds, by which that gain must clear zero. */
  confidence: number;
  /* Fewest fully played worlds before search may replace the policy's choice. */
  minWorlds: number;
  /* Extra score, in VP, for ending a simulation ahead (and the same taken off for ending behind). */
  winBonus: number;
  /* Seeds the re-dealt worlds, so runs can be repeated. */
  seed: number;
};

export const DEFAULT_SEARCH_OPTIONS: Readonly<SearchOptions> = {
  candidates: 3,
  worlds: 12,
  // Room for all of `maxSimulations` in a game with every expansion on.
  budgetMs: 1000,
  // About 250 ms in a standard game on a quiet machine at the default horizon, and twice that with every expansion on.
  maxSimulations: 24,
  maxStepsLeft: 12,
  minGeneration: 9,
  horizon: 0,
  minGain: 1,
  confidence: 1,
  minWorlds: 2,
  winBonus: 0,
  seed: 1,
};

/* Running totals over every decision a `Lookahead` searched. */
export type SearchStats = {
  /* Decisions searched, including ones where nothing changed. */
  searched: number;
  /* Decisions where search replaced the policy's first answer. */
  changed: number;
  /* Searches that threw and fell back to the policy's order. */
  errors: number;
  simulations: number;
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

/* Upper bound on decisions in one playout, against a simulation that never ends. */
const MAX_PLAYOUT_DECISIONS = 5000;

/*
 * Lookahead for one bot brain.
 *
 * At an action-menu decision late in the game, plays the policy's top few answers forward to the end of the game in
 * several re-dealt worlds (the same worlds for every answer, so luck cancels) and moves the one that ends best to
 * the front. Everywhere else, and whenever nothing is clearly better, the policy's own order stands.
 */
export class Lookahead {
  public readonly options: Readonly<SearchOptions>;
  public readonly stats: SearchStats = {searched: 0, changed: 0, errors: 0, simulations: 0, totalMs: 0, worstMs: 0, changes: {}};
  private decisions = 0;
  private readonly loggedGames = new Set<string>();

  constructor(
    public readonly policy: Policy,
    options: Partial<SearchOptions> = {},
    private readonly now: () => number = () => performance.now()) {
    this.options = {...DEFAULT_SEARCH_OPTIONS, ...options};
  }

  /* Global-parameter steps left before Mars is terraformed. */
  public static stepsLeft(game: IGame): number {
    const temperature = Math.max(0, Math.ceil((game.max.temperature - game.getTemperature()) / 2));
    const oxygen = Math.max(0, game.max.oxygen - game.getOxygenLevel());
    const oceans = Math.max(0, game.max.oceans - game.board.getOceanSpaces().length);
    return temperature + oxygen + oceans;
  }

  /*
   * Whether search may reorder `player`'s pending answer in `game`.
   *
   * Only the top of a turn qualifies: the action menu, with nothing left to resolve, in a game of two or more players
   * that has reached the gate in `options`. A copy of the game is known to play on exactly like the original there.
   */
  public applies(game: IGame, player: IPlayer): boolean {
    if (game.phase !== Phase.ACTION || game.activePlayer !== player || game.deferredActions.length > 0) {
      return false;
    }
    if (game.players.length < 2 || game.gameOptions.automa === true) {
      return false;
    }
    const input = player.getWaitingFor();
    if (!(input instanceof OrOptions) || !ACTION_MENU_TITLES.includes(titleText(input.title))) {
      return false;
    }
    return Lookahead.stepsLeft(game) <= this.options.maxStepsLeft || game.generation >= this.options.minGeneration;
  }

  /*
   * Reorders `answers`, the policy's answers for `player`'s pending input, best first.
   *
   * Returns `answers` unchanged when search does not apply or fails; a failure is logged once per game.
   */
  public rank(game: IGame, player: IPlayer, answers: ReadonlyArray<InputResponse>): Array<InputResponse> {
    if (!this.applies(game, player)) {
      return [...answers];
    }
    try {
      const run = this.search(game, player, answers);
      for (let step = run.next(); ; step = run.next()) {
        if (step.done === true) {
          return step.value;
        }
      }
    } catch (e) {
      return this.failed(game, e, answers);
    }
  }

  /* Like `rank`, but lets the event loop run between simulations. */
  public async rankAsync(game: IGame, player: IPlayer, answers: ReadonlyArray<InputResponse>): Promise<Array<InputResponse>> {
    if (!this.applies(game, player)) {
      return [...answers];
    }
    try {
      const run = this.search(game, player, answers);
      for (let step = run.next(); ; step = run.next()) {
        if (step.done === true) {
          return step.value;
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    } catch (e) {
      return this.failed(game, e, answers);
    }
  }

  /* The answers worth comparing: the policy's first few, plus passing when on offer, without repeats. */
  public candidates(player: IPlayer, answers: ReadonlyArray<InputResponse>): Array<InputResponse> {
    const result: Array<InputResponse> = [];
    const seen = new Set<string>();
    const add = (answer: InputResponse) => {
      const key = JSON.stringify(answer);
      if (!seen.has(key)) {
        seen.add(key);
        result.push(answer);
      }
    };
    answers.slice(0, this.options.candidates).forEach(add);
    const input = player.getWaitingFor();
    if (input instanceof OrOptions) {
      const index = input.options.findIndex((o) => titleText(o.title) === PASS_TITLE);
      if (index >= 0) {
        add({type: 'or', index, response: {type: 'option'}});
      }
    }
    return result;
  }

  /* Names `answer` by the action-menu option it picks, for `SearchStats.changes`. */
  private static describe(input: OrOptions, answer: InputResponse): string {
    if (answer.type !== 'or') {
      return answer.type;
    }
    const option = input.options[answer.index];
    return option === undefined ? '?' : titleText(option.title).replace(/\d+/g, 'N');
  }

  /*
   * Searches one decision, yielding after every simulation. Returns the answers to try, best first.
   *
   * Throws if a simulation fails in a way that says nothing about the candidates.
   */
  public* search(game: IGame, player: IPlayer, answers: ReadonlyArray<InputResponse>): Generator<void, Array<InputResponse>, void> {
    const started = this.now();
    this.decisions++;
    const candidates = this.candidates(player, answers);
    if (candidates.length < 2) {
      return [...answers];
    }
    const base = Snapshot.of(game);
    const random = StrongRandom.newInstance([this.options.seed, this.decisions, game.generation, 0x9e3779b9]);
    // scores[c][w]: candidate c's result in world w. Only fully played worlds are kept.
    const scores: Array<Array<number>> = candidates.map(() => []);
    const playable = candidates.map(() => true);
    let simulations = 0;
    let worlds = 0;
    let simMs = 0;
    search: for (let w = 0; w < this.options.worlds; w++) {
      const world = base.rerandomised(player.id, random);
      const results: Array<number> = [];
      for (let c = 0; c < candidates.length; c++) {
        if (!playable[c]) {
          continue;
        }
        const elapsed = this.now() - started;
        const perSimulation = simulations === 0 ? 0 : simMs / simulations;
        const capped = this.options.maxSimulations > 0 && simulations >= this.options.maxSimulations;
        if (capped || elapsed + perSimulation > this.options.budgetMs) {
          break search;
        }
        const simStarted = this.now();
        const sim = world.restore();
        const simPlayer = sim.getPlayerById(player.id);
        let accepted = true;
        try {
          simPlayer.process(candidates[c]);
        } catch {
          // The game rejects this answer; so would the real one.
          accepted = false;
        }
        if (accepted) {
          const margin = this.simulate(sim, player.id);
          results[c] = margin + this.options.winBonus * Math.sign(margin);
        } else {
          playable[c] = false;
        }
        simulations++;
        simMs += this.now() - simStarted;
        yield;
      }
      for (let c = 0; c < candidates.length; c++) {
        if (playable[c]) {
          scores[c].push(results[c]);
        }
      }
      worlds++;
      if (this.settled(scores, playable, worlds)) {
        break;
      }
    }
    const chosen = this.choose(scores, playable, worlds);
    const ms = this.now() - started;
    this.stats.searched++;
    this.stats.simulations += simulations;
    this.stats.totalMs += ms;
    this.stats.worstMs = Math.max(this.stats.worstMs, ms);
    if (chosen === 0) {
      return [...answers];
    }
    this.stats.changed++;
    const input = player.getWaitingFor();
    if (input instanceof OrOptions) {
      const left = new EndGame(Server.getPlayerModel(player)).generationsLeft();
      const change = `${Lookahead.describe(input, candidates[0])} -> ${Lookahead.describe(input, candidates[chosen])}, ${left} gen left`;
      this.stats.changes[change] = (this.stats.changes[change] ?? 0) + 1;
    }
    const best = candidates[chosen];
    const key = JSON.stringify(best);
    return [best, ...answers.filter((a) => JSON.stringify(a) !== key)];
  }

  /*
   * Plays `game` on with `policy` in every seat, to its end or until `until` holds before an answer.
   *
   * Throws if a seat finds no answer the game accepts, or the game does not end.
   */
  public static playOut(game: IGame, policy: Policy, until: (game: IGame) => boolean = () => false): void {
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
        Lookahead.answer(player, policy);
        decisions++;
      }
      if (decisions > MAX_PLAYOUT_DECISIONS) {
        throw new Error('Simulation ran too long');
      }
    }
  }

  /* Plays `sim` on as far as `horizon` says and returns where `playerId` stands. */
  private simulate(sim: IGame, playerId: PlayerId): number {
    const horizon = this.options.horizon;
    if (horizon < 0) {
      Lookahead.playOut(sim, this.policy);
      return Lookahead.score(sim, playerId);
    }
    const last = sim.generation + horizon;
    Lookahead.playOut(sim, this.policy, (g) => g.generation > last);
    return sim.phase === Phase.END ? Lookahead.score(sim, playerId) : Lookahead.estimate(sim, playerId);
  }

  /*
   * Standing of `playerId` in an unfinished game: VP margin over the best opponent, counting for each player the VP
   * it could still gain in a last generation from what it holds, as the end-game model sees it from its own seat.
   */
  public static estimate(game: IGame, playerId: PlayerId): number {
    const outlook = (p: IPlayer) => p.getVictoryPoints().total + new EndGame(Server.getPlayerModel(p)).lastGenerationGain();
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
      Responder.respond(player, policy);
    } catch (e) {
      throw new Error(`Simulated ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /* True when one candidate is clearly ahead of every other, or none differ at all. */
  private settled(scores: ReadonlyArray<ReadonlyArray<number>>, playable: ReadonlyArray<boolean>, worlds: number): boolean {
    const live = scores.map((_, c) => c).filter((c) => playable[c]);
    if (live.length < 2) {
      return true;
    }
    if (worlds >= 2 && live.every((c) => scores[c].every((s, w) => s === scores[live[0]][w]))) {
      return true;
    }
    if (worlds < 3) {
      return false;
    }
    const leader = live.reduce((a, b) => Lookahead.mean(scores[b]) > Lookahead.mean(scores[a]) ? b : a);
    return live.every((c) => c === leader || Lookahead.pairedLowerBound(scores[leader], scores[c], 2) > 0);
  }

  /* Index of the candidate to play: the best average, if it clearly beats the policy's choice (index 0), else 0. */
  private choose(scores: ReadonlyArray<ReadonlyArray<number>>, playable: ReadonlyArray<boolean>, worlds: number): number {
    if (worlds < Math.max(2, this.options.minWorlds) || !playable[0]) {
      return 0;
    }
    let best = 0;
    for (let c = 1; c < scores.length; c++) {
      if (playable[c] && Lookahead.mean(scores[c]) > Lookahead.mean(scores[best])) {
        best = c;
      }
    }
    if (best === 0) {
      return 0;
    }
    const gain = Lookahead.mean(scores[best]) - Lookahead.mean(scores[0]);
    return gain >= this.options.minGain && Lookahead.pairedLowerBound(scores[best], scores[0], this.options.confidence) > 0 ? best : 0;
  }

  private static mean(xs: ReadonlyArray<number>): number {
    return xs.length === 0 ? -Infinity : xs.reduce((s, x) => s + x, 0) / xs.length;
  }

  /* Mean of `a - b` over paired worlds, minus `z` standard errors. */
  private static pairedLowerBound(a: ReadonlyArray<number>, b: ReadonlyArray<number>, z: number): number {
    const diffs = a.map((x, i) => x - b[i]);
    const n = diffs.length;
    const mean = Lookahead.mean(diffs);
    if (n < 2) {
      return mean;
    }
    const variance = diffs.reduce((s, d) => s + (d - mean) ** 2, 0) / (n - 1);
    return mean - z * Math.sqrt(variance / n);
  }

  private failed(game: IGame, error: unknown, answers: ReadonlyArray<InputResponse>): Array<InputResponse> {
    this.stats.errors++;
    if (!this.loggedGames.has(game.id)) {
      if (this.loggedGames.size >= 1000) {
        this.loggedGames.clear();
      }
      this.loggedGames.add(game.id);
      console.error(`Bot search failed in game ${game.id}; using the policy's own order`, error);
    }
    return [...answers];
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
