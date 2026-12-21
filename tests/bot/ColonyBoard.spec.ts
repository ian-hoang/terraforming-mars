import {expect} from 'chai';
import {DEFAULT_PARAMS, Econ} from '@/server/bot/econ';
import {ColonyBoard} from '@/server/bot/colonies';
import {Server} from '@/server/models/ServerModel';
import {IGame} from '@/server/IGame';
import {Luna} from '@/server/colonies/Luna';
import {Ceres} from '@/server/colonies/Ceres';
import {ColonyName} from '@/common/colonies/ColonyName';
import {ColonyModel} from '@/common/models/ColonyModel';
import {testGame} from '../TestGame';
import {TestPlayer} from '../TestPlayer';

describe('ColonyBoard', () => {
  let game: IGame;
  let player: TestPlayer;
  let player2: TestPlayer;
  let luna: Luna;

  beforeEach(() => {
    [game, player, player2] = testGame(2, {expansions: {colonies: true}});
    luna = new Luna();
    game.colonies = [luna, new Ceres()];
  });

  function econ(): Econ {
    return new Econ(Server.getPlayerModel(player), DEFAULT_PARAMS);
  }

  function board(e = econ()): ColonyBoard {
    const b = e.colonies;
    if (b === undefined) {
      throw new Error('Colonies is off');
    }
    return b;
  }

  function model(e: Econ, name: ColonyName): ColonyModel {
    const m = e.view.game.colonies.find((c) => c.name === name);
    if (m === undefined) {
      throw new Error(`No colony ${name}`);
    }
    return m;
  }

  it('values a trade by the income under the track marker', () => {
    luna.trackPosition = 3;
    const e = econ();

    expect(board(e).tradeValue(model(e, ColonyName.LUNA))).eq(7);
  });

  it('counts colony bonuses for the bot and against the opponent', () => {
    luna.trackPosition = 3;
    luna.colonies = [player.id, player2.id];
    const e = econ();

    expect(board(e).tradeValue(model(e, ColonyName.LUNA))).closeTo(7 + 2 - 2 * e.attack(), 1e-9);
  });

  it('pays a trade fee with energy it has no use for rather than M€', () => {
    player.energy = 3;
    player.titanium = 3;
    const fees = board().fees(['Pay 3 energy', 'Pay 3 titanium', 'Pay 9 M€']);
    const cheapest = fees.reduce((a, b) => (b.cost < a.cost ? b : a));

    expect(fees.map((f) => f.index)).deep.eq([0, 1, 2]);
    expect(cheapest.index).eq(0);
  });

  it('leaves out a trade fee in energy or titanium the bot does not hold', () => {
    player.energy = 3;
    player.titanium = 2;

    expect(board().fees(['Pay 3 energy', 'Pay 3 titanium', 'Pay 9 M€']).map((f) => f.index)).deep.eq([0, 2]);
  });

  it('values a colony on Luna by its M€ production', () => {
    const e = econ();

    expect(board(e).buildValue(model(e, ColonyName.LUNA))).gt(e.productionChange('megacredits', 2));
  });
});
