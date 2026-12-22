import {expect} from 'chai';
import {buildPayment} from '@/server/bot/payment';
import {Server} from '@/server/models/ServerModel';
import {PublicPlayerModel} from '@/common/models/PlayerModel';
import {testGame} from '../TestGame';
import {TestPlayer} from '../TestPlayer';

describe('buildPayment', () => {
  let player: TestPlayer;

  beforeEach(() => {
    player = testGame(2)[1];
  });

  function me(): PublicPlayerModel {
    return Server.getPlayerModel(player).thisPlayer;
  }

  it('pays the same with no reserve as with a reserve of 0', () => {
    player.megaCredits = 10;
    player.titanium = 3;

    expect(buildPayment(14, {titanium: true}, me(), 0)).deep.eq(buildPayment(14, {titanium: true}, me()));
  });

  it('spends one more titanium to leave the reserve in M€', () => {
    player.megaCredits = 4;
    player.titanium = 5;

    expect(buildPayment(14, {titanium: true}, me(), 3)).deep.include({titanium: 5, megacredits: 0});
  });

  it('finds no payment when the M€ left after the reserve cannot cover the rest', () => {
    player.megaCredits = 10;

    expect(buildPayment(8, {}, me(), 3)).is.undefined;
    expect(buildPayment(7, {}, me(), 3)).deep.include({megacredits: 7});
  });

  it('lets heat stand in for a reserve only when heat pays like M€', () => {
    player.megaCredits = 2;
    player.heat = 10;

    expect(buildPayment(4, {}, me(), 3)).is.undefined;
    expect(buildPayment(4, {heat: true}, me(), 3)).deep.include({megacredits: 0, heat: 4});
    expect(buildPayment(10, {heat: true}, me(), 3)).is.undefined;
  });
});
