import {expect} from 'chai';
import {DEFAULT_PARAMS, Econ} from '@/server/bot/econ';
import {Politics} from '@/server/bot/politics';
import {Server} from '@/server/models/ServerModel';
import {IGame} from '@/server/IGame';
import {Turmoil} from '@/server/turmoil/Turmoil';
import {PartyName} from '@/common/turmoil/PartyName';
import {testGame} from '../TestGame';
import {TestPlayer} from '../TestPlayer';

describe('Politics', () => {
  let game: IGame;
  let player: TestPlayer;
  let player2: TestPlayer;
  let turmoil: Turmoil;

  beforeEach(() => {
    [game, player, player2] = testGame(2, {expansions: {turmoil: true}});
    turmoil = Turmoil.getTurmoil(game);
    // An empty board but for one neutral delegate leading Greens, the dominant party.
    for (const party of turmoil.parties) {
      party.delegates.clear();
      party.partyLeader = undefined;
    }
    turmoil.dominantParty = turmoil.getPartyByName(PartyName.GREENS);
    turmoil.sendDelegateToParty('NEUTRAL', PartyName.GREENS, game);
    player.megaCredits = 20;
    player2.megaCredits = 20;
  });

  function econ(): Econ {
    return new Econ(Server.getPlayerModel(player), DEFAULT_PARAMS);
  }

  function politics(e = econ()): Politics {
    const p = e.politics;
    if (p === undefined) {
      throw new Error('Turmoil is off');
    }
    return p;
  }

  it('buys the leadership of the party about to rule once the opponent has passed', () => {
    game.playerHasPassed(player2);
    const e = econ();

    // Two delegates in Unity outnumber Greens, and the bot leads the new dominant party into the chair.
    expect(politics(e).sendValue(PartyName.UNITY, 0)).gt(e.tr(e.gensLeft - 1) - 5);
  });

  it('does not pay for a delegate early in the game where it changes nothing', () => {
    turmoil.sendDelegateToParty('NEUTRAL', PartyName.GREENS, game);
    turmoil.sendDelegateToParty('NEUTRAL', PartyName.GREENS, game);
    turmoil.sendDelegateToParty('NEUTRAL', PartyName.GREENS, game);
    const p = politics();

    for (const party of turmoil.parties) {
      expect(p.sendValue(party.name, 5), party.name).lt(0);
    }
  });

  it('removes a neutral delegate where that hands the bot the party', () => {
    turmoil.sendDelegateToParty(player, PartyName.GREENS, game);
    const p = politics();

    expect(p.replaceValue(PartyName.GREENS, 'neutral')).gt(p.replaceValue(PartyName.REDS, 'neutral'));
  });
});
