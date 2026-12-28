import * as responses from '../server/responses';
import {Handler} from './Handler';
import {Context} from './IHandler';
import {Request} from '../Request';
import {Response} from '../Response';
import {RouteError} from './RouteError';
import {readBody} from './readBody';
import {Game} from '../Game';
import {Player} from '../Player';
import {IGame} from '../IGame';
import {GameOptions} from '../game/GameOptions';
import {QuotaHandler} from '../server/QuotaHandler';
import {getQuotaConfigs} from './ApiCreateGame';
import {BotDriver} from '../bot/BotDriver';
import {generateRandomId} from '../utils/server-ids';
import {isGameId, isPlayerId, isSpectatorId, safeCast} from '@/common/Types';
import {StrongRandom} from '@/common/utils/Random';
import {BoardName} from '@/common/boards/BoardName';
import {DEFAULT_EXPANSIONS} from '@/common/cards/GameModule';
import {MAX_PLAYER_NAME_LENGTH} from '@/common/constants';
import {isObject} from '@/common/utils/utils';
import {
  BOT_GAME_BOARDS,
  BOT_GAME_EXPANSIONS,
  BOT_GAME_FIRST_PLAYERS,
  NewBotGameRequest,
  NewBotGameResponse,
} from '@/common/game/NewBotGameRequest';

/** Checks and normalizes a request from the play-vs-bot screen, throwing a bad request on anything off. */
export function parseBotGameRequest(body: unknown): NewBotGameRequest {
  if (!isObject(body)) {
    throw RouteError.badRequest('Expected a JSON object');
  }
  const request = body as Partial<NewBotGameRequest>;
  const name = typeof request.name === 'string' ? request.name.trim() : '';
  if (name.length > MAX_PLAYER_NAME_LENGTH) {
    throw RouteError.badRequest(`Player names can have at most ${MAX_PLAYER_NAME_LENGTH} characters`);
  }
  const board = request.board ?? 'random';
  if (!BOT_GAME_BOARDS.includes(board)) {
    throw RouteError.badRequest(`Unknown board ${board}`);
  }
  const firstPlayer = request.firstPlayer ?? 'human';
  if (!BOT_GAME_FIRST_PLAYERS.includes(firstPlayer)) {
    throw RouteError.badRequest(`Unknown first player ${firstPlayer}`);
  }
  const expansions: NewBotGameRequest['expansions'] = {};
  for (const expansion of BOT_GAME_EXPANSIONS) {
    expansions[expansion] = request.expansions?.[expansion] === true;
  }
  return {
    name: name || 'You',
    expansions,
    draft: request.draft === true,
    board,
    firstPlayer,
  };
}

/** Creates a 2-player game between a human and the server's bot. Returns the game and the human's seat. */
export function createBotGame(request: NewBotGameRequest): {game: IGame, human: Player} {
  const human = new Player(request.name, 'red', false, 0, safeCast(generateRandomId('p'), isPlayerId));
  const bot = new Player('Bot', 'green', false, 0, safeCast(generateRandomId('p'), isPlayerId));
  bot.isBot = true;

  const boards = [BoardName.THARSIS, BoardName.HELLAS, BoardName.ELYSIUM];
  const boardName = request.board === 'random' ?
    boards[Math.floor(Math.random() * boards.length)] :
    boards.find((b) => b === request.board) ?? BoardName.THARSIS;
  const humanFirst = request.firstPlayer === 'random' ? Math.random() < 0.5 : request.firstPlayer === 'human';

  const options: Partial<GameOptions> = {
    boardName,
    expansions: {...DEFAULT_EXPANSIONS, corpera: true, ...request.expansions},
    draftVariant: request.draft,
    undoOption: true,
  };
  const game = Game.newInstance(
    safeCast(generateRandomId('g'), isGameId),
    [human, bot],
    humanFirst ? human.id : bot.id,
    safeCast(generateRandomId('s'), isSpectatorId),
    options,
    StrongRandom.newInstance());
  return {game, human};
}

/** Creates a game against the bot. The bot starts playing its seat right away. */
export class ApiCreateBotGame extends Handler {
  public static readonly INSTANCE = new ApiCreateBotGame();
  private readonly quotaHandlers = getQuotaConfigs().map((config) => new QuotaHandler(config));

  public override async post(req: Request, res: Response, ctx: Context): Promise<void> {
    if (!this.quotaHandlers.every((handler) => handler.isWithinQuota(ctx))) {
      responses.quotaExceeded(req, res);
      return;
    }
    let body: unknown;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      throw RouteError.badRequest('Expected a JSON object');
    }
    const {game, human} = createBotGame(parseBotGameRequest(body));
    await ctx.gameLoader.add(game);
    this.quotaHandlers.forEach((handler) => handler.record(ctx));
    BotDriver.kick(game);
    const response: NewBotGameResponse = {gameId: game.id, playerId: human.id};
    responses.writeJson(res, response);
  }
}
