import {expect} from 'chai';
import {Picks} from '@/server/bot/picks';
import {DEFAULT_PARAMS, Econ, Params} from '@/server/bot/econ';
import {Server} from '@/server/models/ServerModel';
import {CardName} from '@/common/cards/CardName';
import {Tag} from '@/common/cards/Tag';
import {SelectCardModel, SelectInitialCardsModel} from '@/common/models/PlayerInputModel';
import {MAX_TEMPERATURE} from '@/common/constants';
import {InputResponse} from '@/common/inputs/InputResponse';
import {testGame} from '../TestGame';
import {TestPlayer} from '../TestPlayer';
import {setTemperature} from '../TestingUtils';

describe('Picks', () => {
  const params = {...DEFAULT_PARAMS, picks: 1};

  function picksFor(player: TestPlayer, knobs: Partial<Params> = {}): Picks {
    return new Picks(new Econ(Server.getPlayerModel(player), {...params, ...knobs}));
  }

  /* The opening answer for a deal of these corporations and project cards, with UNMI Contractor and Donation as preludes. */
  function openingFor(corporations: ReadonlyArray<CardName>, cards: ReadonlyArray<CardName>, knobs: Partial<Params> = {}): InputResponse | undefined {
    const [/* game */, player] = testGame(2, {skipInitialCardSelection: false, expansions: {prelude: true}});
    const view = Server.getPlayerModel(player);
    const input = view.waitingFor as SelectInitialCardsModel;
    const [corporationsInput, preludes, projects] = input.options.map((o) => o as SelectCardModel);
    const opening: SelectInitialCardsModel = {
      ...input,
      options: [
        {...corporationsInput, cards: corporations.map((name) => ({name}))},
        {...preludes, cards: [{name: CardName.UNMI_CONTRACTOR}, {name: CardName.DONATION}]},
        {...projects, cards: cards.map((name) => ({name}))},
      ],
    };
    return new Picks(new Econ(view, {...params, ...knobs})).openings(opening)[0];
  }

  /* The corporation and the project cards an opening answer keeps. */
  function kept(answer: InputResponse | undefined): {corporation: string, cards: ReadonlyArray<string>} {
    if (answer?.type !== 'initialCards') {
      expect.fail('no opening package');
    }
    const [corporation, /* preludes */, cards] = answer.responses.map((r) => (r.type === 'card' ? r.cards : []));
    return {corporation: corporation[0], cards};
  }

  function selectCard(title: string, cards: ReadonlyArray<CardName>, min: number, max: number): SelectCardModel {
    return {
      type: 'card',
      title,
      buttonLabel: 'Save',
      cards: cards.map((name) => ({name})),
      min,
      max,
      showOnlyInLearnerMode: false,
      selectBlueCardAction: false,
      showOwner: false,
      showSelectAll: false,
    };
  }

  it('chooses an opening package the game accepts', () => {
    const [/* game */, player] = testGame(2, {skipInitialCardSelection: false, expansions: {prelude: true}});
    const view = Server.getPlayerModel(player);
    const input = view.waitingFor as SelectInitialCardsModel;
    const answer = new Picks(new Econ(view, params)).openings(input)[0];
    expect(answer?.type).eq('initialCards');
    if (answer?.type !== 'initialCards') {
      return;
    }
    expect(answer.responses).has.length(input.options.length);
    expect(answer.responses.map((r) => (r.type === 'card' ? r.cards.length : -1)).slice(0, 2)).deep.eq([1, 2]);
    expect(() => player.process(answer)).does.not.throw();
  });

  it('keeps no more starting cards than the corporation itself pays for', () => {
    const [/* game */, player] = testGame(2, {skipInitialCardSelection: false, expansions: {prelude: true}});
    const view = Server.getPlayerModel(player);
    const input = view.waitingFor as SelectInitialCardsModel;
    const [corporations, preludes, projects] = input.options.map((o) => o as SelectCardModel);
    const good = [
      CardName.MANGROVE, CardName.MINING_RIGHTS, CardName.LUNAR_BEAM, CardName.INDUSTRIAL_MICROBES, CardName.TREES,
      CardName.VIRAL_ENHANCERS, CardName.RELEASE_OF_INERT_GASES, CardName.DECOMPOSERS, CardName.SPONSORS,
      CardName.MEDIA_GROUP,
    ];
    const opening: SelectInitialCardsModel = {
      ...input,
      options: [
        {...corporations, cards: [{name: CardName.PHOBOLOG}]},
        {...preludes, cards: [{name: CardName.UNMI_CONTRACTOR}, {name: CardName.DONATION}]},
        {...projects, cards: good.map((name) => ({name}))},
      ],
    };

    const answer = new Picks(new Econ(view, params)).openings(opening)[0];
    if (answer?.type !== 'initialCards') {
      expect.fail('no opening package');
    }
    const kept = answer.responses[2];

    expect(kept.type === 'card' ? kept.cards.length : -1).within(1, 7);
  });

  it('keeps a card the opponent wants rather than pass it', () => {
    const [game, player, player2] = testGame(2);
    // With the temperature finished, Underground Detonations is of no use to the bot.
    setTemperature(game, MAX_TEMPERATURE);
    player2.tagsForTest = {[Tag.SCIENCE]: 6};
    const input = selectCard('Select a card to keep and pass the rest to blue', [CardName.UNDERGROUND_DETONATIONS, CardName.MASS_CONVERTER], 1, 1);
    expect(picksFor(player).draft(input)).deep.eq([CardName.MASS_CONVERTER]);
  });

  it('has no opinion on prompts that are not a draft', () => {
    const [/* game */, player] = testGame(2);
    const input = selectCard('Select a card to keep', [CardName.UNDERGROUND_DETONATIONS, CardName.MASS_CONVERTER], 1, 1);
    expect(picksFor(player).draft(input)).is.undefined;
  });

  it('buys no more than the money allows', () => {
    const [/* game */, player] = testGame(2);
    const offer = [CardName.EARTH_OFFICE, CardName.SPONSORS, CardName.BUSINESS_CONTACTS, CardName.ACQUIRED_COMPANY];
    const input = selectCard('Select card(s) to buy', offer, 0, 4);
    expect(picksFor(player).buy(input, 3, 3)?.length).lessThanOrEqual(1);
  });

  it('drops a card the opening book marks down from the opening hand', () => {
    const cards = [CardName.WATER_IMPORT_FROM_EUROPA, CardName.SPONSORS, CardName.MEDIA_GROUP, CardName.TREES];
    const unbooked = kept(openingFor([CardName.SATURN_SYSTEMS], cards, {book: 0}));
    const booked = kept(openingFor([CardName.SATURN_SYSTEMS], cards, {book: 1}));

    expect(unbooked.cards).includes(CardName.WATER_IMPORT_FROM_EUROPA);
    expect(booked.cards).does.not.include(CardName.WATER_IMPORT_FROM_EUROPA);
    expect(booked.cards).includes(CardName.SPONSORS);
  });

  it('lets the opening book change the corporation', () => {
    const cards = [CardName.SPONSORS, CardName.MEDIA_GROUP, CardName.TREES, CardName.BUSINESS_CONTACTS];

    expect(kept(openingFor([CardName.PHOBOLOG, CardName.VITOR], cards, {book: 0})).corporation).eq(CardName.PHOBOLOG);
    expect(kept(openingFor([CardName.PHOBOLOG, CardName.VITOR], cards, {book: 1})).corporation).eq(CardName.VITOR);
  });
});
