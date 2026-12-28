import * as responses from '@/server/server/responses';
import {Server} from '@/server/models/ServerModel';
import {Handler} from './Handler';
import {Context} from './IHandler';
import {Request} from '@/server/Request';
import {Response} from '@/server/Response';
import {RouteError} from './RouteError';
import {IPlayer} from '@/server/IPlayer';

/** Takes back the last action of the player who asks. */
export class Undo extends Handler {
  public static readonly INSTANCE = new Undo();

  public override async post(_req: Request, res: Response, ctx: Context): Promise<void> {
    const playerId = ctx.urlParams.playerId('id');
    const game = await ctx.gameLoader.getGame(playerId);
    if (game === undefined) {
      throw RouteError.notFound();
    }
    let player: IPlayer;
    try {
      player = game.getPlayerById(playerId);
    } catch (err) {
      console.warn(`unable to find player ${playerId}`, err);
      throw RouteError.notFound();
    }
    if (!this.isPlayerUser(player, ctx)) {
      throw RouteError.forbidden();
    }
    ctx.ipTracker.addParticipant(playerId, ctx.ip);

    // When there is nothing to take back, the reply only brings the page up to date.
    const saveId = game.undoSaveId(player);
    if (saveId !== undefined) {
      const restored = await ctx.gameLoader.restoreGameAt(game.id, saveId);
      player = restored.getPlayerById(playerId);
    }
    responses.writeJson(res, Server.getPlayerModel(player));
  }
}
