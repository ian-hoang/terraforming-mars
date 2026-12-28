import {expect} from 'chai';
import {MockResponse} from './HttpMocks';
import {RouteTestScaffolding} from './RouteTestScaffolding';
import {restoreTestDatabase, restoreTestGameLoader, setTestDatabase, setTestGameLoader} from '../testing/setup';
import {testGame} from '../TestGame';
import {TestPlayer} from '../TestPlayer';
import {FakeClock} from '../common/FakeClock';
import {Undo} from '@/server/routes/Undo';
import {BeginnerCorporation} from '@/server/cards/corporation/BeginnerCorporation';
import {GameLoader} from '@/server/database/GameLoader';
import {IN_MEMORY_SQLITE_PATH, SQLite} from '@/server/database/SQLite';
import {IPlayer} from '@/server/IPlayer';
import {OrOptions} from '@/server/inputs/OrOptions';
import {SelectSpace} from '@/server/inputs/SelectSpace';
import {SelectStandardProjectToPlay} from '@/server/inputs/SelectStandardProjectToPlay';
import {CardName} from '@/common/cards/CardName';
import {Phase} from '@/common/Phase';
import {BotDriver} from '@/server/bot/BotDriver';
import {Responder} from '@/server/bot/Responder';
import {SmartPolicy} from '@/server/bot/policy';
import {createBotGame, parseBotGameRequest} from '@/server/routes/ApiCreateBotGame';
import {Payment} from '@/common/inputs/Payment';
import {PlayerViewModel} from '@/common/models/PlayerModel';
import {statusCode} from '@/common/http/statusCode';
import {cast} from '@/common/utils/utils';

describe('Undo', () => {
  let scaffolding: RouteTestScaffolding;

  beforeEach(async () => {
    const db = new SQLite(IN_MEMORY_SQLITE_PATH, true);
    await db.initialize();
    setTestDatabase(db);
    const loader = GameLoader.newTestInstance({sleepMillis: 0, evictMillis: 100, idleMillis: 0, recentAccessMillis: 0, sweep: 'manual'}, new FakeClock());
    setTestGameLoader(loader);
    scaffolding = new RouteTestScaffolding();
    scaffolding.ctx.gameLoader = loader;
  });

  afterEach(() => {
    restoreTestDatabase();
    restoreTestGameLoader();
  });

  /* Starts a game in which both players can act right away. The first player goes first. */
  async function start(options: {bot: boolean, undoOption?: boolean}): Promise<[TestPlayer, TestPlayer]> {
    const [game, player, opponent] = testGame(2, {undoOption: options.undoOption ?? true});
    opponent.isBot = options.bot;
    for (const p of [player, opponent]) {
      p.playedCards.push(new BeginnerCorporation());
      p.megaCredits = 42;
    }
    await scaffolding.ctx.gameLoader.add(game);
    await settle();
    game.phase = Phase.ACTION;
    player.takeAction();
    await settle();
    return [player, opponent];
  }

  /* Saves finish a moment after the move that made them. */
  function settle(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
  }

  async function standardProject(player: IPlayer, card: CardName, cost: number) {
    const index = cast(player.getWaitingFor(), OrOptions).options.findIndex((option) => option instanceof SelectStandardProjectToPlay);
    player.process({type: 'or', index, response: {type: 'projectCard', card, payment: Payment.of({megacredits: cost})}});
    await settle();
  }

  const powerPlant = (player: IPlayer) => standardProject(player, CardName.POWER_PLANT_STANDARD_PROJECT, 11);

  /* Presses undo, and returns what the player sees and their seat in the game as it is then. */
  async function undo(player: IPlayer): Promise<{model: PlayerViewModel, player: IPlayer}> {
    const res = new MockResponse();
    scaffolding.url = '/player/undo?id=' + player.id;
    await scaffolding.post(Undo.INSTANCE, res);
    await settle();
    expect(res.statusCode).eq(statusCode.ok);
    const game = await scaffolding.ctx.gameLoader.getGame(player.id);
    return {model: JSON.parse(res.content), player: game!.getPlayerById(player.id)};
  }

  it('takes back one action at a time, past what the bot did since', async () => {
    const [player, bot] = await start({bot: true});
    await powerPlant(player);
    await powerPlant(player);
    expect(player.getWaitingFor()).is.undefined;
    await powerPlant(bot);

    const first = await undo(player);
    expect(first.model.thisPlayer.energyProduction).eq(player.production.energy - 1);
    expect(first.model.waitingFor).is.not.undefined;
    expect(first.model.canUndo).is.true;
    expect(first.model.players[1].energyProduction).eq(bot.production.energy - 1);

    const second = await undo(player);
    expect(second.model.thisPlayer.energyProduction).eq(player.production.energy - 2);
    expect(second.model.canUndo).is.false;

    await powerPlant(second.player);
    expect((await undo(player)).model.thisPlayer.energyProduction).eq(player.production.energy - 2);
  });

  it('backs out of an action that is only half done', async () => {
    const [player] = await start({bot: true});
    const megacredits = player.megaCredits;
    await standardProject(player, CardName.GREENERY_STANDARD_PROJECT, 23);
    cast(player.getWaitingFor(), SelectSpace);

    const {model, player: restored} = await undo(player);
    expect(model.thisPlayer.megacredits).eq(megacredits);
    cast(restored.getWaitingFor(), OrOptions);
  });

  it('never takes back what another person did', async () => {
    const [player, opponent] = await start({bot: false});
    await powerPlant(player);
    expect(player.game.undoSaveId(player)).is.not.undefined;
    await powerPlant(player);
    await powerPlant(opponent);

    const {model} = await undo(player);
    expect(model.canUndo).is.false;
    expect(model.thisPlayer.energyProduction).eq(player.production.energy);
  });

  it('has nothing to take back at the first action of a game', () => {
    const {game, human} = createBotGame(parseBotGameRequest({}));
    while (BotDriver.playOne(game)) {
      // The bot picks its opening.
    }
    // Picking the last opening leads straight to the first action.
    Responder.respond(human, new SmartPolicy());
    expect(game.activePlayer).eq(human);
    expect(human.getWaitingFor()).is.not.undefined;
    expect(game.undoSaveId(human)).is.undefined;
  });

  it('is off without the undo option', async () => {
    const [player] = await start({bot: true, undoOption: false});
    await powerPlant(player);
    const {model} = await undo(player);
    expect(model.canUndo).is.false;
    expect(model.thisPlayer.energyProduction).eq(player.production.energy);
  });
});
