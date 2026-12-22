import {CardName} from '@/common/cards/CardName';
import {CardType} from '@/common/cards/CardType';
import {Tag} from '@/common/cards/Tag';
import {CardDiscount} from '@/common/cards/Types';
import {InputResponse} from '@/common/inputs/InputResponse';
import {CardModel} from '@/common/models/CardModel';
import {PlayerInputModel, SelectCardModel, SelectInitialCardsModel} from '@/common/models/PlayerInputModel';
import {PlayerViewModel, PublicPlayerModel} from '@/common/models/PlayerModel';
import {MAX_OCEAN_TILES, MAX_OXYGEN_LEVEL, MAX_TEMPERATURE, MAX_VENUS_SCALE} from '@/common/constants';
import {sum} from '@/common/utils/utils';
import {ICorporationCard} from '@/server/cards/corporation/ICorporationCard';
import {IPreludeCard} from '@/server/cards/prelude/IPreludeCard';
import {Econ} from './econ';
import {CardInfo, cardInfo} from './cards';
import {HAND_SHARE, OTHER_TAG_RATE, TAG_RATE} from './knowledge';
import {titleText, mentions} from './text';
import {OpeningBook} from './book';
import {BotView} from './view';

/* A card on offer, with the net value of holding it. */
type Candidate = {
  name: CardName;
  /* Net value of holding the card to play later, after paying to play it but before paying to buy it. */
  potential: number;
};

/* One choice of corporation and preludes, with the starting cards that go best with it. */
type Package = {
  corporation: CardName;
  preludes: ReadonlyArray<CardName>;
  cards: ReadonlyArray<CardName>;
  value: number;
};

/* A card a seat expects to play soon, with the chance it does. */
type Supply = {info: CardInfo, weight: number};

type UnitName = 'megacredits' | 'steel' | 'titanium' | 'plants' | 'energy' | 'heat';
const UNIT_NAMES: ReadonlyArray<UnitName> = ['megacredits', 'steel', 'titanium', 'plants', 'energy', 'heat'];

/* Chance that a card in hand, or one of the dealt cards at the opening, gets played soon enough to count. */
const HAND_WEIGHT = 0.6;
const DEALT_WEIGHT = 0.4;

/* Hand size above which each card in hand makes buying another less appealing. */
const HAND_FREE = 6;

/*
 * The bot's choices of cards to hold: the opening package, what to buy, and what to keep from a draft hand.
 *
 * Methods return nothing (undefined, or an empty list) when they have no opinion, and the policy's own logic decides.
 */
export class Picks {
  private readonly cardShifts = new Map<CardName, number>();
  /* The bot's own average estimate of the book's corporations, and of its preludes. */
  private corporationMean: number | undefined;
  private preludeMean: number | undefined;

  constructor(public readonly econ: Econ) {}

  /*
   * Chooses the corporation, the preludes and the starting cards together, best package first.
   *
   * Every corporation is tried with every pair of preludes, and each package gets the starting cards that suit it:
   * its discounts, its metals, its starting M€ after what the preludes pay or charge, its tags and the global
   * parameters its preludes raise.
   */
  public openings(input: SelectInitialCardsModel): Array<InputResponse> {
    let corporations: SelectCardModel | undefined;
    let preludes: SelectCardModel | undefined;
    let projects: SelectCardModel | undefined;
    for (const opt of input.options) {
      const title = titleText(opt.title);
      if (opt.type !== 'card') {
        return [];
      } else if (mentions(title, 'corporation')) {
        corporations = opt;
      } else if (mentions(title, 'prelude')) {
        preludes = opt;
      } else if (mentions(title, 'initial cards', 'project')) {
        projects = opt;
      } else {
        return [];
      }
    }
    if (corporations === undefined || projects === undefined) {
      return [];
    }
    const sets = preludes === undefined ? [[]] : Picks.choose(preludes.cards.map((c) => c.name), preludes.max);
    const packages: Array<Package> = [];
    for (const corp of corporations.cards) {
      for (const set of sets) {
        const p = this.package(corp.name, set, projects);
        if (p !== undefined) {
          packages.push(p);
        }
      }
    }
    packages.sort((a, b) => b.value - a.value);
    return packages.map((chosen) => {
      const responses = input.options.map((opt: PlayerInputModel): InputResponse => {
        if (opt === corporations) {
          return {type: 'card', cards: [chosen.corporation]};
        }
        if (opt === preludes) {
          return {type: 'card', cards: [...chosen.preludes]};
        }
        return {type: 'card', cards: [...chosen.cards]};
      });
      return {type: 'initialCards', responses};
    });
  }

  /* Every way to choose `k` items from `items`, in order. */
  private static choose<T>(items: ReadonlyArray<T>, k: number): Array<Array<T>> {
    if (k <= 0) {
      return [[]];
    }
    const result: Array<Array<T>> = [];
    items.forEach((item, i) => {
      for (const rest of Picks.choose(items.slice(i + 1), k - 1)) {
        result.push([item, ...rest]);
      }
    });
    return result;
  }

  /* Values a corporation and preludes together with the best starting cards for them. */
  private package(corporation: CardName, preludes: ReadonlyArray<CardName>, projects: SelectCardModel): Package | undefined {
    const corp = cardInfo(corporation);
    const pre = preludes.map((p) => cardInfo(p)).filter((p): p is CardInfo => p !== undefined);
    if (corp === undefined || pre.length !== preludes.length) {
      return undefined;
    }
    const view = Hypothesis.opening(this.econ.view, corp, pre);
    const econ = new Econ(view, this.econ.params);
    const me = view.thisPlayer;
    const discounts = [corp, ...pre].flatMap((c) => Picks.discounts(c));
    const holder = new Holder(econ, Holder.supplyOf(projects.cards, DEALT_WEIGHT));
    const metals = {steel: me.steel, titanium: me.titanium};
    const dealt = projects.cards
      .map((c) => cardInfo(c.name))
      .filter((info): info is CardInfo => info !== undefined)
      .map((info) => ({info, cost: Math.max(0, info.cost - Picks.discount(info, discounts))}))
      .map((x) => ({...x, shift: this.cardShift(x.info.name)}))
      .map((x) => ({...x, rough: holder.potential(x.info, Picks.metalCost(econ, x.info, x.cost, metals, false)) + x.shift}))
      .sort((a, b) => b.rough - a.rough);
    // The starting steel and titanium go to the best cards first.
    const candidates: Array<Candidate> = dealt.map((x) => ({
      name: x.info.name,
      potential: holder.potential(x.info, Picks.metalCost(econ, x.info, x.cost, metals, true)) + x.shift,
    }));
    const cardCost = me.cardCost;
    const budget = Math.min(me.megacredits - econ.params.openingReserve, Picks.cardMoney(corp));
    const cards = Picks.chooseCards(econ, candidates, budget, cardCost, projects.max, 0);
    let cardsValue = 0;
    cards.forEach((name, i) => {
      const potential = candidates.find((c) => c.name === name)?.potential ?? 0;
      cardsValue += potential - cardCost * econ.moneyWeight() - econ.params.pickStep * i;
    });
    const corpValue = this.econ.corporationValue(corporation) + this.corporationShift(corporation);
    const preludeValue = preludes.reduce((acc, p) => acc + this.econ.preludeValue(p) + this.preludeShift(p), 0);
    return {corporation, preludes, cards, value: corpValue + preludeValue + cardsValue};
  }

  /* Share of the way the bot's estimates move toward the opening book. The book is for 2-player games. */
  private get bookShare(): number {
    return this.econ.opponents.length === 1 ? this.econ.params.book : 0;
  }

  /*
   * M€ the opening book moves the bot's estimate of a card in its opening hand: toward what holding the card from
   * the start turned out to be worth.
   *
   * Only what experience adds for a card the book doesn't have.
   */
  private cardShift(name: CardName): number {
    let shift = this.cardShifts.get(name);
    if (shift === undefined) {
      const worth = OpeningBook.card(name);
      shift = (worth === undefined ? 0 : this.bookShare * (worth - this.econ.cardPotential(name))) + this.lesson(name);
      this.cardShifts.set(name, shift);
    }
    return shift;
  }

  /*
   * M€ the opening book moves the bot's estimate of a corporation: toward where the book puts it among the
   * corporations it has.
   *
   * Only what experience adds for a corporation the book doesn't have.
   */
  private corporationShift(name: CardName): number {
    const worth = OpeningBook.corporation(name);
    if (worth === undefined) {
      return this.lesson(name);
    }
    this.corporationMean ??= sum(OpeningBook.corporations.map((c) => this.econ.corporationValue(c))) / OpeningBook.corporations.length;
    return this.bookShare * (this.corporationMean + worth - this.econ.corporationValue(name)) + this.lesson(name);
  }

  /* M€ the opening book moves the bot's estimate of a prelude, as `corporationShift` does for a corporation. */
  private preludeShift(name: CardName): number {
    const worth = OpeningBook.prelude(name);
    if (worth === undefined) {
      return this.lesson(name);
    }
    this.preludeMean ??= sum(OpeningBook.preludes.map((p) => this.econ.preludeValue(p))) / OpeningBook.preludes.length;
    return this.bookShare * (this.preludeMean + worth - this.econ.preludeValue(name)) + this.lesson(name);
  }

  /* M€ experience adds to an opening pick. */
  private lesson(name: CardName): number {
    return this.econ.params.lessons[name]?.opening ?? 0;
  }

  /*
   * M€ the server lets a corporation spend on its starting cards: its own starting M€ (not what the preludes add),
   * Luna Trade Federation's titanium counted at 2 M€ each.
   */
  private static cardMoney(corp: CardInfo): number {
    if (corp.name === CardName.BEGINNER_CORPORATION) {
      return Infinity;
    }
    const money = (corp.card as ICorporationCard).startingMegaCredits;
    return corp.name === CardName.LUNA_TRADE_FEDERATION ? money + 20 : money;
  }

  /* The card discounts a corporation, prelude or other played card declares. */
  private static discounts(info: CardInfo): Array<CardDiscount> {
    const d = info.card.cardDiscount;
    if (d === undefined) {
      return [];
    }
    return Array.isArray(d) ? [...d] : [d as CardDiscount];
  }

  /* M€ off a card's printed cost from these discounts. */
  private static discount(info: CardInfo, discounts: ReadonlyArray<CardDiscount>): number {
    let off = 0;
    for (const d of discounts) {
      if (d.tag === undefined) {
        off += d.amount;
      } else if (info.tags.includes(d.tag)) {
        off += d.amount * (d.per === 'tag' ? info.tags.filter((t) => t === d.tag).length : 1);
      }
    }
    return off;
  }

  /*
   * Values paying `cost` for a card, with the steel or titanium in `metals` it takes counted at what `econ` thinks
   * they're worth.
   *
   * When `spend` is true, the metals used come out of `metals`.
   */
  private static metalCost(econ: Econ, info: CardInfo, cost: number, metals: {steel: number, titanium: number}, spend: boolean): number {
    const me = econ.me;
    let left = cost;
    let paid = 0;
    const use = (kind: 'steel' | 'titanium', rate: number) => {
      const n = Math.min(metals[kind], Math.floor(left / rate));
      left -= n * rate;
      paid += n * econ.unit(kind);
      if (spend) {
        metals[kind] -= n;
      }
    };
    if (info.tags.includes(Tag.SPACE)) {
      use('titanium', me.titaniumValue);
    }
    if (info.tags.includes(Tag.BUILDING)) {
      use('steel', me.steelValue);
    }
    return paid + left;
  }

  /*
   * Picks cards from `candidates` to buy at `cardCost` each, best first, within `budget` M€ and `max` cards.
   *
   * Stops at the first card that isn't worth its price plus `penalty`, plus a little more for each card already picked.
   */
  private static chooseCards(econ: Econ, candidates: ReadonlyArray<Candidate>, budget: number, cardCost: number, max: number, penalty: number): Array<CardName> {
    const ranked = [...candidates].sort((a, b) => b.potential - a.potential);
    const chosen: Array<CardName> = [];
    for (const c of ranked) {
      if (chosen.length >= max || (chosen.length + 1) * cardCost > budget) {
        break;
      }
      if (c.potential - cardCost * econ.moneyWeight() < econ.params.buyThreshold + penalty + chosen.length * econ.params.pickStep) {
        break;
      }
      chosen.push(c.name);
    }
    return chosen;
  }

  /*
   * Chooses which of the cards on offer to buy, with `budget` M€ to spend at `cardCost` each.
   *
   * A card that needs tags waits as long as the tags take to come, from the hand and at the usual pace.
   */
  public buy(input: SelectCardModel, budget: number, cardCost: number): Array<CardName> | undefined {
    const econ = this.econ;
    const holder = new Holder(econ, Holder.supplyOf(econ.view.cardsInHand, HAND_WEIGHT));
    const candidates = input.cards.map((c) => ({name: c.name, potential: this.holding(holder, c)}));
    const penalty = Math.max(0, econ.me.cardsInHandNbr - HAND_FREE) * econ.params.handStep;
    const chosen = Picks.chooseCards(econ, candidates, budget, cardCost, input.max, penalty);
    for (const c of [...candidates].sort((a, b) => b.potential - a.potential)) {
      if (chosen.length >= input.min) {
        break;
      }
      if (!chosen.includes(c.name)) {
        chosen.push(c.name);
      }
    }
    return chosen;
  }

  /* Net value of holding a card on offer, at what it will cost me with my discounts and metals. */
  private holding(holder: Holder, c: CardModel): number {
    const info = cardInfo(c.name);
    if (info === undefined) {
      return 0;
    }
    const me = this.econ.me;
    return holder.potential(info, Picks.metalCost(this.econ, info, c.calculatedCost ?? info.cost, {steel: me.steel, titanium: me.titanium}, false));
  }

  /*
   * Chooses the card to keep from a draft hand when the rest go to the only opponent.
   *
   * A pick is worth what holding the card is worth to me, if I'd buy it, less a share of what the opponent gets from
   * the best card passed, valued from what is public about them.
   */
  public draft(input: SelectCardModel): Array<CardName> | undefined {
    const econ = this.econ;
    const opponent = econ.opponents.length === 1 ? econ.opponents[0] : undefined;
    if (opponent === undefined || input.max !== 1 || input.cards.length < 2 || !mentions(titleText(input.title), 'pass the rest')) {
      return undefined;
    }
    const theirs = new Econ(Hypothesis.seat(econ.view, opponent), econ.params);
    const mineHolder = new Holder(econ, [
      ...Holder.supplyOf(econ.view.cardsInHand, HAND_WEIGHT),
      ...Holder.supplyOf(econ.view.draftedCards, DEALT_WEIGHT),
    ]);
    const theirHolder = new Holder(theirs, []);
    const theirDiscounts = opponent.tableau.flatMap((c) => {
      const info = cardInfo(c.name);
      return info === undefined ? [] : Picks.discounts(info);
    });
    const mine = new Map<CardName, number>();
    const denied = new Map<CardName, number>();
    for (const c of input.cards) {
      const info = cardInfo(c.name);
      if (info === undefined) {
        continue;
      }
      mine.set(c.name, this.holding(mineHolder, c) - econ.me.cardCost * econ.moneyWeight());
      const theirCost = Picks.metalCost(theirs, info, Math.max(0, info.cost - Picks.discount(info, theirDiscounts)),
        {steel: opponent.steel, titanium: opponent.titanium}, false);
      denied.set(c.name, Math.max(0, theirHolder.potential(info, theirCost) - opponent.cardCost * theirs.moneyWeight()));
    }
    const weight = econ.attack() * econ.params.denial;
    const score = (name: CardName) => {
      const passed = input.cards.filter((c) => c.name !== name).map((c) => denied.get(c.name) ?? 0);
      return Math.max(0, mine.get(name) ?? 0) - weight * Math.max(0, ...passed);
    };
    const best = [...input.cards].sort((a, b) => score(b.name) - score(a.name));
    return [best[0].name];
  }
}

/* What holding a card is worth to one seat, with its own estimate of how long tag requirements take to meet. */
class Holder {
  private free: Econ | undefined;

  /* `econ` values the cards; the tags of the cards in `supply` count toward requirements, by their chance of coming. */
  constructor(public readonly econ: Econ, private readonly supply: ReadonlyArray<Supply>) {}

  /* Lists the non-event cards in `cards`, each with the chance `weight` of being played soon. */
  public static supplyOf(cards: ReadonlyArray<CardModel>, weight: number): Array<Supply> {
    const result: Array<Supply> = [];
    for (const c of cards) {
      const info = cardInfo(c.name);
      if (info !== undefined && info.type !== CardType.EVENT) {
        result.push({info, weight});
      }
    }
    return result;
  }

  /*
   * Net value of holding the card to play once it can be played, after paying `cost` M€ for it.
   *
   * Same as `Econ.cardPotential`, except that a missing tag takes as long as the seat needs to play one, from the
   * supply first and then at the usual pace for that tag.
   */
  public potential(info: CardInfo, cost: number): number {
    const e = this.econ;
    const tagRequirements = info.card.requirements.filter((r) => r.tag !== undefined && r.max !== true);
    if (tagRequirements.length === 0) {
      return e.cardPotential(info.name, cost);
    }
    if (e.requirements(info).impossible) {
      return -10;
    }
    this.free ??= new Econ(Hypothesis.allTags(e.view), e.params);
    const rest = this.free.requirements(info);
    let delay = rest.impossible ? Infinity : rest.delay;
    for (const r of tagRequirements) {
      const tag = r.tag as Tag;
      let have = e.tagCount(tag);
      for (const s of this.supply) {
        if (s.info.name !== info.name) {
          have += s.weight * s.info.tags.filter((t) => t === tag).length;
        }
      }
      const deficit = (r.count ?? 1) - have;
      if (deficit > 0) {
        const rate = (TAG_RATE[tag] ?? OTHER_TAG_RATE) * (1 - HAND_SHARE);
        delay = Math.max(delay, deficit / rate);
      }
    }
    if (delay > e.gensLeft + 0.5) {
      return -10;
    }
    return e.heldValue(info, Math.max(0, e.gensLeft - delay), cost, delay);
  }
}

/* A seat's view of the game as it would stand in some other circumstances, for valuing cards there. */
class Hypothesis {
  /* Builds the same view with every tag requirement met, for the wait that comes from the other requirements. */
  public static allTags(view: PlayerViewModel): PlayerViewModel {
    const tags = {...view.thisPlayer.tags};
    for (const t of Object.values(Tag)) {
      tags[t] = (tags[t] ?? 0) + 30;
    }
    return BotView.with(view, {thisPlayer: BotView.with(view.thisPlayer, {tags})});
  }

  /* Builds the view from another player's seat, with only what is public: their hand is unknown, so empty. */
  public static seat(view: PlayerViewModel, player: PublicPlayerModel): PlayerViewModel {
    return BotView.with(view, {
      color: player.color,
      thisPlayer: player,
      cardsInHand: [],
      dealtCorporationCards: [],
      dealtPreludeCards: [],
      dealtProjectCards: [],
      dealtCeoCards: [],
      draftedCards: [],
      preludeCardsInHand: [],
      ceoCardsInHand: [],
      pickedCorporationCard: [],
      waitingFor: undefined,
    });
  }

  /*
   * Builds the view right after the opening: the corporation and preludes in the tableau, with their M€, declared
   * production, resources, tags, TR, metal values and global-parameter raises applied, and the dealt cards in hand.
   */
  public static opening(view: PlayerViewModel, corp: CardInfo, preludes: ReadonlyArray<CardInfo>): PlayerViewModel {
    const corpCard = corp.card as ICorporationCard;
    const me: PublicPlayerModel = {
      ...view.thisPlayer,
      tags: {...view.thisPlayer.tags},
      megacredits: corpCard.startingMegaCredits,
      cardCost: corpCard.cardCost ?? 3,
      tableau: [...view.thisPlayer.tableau, {name: corp.name}, ...preludes.map((p) => ({name: p.name}))],
    };
    const game = {...view.game};
    for (const card of [corp, ...preludes]) {
      const b = card.behavior;
      // Preludes that pay M€ declare it as stock; the ones that charge M€ only as a negative starting amount.
      if (card.type === CardType.PRELUDE && typeof b?.stock?.megacredits !== 'number') {
        me.megacredits += (card.card as IPreludeCard).startingMegaCredits ?? 0;
      }
      for (const t of card.tags) {
        me.tags[t] = (me.tags[t] ?? 0) + 1;
      }
      if (b === undefined) {
        continue;
      }
      for (const r of UNIT_NAMES) {
        const prod = b.production?.[r];
        if (typeof prod === 'number') {
          Hypothesis.addProduction(me, r, prod);
        }
        const stock = b.stock?.[r];
        if (typeof stock === 'number') {
          me[r] += stock;
        }
      }
      if (typeof b.tr === 'number') {
        me.terraformRating += b.tr;
      }
      me.titaniumValue += b.titaniumValue ?? 0;
      me.steelValue += b.steelValue ?? 0;
      game.temperature = Math.min(MAX_TEMPERATURE, game.temperature + 2 * (b.global?.temperature ?? 0));
      game.oxygenLevel = Math.min(MAX_OXYGEN_LEVEL, game.oxygenLevel + (b.global?.oxygen ?? 0) + (b.greenery !== undefined ? 1 : 0));
      game.venusScaleLevel = Math.min(MAX_VENUS_SCALE, game.venusScaleLevel + 2 * (b.global?.venus ?? 0));
      game.oceans = Math.min(MAX_OCEAN_TILES, game.oceans + (b.ocean !== undefined ? b.ocean.count ?? 1 : 0));
    }
    return {
      ...view,
      game,
      thisPlayer: me,
      players: view.players.map((p) => (p.color === me.color ? me : p)),
      cardsInHand: view.dealtProjectCards,
    };
  }

  /* Adds `n` to a player's production of one standard resource. */
  private static addProduction(p: PublicPlayerModel, r: UnitName, n: number): void {
    switch (r) {
    case 'megacredits': p.megacreditProduction += n; break;
    case 'steel': p.steelProduction += n; break;
    case 'titanium': p.titaniumProduction += n; break;
    case 'plants': p.plantProduction += n; break;
    case 'energy': p.energyProduction += n; break;
    case 'heat': p.heatProduction += n; break;
    }
  }
}
