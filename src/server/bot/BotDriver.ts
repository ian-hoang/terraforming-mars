import {IGame} from '@/server/IGame';
import {IPlayer} from '@/server/IPlayer';
import {GameId} from '@/common/Types';
import {Phase} from '@/common/Phase';
import {InputResponse} from '@/common/inputs/InputResponse';
import {GameLoader} from '@/server/database/GameLoader';
import {Server} from '@/server/models/ServerModel';
import {stringToNumber} from '@/server/database/utils';
import {SmartPolicy} from './policy';
import {DEFAULT_SEARCH_OPTIONS, Lookahead} from './search';
import {Responder} from './Responder';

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

  /**
   * Builds the lookahead `env` asks for.
   *
   * Search is on unless BOT_SEARCH is 0 or false. BOT_SEARCH_MS sets its time per decision, in ms (default 1000).
   */
  public static searchFromEnvironment(env: Readonly<Record<string, string | undefined>>): Lookahead | undefined {
    const flag = env.BOT_SEARCH?.trim().toLowerCase();
    if (flag === '0' || flag === 'false') {
      return undefined;
    }
    return new Lookahead(BotDriver.policy, {budgetMs: stringToNumber(env.BOT_SEARCH_MS, DEFAULT_SEARCH_OPTIONS.budgetMs)});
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
    return this.answer(game, bot, this.policy.respond(Server.getPlayerModel(bot)));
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
    if (search === undefined || bot === undefined || !search.applies(game, bot)) {
      return this.playOne(game);
    }
    const input = bot.getWaitingFor();
    const view = Server.getPlayerModel(bot);
    const answers = await search.rankAsync(game, bot, this.policy.respond(view));
    if (bot.getWaitingFor() !== input || !await isCurrent()) {
      return true;
    }
    return this.answer(game, bot, answers);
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
