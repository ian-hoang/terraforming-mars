import {expect} from 'chai';
import {DEFAULT_PARAMS, Econ} from '@/server/bot/econ';
import {cardInfo, CardInfo} from '@/server/bot/cards';
import {Knowledge} from '@/server/bot/knowledge';
import {Server} from '@/server/models/ServerModel';
import {CardName} from '@/common/cards/CardName';
import {Tag} from '@/common/cards/Tag';
import {Resource} from '@/common/Resource';
import {newProjectCard} from '@/server/createCard';
import {Fish} from '@/server/cards/base/Fish';
import {testGame} from '../TestGame';
import {TestPlayer} from '../TestPlayer';
import {maxOutOceans} from '../TestingUtils';

describe('Knowledge', () => {
  let player: TestPlayer;
  let player2: TestPlayer;

  beforeEach(() => {
    [, player, player2] = testGame(2);
  });

  function econ(): Econ {
    return new Econ(Server.getPlayerModel(player), {...DEFAULT_PARAMS, knowledge: 1});
  }

  function info(name: CardName): CardInfo {
    const result = cardInfo(name);
    if (result === undefined) {
      throw new Error(`No card ${name}`);
    }
    return result;
  }

  function value(name: CardName, gensLeft?: number): number {
    const e = econ();
    const known = Knowledge.card(info(name), e, gensLeft ?? e.gensLeft);
    if (known === undefined) {
      throw new Error(`No entry for ${name}`);
    }
    return known.value;
  }

  function hand(...names: Array<CardName>) {
    player.cardsInHand.push(...names.map((n) => {
      const card = newProjectCard(n);
      if (card === undefined) {
        throw new Error(`No card ${n}`);
      }
      return card;
    }));
  }

  it('values Arctic Algae by the oceans still to come', () => {
    const early = value(CardName.ARCTIC_ALGAE);
    maxOutOceans(player, 8);

    expect(early).gt(value(CardName.ARCTIC_ALGAE) + 5);
  });

  it('values Pets by the cities still to be placed', () => {
    expect(value(CardName.PETS, 10)).gt(value(CardName.PETS, 1) + 3);
  });

  it('values Indentured Workers only with a card to use the discount on', () => {
    hand(CardName.INDENTURED_WORKERS);
    player.megaCredits = 30;
    const alone = value(CardName.INDENTURED_WORKERS);
    hand(CardName.SPACE_ELEVATOR);

    expect(alone).lt(0);
    expect(value(CardName.INDENTURED_WORKERS)).gt(0);
  });

  it('values Virus at nothing when no opponent has plants or animals', () => {
    expect(value(CardName.VIRUS)).eq(0);

    player2.plants = 5;
    expect(value(CardName.VIRUS)).gt(3);
  });

  it('values Virus by the animals it can kill', () => {
    const fish = new Fish();
    player2.playedCards.push(fish);
    fish.resourceCount = 2;

    expect(value(CardName.VIRUS)).gt(3);
  });

  it('values stealing production only with a target', () => {
    player.production.add(Resource.STEEL, 1);
    expect(value(CardName.GREAT_ESCARPMENT_CONSORTIUM)).eq(0);

    player2.production.add(Resource.STEEL, 1);
    expect(value(CardName.GREAT_ESCARPMENT_CONSORTIUM)).gt(5);
  });

  it('counts Jovian tags for Terraforming Ganymede', () => {
    const one = value(CardName.TERRAFORMING_GANYMEDE);
    player.tagsForTest = {[Tag.JOVIAN]: 3};

    expect(value(CardName.TERRAFORMING_GANYMEDE)).closeTo(one + 3 * econ().tr(), 0.01);
  });

  it('values Point Luna higher with Earth cards among the dealt cards', () => {
    const without = Knowledge.corporation(CardName.POINT_LUNA, econ()) ?? 0;
    player.dealtProjectCards.push(...[CardName.SPONSORS, CardName.LUNAR_BEAM, CardName.EARTH_OFFICE].map((n) => {
      const card = newProjectCard(n);
      if (card === undefined) {
        throw new Error(`No card ${n}`);
      }
      return card;
    }));

    expect(Knowledge.corporation(CardName.POINT_LUNA, econ()) ?? 0).gt(without + 2);
  });

  it('values Valley Trust\'s free prelude', () => {
    const without = new Econ(Server.getPlayerModel(player), {...DEFAULT_PARAMS, knowledge: 0});

    expect(econ().corporationValue(CardName.VALLEY_TRUST)).gt(without.corporationValue(CardName.VALLEY_TRUST) + 10);
  });
});
