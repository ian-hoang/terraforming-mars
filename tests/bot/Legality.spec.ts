import {expect} from 'chai';
import {newCard} from '@/server/createCard';
import {IGame} from '@/server/IGame';
import {SmartPolicy} from '@/server/bot/policy';
import {BotView} from '@/server/bot/view';
import {CardName} from '@/common/cards/CardName';
import {Tag} from '@/common/cards/Tag';
import {InputResponse} from '@/common/inputs/InputResponse';
import {DEFAULT_PAYMENT_VALUES, Payment} from '@/common/inputs/Payment';
import {SpendableResource, SPENDABLE_RESOURCES} from '@/common/inputs/Spendable';
import {CardModel} from '@/common/models/CardModel';
import {PlayerInputModel, SelectProjectCardToPlayModel} from '@/common/models/PlayerInputModel';
import {Phase} from '@/common/Phase';
import {sum} from '@/common/utils/utils';
import {testGame} from '../TestGame';
import {TestPlayer} from '../TestPlayer';

const policy = new SmartPolicy();

/* What a player may pay with for `card`, a project card or a standard project, by what is printed on the cards. */
function waysToPay(player: TestPlayer, card: CardModel, input: SelectProjectCardToPlayModel): ReadonlyArray<SpendableResource> {
  const project = card.standardProjectCanPayWith;
  const tags = project === undefined ? newCard(card.name)?.tags ?? [] : [];
  const has = (...some: ReadonlyArray<Tag>) => some.some((tag) => tags.includes(tag));
  const ways: Partial<Record<SpendableResource, boolean>> = {
    megacredits: true,
    heat: input.paymentOptions.heat,
    steel: has(Tag.BUILDING) || project?.steel,
    titanium: has(Tag.SPACE) || project?.titanium,
    microbes: has(Tag.PLANT),
    floaters: has(Tag.VENUS),
    graphene: has(Tag.SPACE, Tag.CITY),
    kuiperAsteroids: project?.kuiperAsteroids,
    spireScience: project !== undefined && player.tableau.has(CardName.SPIRE),
  };
  return SPENDABLE_RESOURCES.filter((resource) => ways[resource] === true);
}

/* What is wrong with paying `payment` for something that costs `cost`, by the rules of the game's payment screen. */
function wrongWithPayment(player: TestPlayer, payment: Payment, cost: number): Array<string> {
  const values = {...DEFAULT_PAYMENT_VALUES, steel: player.getSteelValue(), titanium: player.getTitaniumValue()};
  const extra = sum(SPENDABLE_RESOURCES.map((r) => payment[r] * values[r])) - cost;
  const wrong = SPENDABLE_RESOURCES.filter((r) => payment[r] > 0 && extra >= values[r]).map((r) => `overspends ${r}`);
  return extra < 0 ? [...wrong, `pays ${-extra} too little`] : wrong;
}

/* What is wrong with `answer`, given what the game's own screen for `input` lets a person do. */
function wrongWith(player: TestPlayer, input: PlayerInputModel, answer: InputResponse): Array<string> {
  if (input.type === 'or' && answer.type === 'or') {
    const option = input.options[answer.index];
    return option === undefined ? [`option ${answer.index}`] : wrongWith(player, option, answer.response);
  }
  if ((input.type === 'and' || input.type === 'initialCards') && (answer.type === 'and' || answer.type === 'initialCards')) {
    return input.options.flatMap((option, i) => wrongWith(player, option, answer.responses[i]));
  }
  if (input.type === 'card' && answer.type === 'card') {
    const offered = input.cards.filter((card) => card.isDisabled !== true).map((card) => card.name);
    return [
      ...answer.cards.filter((name) => !offered.includes(name)).map((name) => `${name} is not on offer`),
      ...(answer.cards.length < input.min || answer.cards.length > input.max ? [`${answer.cards.length} cards`] : []),
      ...(input.selectBlueCardAction ? answer.cards.filter((name) => player.actionsThisGeneration.has(name)).map((name) => `${name} again`) : []),
    ];
  }
  if (input.type === 'projectCard' && answer.type === 'projectCard') {
    const card = input.cards.find((c) => c.name === answer.card);
    if (card === undefined || card.isDisabled === true) {
      return [`${answer.card} is not on offer`];
    }
    const ways = waysToPay(player, card, input);
    return [
      ...SPENDABLE_RESOURCES.filter((r) => answer.payment[r] > 0 && !ways.includes(r)).map((r) => `pays with ${r}`),
      ...wrongWithPayment(player, answer.payment, card.calculatedCost ?? 0),
    ];
  }
  if (input.type === 'payment' && answer.type === 'payment') {
    return wrongWithPayment(player, answer.payment, input.amount);
  }
  if (input.type === 'space' && answer.type === 'space') {
    return input.spaces.includes(answer.spaceId) ? [] : [`space ${answer.spaceId}`];
  }
  if (input.type === 'amount' && answer.type === 'amount') {
    return answer.amount >= input.min && answer.amount <= input.max ? [] : [`amount ${answer.amount}`];
  }
  return input.type === answer.type ? [] : [`a ${answer.type} answer to ${input.type}`];
}

/* The project cards in the piles, the hands and on the table, each once for every place it is in. */
function projectCards(game: IGame): Array<CardName> {
  const {drawPile, discardPile} = game.projectDeck;
  return [...drawPile, ...discardPile, ...game.players.flatMap((p) => [...p.cardsInHand, ...p.playedCards.asArray()])].map((card) => card.name);
}

describe('Legality', () => {
  for (const run of [
    {name: 'without expansions', options: {expansions: {corpera: true}, draftVariant: false}},
    {name: 'with Prelude and a draft', options: {expansions: {corpera: true, prelude: true}, draftVariant: true}},
    {name: 'with every official expansion', options: {
      expansions: {corpera: true, prelude: true, prelude2: true, venus: true, colonies: true, turmoil: true, promo: true},
      draftVariant: false,
    }},
  ] as const) {
    it('considers no move a person could not make, ' + run.name, () => {
      const [game, ...players] = testGame(2, {skipInitialCardSelection: false, ...run.options});
      const wrong: Array<string> = [];
      game.logIllegalState = (description) => wrong.push(description);

      while (game.phase !== Phase.END) {
        for (const player of players) {
          const {waitingFor} = BotView.of(player);
          if (waitingFor !== undefined && waitingFor.optional !== true) {
            const answers = policy.respond(BotView.of(player));
            wrong.push(...answers.flatMap((answer) => wrongWith(player, waitingFor, answer)));
            player.process(answers[0]);
          }
        }
        const cards = projectCards(game);
        expect(wrong).is.empty;
        expect(new Set(cards).size, 'a card in two places').eq(cards.length);
      }
    }).timeout(60000);
  }
});
