import {expect} from 'chai';
import {Responder} from '@/server/bot/Responder';
import {Policy} from '@/server/bot/policy';
import {IGame} from '@/server/IGame';
import {SelectCard} from '@/server/inputs/SelectCard';
import {BoardOfDirectors} from '@/server/cards/prelude2/BoardOfDirectors';
import {HugeAsteroid} from '@/server/cards/prelude/HugeAsteroid';
import {Birds} from '@/server/cards/base/Birds';
import {Fish} from '@/server/cards/base/Fish';
import {CardName} from '@/common/cards/CardName';
import {PartyName} from '@/common/turmoil/PartyName';
import {InputResponse} from '@/common/inputs/InputResponse';
import {cast} from '@/common/utils/utils';
import {testGame} from '../TestGame';
import {TestPlayer} from '../TestPlayer';
import {runAllActions, setRulingParty} from '../TestingUtils';

/* A policy that gives `first` on its first call and `later` on every call after. */
function scripted(first: Array<InputResponse>, later: Array<InputResponse> = first): Policy & {calls: number} {
  return {
    name: 'scripted',
    calls: 0,
    respond() {
      this.calls++;
      return this.calls === 1 ? first : later;
    },
  };
}

function pick(...cards: Array<CardName>): InputResponse {
  return {type: 'card', cards};
}

describe('Responder', () => {
  let game: IGame;
  let player: TestPlayer;

  beforeEach(() => {
    [game, player] = testGame(2);
    player.setWaitingFor(new SelectCard('Pick a card', 'Pick', [new Birds(), new Fish()], {min: 1, max: 1}));
  });

  it('returns 0 when the first answer is accepted', () => {
    expect(Responder.respond(player, scripted([pick(CardName.FISH)]))).eq(0);
    expect(player.getWaitingFor()).is.undefined;
  });

  it('falls back to the next answer after a rejection', () => {
    const policy = scripted([pick(CardName.ARCHAEBACTERIA), pick(CardName.BIRDS)]);

    expect(Responder.respond(player, policy, [pick(CardName.ARCHAEBACTERIA), pick(CardName.BIRDS)])).eq(1);
    expect(player.getWaitingFor()).is.undefined;
  });

  it('gives up instead of retrying an answer the game rejected', () => {
    const policy = scripted([pick(CardName.ARCHAEBACTERIA)]);

    expect(() => Responder.respond(player, policy)).to.throw(/stuck on card "Pick a card"/);
    expect(policy.calls).eq(2);
    expect(player.getWaitingFor()).is.not.undefined;
  });

  it('asks the policy again when a rejected Board of Directors buy has already spent the money', () => {
    [game, player] = testGame(2, {expansions: {prelude: true, prelude2: true, turmoil: true}});
    setRulingParty(game, PartyName.REDS);
    const board = new BoardOfDirectors();
    board.resourceCount = 3;
    player.playedCards.push(board);
    player.megaCredits = 23;
    game.preludeDeck.drawPile.push(new HugeAsteroid());
    player.setWaitingFor(cast(board.action(player), SelectCard), () => runAllActions(game));
    const policy = scripted([pick(CardName.HUGE_ASTEROID)], [pick()]);

    expect(Responder.respond(player, policy)).eq(1);
    expect(player.getWaitingFor()).is.undefined;
    expect(player.megaCredits).lt(23);
  });
});
