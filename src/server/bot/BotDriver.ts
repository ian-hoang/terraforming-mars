import {IGame} from '@/server/IGame';
import {IPlayer} from '@/server/IPlayer';
import {GameId, PlayerId} from '@/common/Types';
import {Phase} from '@/common/Phase';
import {InputResponse} from '@/common/inputs/InputResponse';
import {GameLoader} from '@/server/database/GameLoader';
import {stringToNumber} from '@/server/database/utils';
import {Judge} from './judge';
import {SmartPolicy} from './policy';
import {DEFAULT_SEARCH_OPTIONS, Lookahead, SearchOptions} from './search';
import {Responder} from './Responder';
import {ThreadCrew} from './ThreadCrew';
import {BotView} from './view';

/*
 * How the bot looks ahead against a person. There is more time to think than in matches between bots.
 *
 * The time goes to its turns, where thinking longer pays. It drops hopeless options early, so most turns take much less
 * than they may. After this many simulations more thinking hardly helps, however fast the machine is.
 */
const LIVE_OPTIONS: Partial<SearchOptions> = {openings: 12, maxSimulations: 400, patience: {opening: 4, plan: 2, turn: 3}};

/**
 * Plays every seat marked `isBot`.
 *
 * Bots answer one input at a time, a short pause apart, so a human watching sees each move land rather than a
 * whole turn appearing at once. Routes call `kick` whenever a game may have changed; that's idempotent.
 */
export class BotDriver {
  private static readonly policy = new SmartPolicy();
  /** Games with a bot move scheduled or in progress. */
  private static readonly scheduled = new Set<GameId>();
  /** Pause before each bot input, in ms. */
  public static delayMs = stringToNumber(process.env.BOT_DELAY_MS, 600);
  /**
   * Lookahead for bot moves, or undefined when bots play from the policy alone.
   *
   * Set from the environment when the server starts (see `searchFromEnvironment`). Tests may replace it.
   */
  public static search: Lookahead | undefined = BotDriver.searchFromEnvironment(process.env);
  /** What each bot was last said to be up to, by player id. Only kept when BOT_EXPLAIN is on. */
  private static readonly goals = new Map<PlayerId, string>();

  /**
   * Builds the lookahead `env` asks for.
   *
   * Search is on unless BOT_SEARCH is 0 or false. BOT_SEARCH_MS sets its time per decision, in ms, and BOT_THREADS how
   * many threads it thinks on: 0 to stay on the server's own, by default as many as the machine can spare.
   */
  public static searchFromEnvironment(env: Readonly<Record<string, string | undefined>>): Lookahead | undefined {
    const flag = env.BOT_SEARCH?.trim().toLowerCase();
    if (flag === '0' || flag === 'false') {
      return undefined;
    }
    const options = {...LIVE_OPTIONS, budgetMs: stringToNumber(env.BOT_SEARCH_MS, DEFAULT_SEARCH_OPTIONS.budgetMs)};
    const threads = stringToNumber(env.BOT_THREADS, ThreadCrew.affordable());
    const crew = threads > 0 ? new ThreadCrew(threads, {winShare: DEFAULT_SEARCH_OPTIONS.winShare}) : undefined;
    return new Lookahead(BotDriver.policy, options, Judge.standard(), undefined, crew);
  }

  /** Makes sure any bot in `game` with a pending choice gets to answer it. Safe to call as often as you like. */
  public static kick(game: IGame): void {
    if (this.scheduled.has(game.id) || this.nextBot(game) === undefined) {
      return;
    }
    this.scheduled.add(game.id);
    setTimeout(() => void this.step(game.id), this.delayMs);
  }

  /** The bot that owes the game an answer, if any. Optional inputs (like re-picking a drafted card) don't count. */
  public static nextBot(game: IGame): IPlayer | undefined {
    if (game.phase === Phase.END) {
      return undefined;
    }
    return game.players.find((p) => {
      const input = p.getWaitingFor();
      return p.isBot && input !== undefined && input.optional !== true;
    });
  }

  /**
   * Answers one pending choice for one bot, right now, from the policy alone.
   *
   * Returns false when no bot had anything to answer, or the bot couldn't find an answer the game accepts.
   */
  public static playOne(game: IGame): boolean {
    const bot = this.nextBot(game);
    if (bot === undefined) {
      return false;
    }
    return this.answer(game, bot, this.policy.respond(BotView.of(bot)));
  }

  /**
   * Answers one pending choice for one bot, looking ahead first where `search` applies.
   *
   * The event loop keeps running while the bot thinks. If the game moved on meanwhile, or `isCurrent` says it is no
   * longer the live copy, nothing is played and this returns true, so the caller looks again.
   *
   * Returns false when no bot had anything to answer, or the bot couldn't find an answer the game accepts.
   */
  public static async playOneSearching(game: IGame, isCurrent: () => Promise<boolean> = () => Promise.resolve(true)): Promise<boolean> {
    const search = this.search;
    const bot = this.nextBot(game);
    if (search === undefined || bot === undefined) {
      return this.playOne(game);
    }
    const input = bot.getWaitingFor();
    const view = BotView.of(bot);
    const answers = await search.rankAsync(game, bot, this.policy.respond(view));
    if (bot.getWaitingFor() !== input || !await isCurrent()) {
      return true;
    }
    if (process.env.BOT_EXPLAIN === '1') {
      this.explain(game, bot, search.goal(bot));
    }
    return this.answer(game, bot, answers);
  }

  /** Tells the console, not the players, when `bot` changes its mind about what it is up to. */
  private static explain(game: IGame, bot: IPlayer, goal: string): void {
    if (this.goals.get(bot.id) !== goal) {
      this.goals.set(bot.id, goal);
      console.log(`${bot.name}, generation ${game.generation}: ${goal}`);
    }
  }

  /**
   * Gives `bot` the first of `answers` the game accepts, asking the policy again after any rejection.
   *
   * Logs a line naming the bot and the input, and returns false, if the bot finds no answer the game accepts.
   */
  private static answer(game: IGame, bot: IPlayer, answers: ReadonlyArray<InputResponse>): boolean {
    try {
      Responder.respond(bot, this.policy, answers);
      return true;
    } catch (e) {
      console.error(`Bot move failed in game ${game.id}: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }

  private static async step(gameId: GameId): Promise<void> {
    let game: IGame | undefined;
    let played = false;
    try {
      // Always act on the live copy of the game, in case it was reloaded since the kick.
      const live = await GameLoader.getInstance().getGame(gameId);
      game = live;
      if (live !== undefined) {
        played = await this.playOneSearching(live, async () => await GameLoader.getInstance().getGame(gameId) === live);
      }
    } catch (e) {
      console.error(`Bot failed to move in game ${gameId}`, e);
    } finally {
      this.scheduled.delete(gameId);
    }
    if (played && game !== undefined) {
      this.kick(game);
    }
  }
}
