import {expect} from 'chai';
import {Race} from '@/server/bot/race';
import {DEFAULT_PARAMS, Econ} from '@/server/bot/econ';
import {Server} from '@/server/models/ServerModel';
import {Resource} from '@/common/Resource';
import {IGame} from '@/server/IGame';
import {testGame} from '../TestGame';
import {TestPlayer} from '../TestPlayer';
import {addGreenery} from '../TestingUtils';

describe('Race', () => {
  let game: IGame;
  let player: TestPlayer;
  let player2: TestPlayer;

  beforeEach(() => {
    [game, player, player2] = testGame(2);
    game.generation = 4;
  });

  function race(): Race {
    return new Race(new Econ(Server.getPlayerModel(player), DEFAULT_PARAMS));
  }

  it('forecasts Thermalist for the opponent whose energy turns into heat, not for the one holding heat now', () => {
    player.heat = 10;
    player.production.add(Resource.HEAT, 1);
    player2.heat = 4;
    player2.energy = 6;
    player2.production.add(Resource.ENERGY, 6);

    expect(race().awardForecast('Thermalist', player2.color)).gt(race().awardForecast('Thermalist', player.color));
  });

  it('forecasts Miner for the production lead over a stock that gets spent', () => {
    player.steel = 8;
    player2.production.add(Resource.STEEL, 3);

    expect(race().awardForecast('Miner', player2.color)).gt(race().awardForecast('Miner', player.color));
  });

  it('counts the greeneries an opponent sitting on plants will place toward Landlord', () => {
    addGreenery(player);
    player2.plants = 16;

    expect(race().awardForecast('Landlord', player2.color)).gt(race().awardForecast('Landlord', player.color));
  });
});
