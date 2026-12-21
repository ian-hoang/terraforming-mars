import {PlayerViewModel} from '@/common/models/PlayerModel';
import {
  AndOptionsModel,
  OrOptionsModel,
  SelectAmountModel,
  PlayerInputModel,
  SelectCardModel,
  SelectInitialCardsModel,
  SelectProjectCardToPlayModel,
  SelectSpaceModel,
} from '@/common/models/PlayerInputModel';
import {InputResponse} from '@/common/inputs/InputResponse';
import {CardModel} from '@/common/models/CardModel';
import {CardName} from '@/common/cards/CardName';
import {Tag} from '@/common/cards/Tag';
import {SpaceBonus} from '@/common/boards/SpaceBonus';
import {SpaceModel} from '@/common/models/SpaceModel';
import {Units} from '@/common/Units';
import {SpaceId} from '@/common/Types';
import {ICorporationCard} from '@/server/cards/corporation/ICorporationCard';
import {Payment} from '@/common/inputs/Payment';
import {BoardView} from './board';
import {cardInfo} from './cards';
import {DEFAULT_PARAMS, Econ, Params} from './econ';
import {buildPayment, PayWith} from './payment';
import {mentions, titleText} from './text';

/* Something that can sit in a seat. Returns candidate answers, best first; runners fall back down the list. */
export type Policy = {
  readonly name: string;
  respond(view: PlayerViewModel): Array<InputResponse>;
};

/* One thing the bot could do on its turn, and what it thinks that's worth. */
export type Move = {
  label: string;
  /* Net value in M€: what it gains minus what it costs. Taken only if above the pass threshold. */
  value: number;
  /* Sort order among moves worth taking. Defaults to value. */
  priority?: number;
  response: InputResponse;
};

type Rng = () => number;

const STANDARD_PROJECT_VALUES: Record<string, (econ: Econ) => number> = {
  [CardName.POWER_PLANT_STANDARD_PROJECT]: (e) => e.production('energy'),
  [CardName.ASTEROID_STANDARD_PROJECT]: (e) => e.tempStep(),
  [CardName.AQUIFER_STANDARD_PROJECT]: (e) => e.ocean(),
  [CardName.GREENERY_STANDARD_PROJECT]: (e) => e.greenery(),
  [CardName.CITY_STANDARD_PROJECT]: (e) => e.city() + e.production('megacredits'),
  [CardName.AIR_SCRAPPING_STANDARD_PROJECT]: (e) => e.venusStep(),
  [CardName.BUFFER_GAS_STANDARD_PROJECT]: (e) => e.tr(),
  [CardName.BUILD_COLONY_STANDARD_PROJECT]: (e) => 6 + e.gensLeft,
};

/* The decision logic. `random` turns it into a baseline that makes legal but arbitrary choices. */
class Decider {
  private readonly econ: Econ;
  private readonly board: BoardView;
  private readonly view: PlayerViewModel;

  constructor(view: PlayerViewModel, params: Params, private readonly rng?: Rng) {
    this.view = view;
    this.econ = new Econ(view, params);
    this.board = new BoardView(view.game.spaces);
  }

  private get random(): boolean {
    return this.rng !== undefined;
  }

  private shuffle<T>(list: Array<T>): Array<T> {
    if (this.rng === undefined) {
      return list;
    }
    const copy = [...list];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(this.rng() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  }

  /* Ranks items by score, best first (or shuffles them, for the random baseline). */
  private rank<T>(items: Array<T>, score: (t: T) => number): Array<T> {
    if (this.random) {
      return this.shuffle(items);
    }
    return items
      .map((item) => ({item, s: score(item)}))
      .sort((a, b) => b.s - a.s)
      .map((x) => x.item);
  }

  public answer(input: PlayerInputModel): Array<InputResponse> {
    switch (input.type) {
    case 'or':
      return this.isActionMenu(input) ? this.actionMenu(input).map((m) => m.response) : this.orOptions(input);
    case 'and':
      if (input.options.length > 0 && input.options.every((o) => o.type === 'amount')) {
        return this.splitAmounts(input);
      }
      return [{type: 'and', responses: input.options.map((o) => this.first(o))}];
    case 'initialCards':
      return [this.initialCards(input)];
    case 'option':
      return [{type: 'option'}];
    case 'card':
      return this.selectCard(input);
    case 'projectCard':
      return this.projectCards(input).map((m) => m.response);
    case 'space':
      return this.spaces(input).map((spaceId) => ({type: 'space', spaceId}));
    case 'player':
      return this.rank([...input.players], (c) => {
        if (c === this.view.color) {
          return -100;
        }
        return this.view.players.find((p) => p.color === c)?.victoryPointsBreakdown.total ?? 0;
      }).map((player) => ({type: 'player', player}));
    case 'amount':
      return [{type: 'amount', amount: input.max}, {type: 'amount', amount: input.min}];
    case 'payment':
      return [{type: 'payment', payment: this.payment(input.amount, {
        steel: input.paymentOptions.steel,
        titanium: input.paymentOptions.titanium,
        heat: input.paymentOptions.heat,
      })}];
    case 'productionToLose':
      return [{type: 'productionToLose', units: this.productionToLose(input.payProduction.cost, input.payProduction.units)}];
    case 'resource':
      return this.rank([...input.include], (r) => this.econ.unit(r)).map((resource) => ({type: 'resource', resource}));
    case 'resources': {
      const best = this.rank(['plants', 'titanium', 'steel', 'heat', 'energy', 'megacredits'] as Array<keyof Units>, (r) => this.econ.unit(r));
      return best.map((r) => ({type: 'resources', units: {...Units.EMPTY, [r]: input.count}}));
    }
    case 'colony':
      return this.rank([...input.coloniesModel], (c) => c.trackPosition).map((c) => ({type: 'colony', colonyName: c.name}));
    case 'delegate':
      return this.rank([...input.players], (c) => (c === this.view.color ? 1 : 0)).map((player) => ({type: 'delegate', player}));
    case 'party':
      return input.parties.map((partyName) => ({type: 'party', partyName}));
    case 'globalEvent':
      return input.globalEventNames.map((globalEventName) => ({type: 'globalEvent', globalEventName}));
    case 'aresGlobalParameters':
      return [{type: 'aresGlobalParameters', response: {lowOceanDelta: 0, highOceanDelta: 0, temperatureDelta: 0, oxygenDelta: 0}}];
    case 'claimedUndergroundToken':
      return [{type: 'claimedUndergroundToken', selected: input.tokens.slice(0, input.min).map((_, i) => i)}];
    case 'deltaProject':
      return input.validSteps.map((amount) => ({type: 'deltaProject', amount}));
    }
  }

  private first(input: PlayerInputModel): InputResponse {
    const answers = this.answer(input);
    if (answers.length === 0) {
      throw new Error(`No answer for input type ${input.type}`);
    }
    return answers[0];
  }

  // ---------- The main turn ----------

  private isActionMenu(input: OrOptionsModel): boolean {
    const title = titleText(input.title);
    return title === 'Take your first action' || title === 'Take your next action';
  }

  /* Every move on offer this turn, best first. Passing is always in the list. */
  public actionMenu(input: OrOptionsModel): Array<Move> {
    const econ = this.econ;
    const moves: Array<Move> = [];
    let pass: Move | undefined;
    const wrap = (index: number, response: InputResponse): InputResponse => ({type: 'or', index, response});

    input.options.forEach((opt, i) => {
      const title = titleText(opt.title);
      if (opt.type === 'projectCard') {
        for (const m of this.projectCards(opt)) {
          moves.push({...m, response: wrap(i, m.response)});
        }
      } else if (opt.type === 'card' && opt.selectBlueCardAction) {
        for (const c of opt.cards) {
          if (c.isDisabled) {
            continue;
          }
          moves.push({label: `action: ${c.name}`, value: this.actionNow(c), response: wrap(i, {type: 'card', cards: [c.name]})});
        }
      } else if (opt.type === 'card' && mentions(title, 'sell patents')) {
        const sell = this.cardsToSell(opt);
        if (sell.cards.length > 0) {
          moves.push({label: `sell ${sell.cards.length} cards`, value: sell.value, response: wrap(i, {type: 'card', cards: sell.cards})});
        }
      } else if (opt.type === 'space') {
        const spaces = this.spaces(opt);
        if (spaces.length > 0) {
          const value = econ.greenery() + this.placementValue(this.board.get(spaces[0]), 'greenery');
          moves.push({label: 'plants -> greenery', value: value, response: wrap(i, {type: 'space', spaceId: spaces[0]})});
        }
      } else if (opt.type === 'option') {
        if (mentions(title, 'pass for this generation')) {
          pass = {label: 'pass', value: econ.params.playThreshold, response: wrap(i, {type: 'option'})};
        } else if (mentions(title, 'end turn')) {
          moves.push({label: 'end turn', value: -1, response: wrap(i, {type: 'option'})});
        } else if (mentions(title, 'heat into temperature')) {
          moves.push({label: 'heat -> temperature', value: econ.tempStep() - 0.1, response: wrap(i, {type: 'option'})});
        } else {
          moves.push({label: title, value: 0.5, response: wrap(i, {type: 'option'})});
        }
      } else if (opt.type === 'or' && mentions(title, 'claim a milestone')) {
        opt.options.forEach((m, j) => {
          moves.push({
            label: `milestone: ${titleText(m.title)}`,
            value: 5 * econ.vp() - 8 * econ.moneyWeight(),
            response: wrap(i, {type: 'or', index: j, response: {type: 'option'}}),
          });
        });
      } else if (opt.type === 'or' && mentions(title, 'fund an award')) {
        const cost = Number(/\((\d+)/.exec(title)?.[1] ?? 20);
        opt.options.forEach((a, j) => {
          const name = titleText(a.title);
          moves.push({
            label: `award: ${name}`,
            value: this.awardValue(name) - cost * econ.moneyWeight(),
            response: wrap(i, {type: 'or', index: j, response: {type: 'option'}}),
          });
        });
      } else if (opt.type === 'or' && mentions(titleText(opt.title), 'undo')) {
        // Never undo.
      } else {
        // Trades, delegates, CEO actions and other expansion moves: worth trying, cheaply.
        const answers = this.answer(opt);
        if (answers.length > 0) {
          moves.push({label: title || opt.type, value: 1, response: wrap(i, answers[0])});
        }
      }
    });

    if (this.rng !== undefined) {
      const shuffled = this.shuffle(moves);
      // Pass about a fifth of the time, otherwise do something arbitrary.
      if (pass !== undefined) {
        const at = this.rng() < 0.2 ? 0 : shuffled.length;
        shuffled.splice(at, 0, pass);
      }
      return shuffled;
    }
    const threshold = pass?.value ?? econ.params.playThreshold;
    const worthIt = moves.filter((m) => m.value > threshold);
    const rest = moves.filter((m) => m.value <= threshold);
    worthIt.sort((a, b) => (b.priority ?? b.value) - (a.priority ?? a.value));
    rest.sort((a, b) => b.value - a.value);
    return pass === undefined ? [...worthIt, ...rest] : [...worthIt, pass, ...rest];
  }

  /* Value of using a blue card's action right now. */
  private actionNow(c: CardModel): number {
    const info = cardInfo(c.name);
    if (info === undefined) {
      return 1;
    }
    if (info.actionBehavior !== undefined) {
      // Right now the resources are either there or not (the server only offers actions you can afford).
      return info.actionBehavior.or === undefined ?
        this.econ.behavior(info.actionBehavior, info) :
        Math.max(...info.actionBehavior.or.behaviors.map((b) => this.econ.behavior(b, info)));
    }
    // Unknown actions are usually good (that's why they're on the card), but not always.
    return 2;
  }

  private awardValue(name: string): number {
    const award = this.view.game.awards.find((a) => a.name === name);
    if (award === undefined) {
      return 0;
    }
    const econ = this.econ;
    const mine = award.scores.find((s) => s.color === this.view.color)?.score ?? 0;
    const others = award.scores.filter((s) => s.color !== this.view.color).map((s) => s.score);
    const best = others.length > 0 ? Math.max(...others) : 0;
    const margin = mine - best;
    let winChance = margin > 0 ? Math.min(0.95, 0.6 + 0.1 * margin) : margin === 0 ? 0.4 : Math.max(0, 0.2 + 0.1 * margin);
    // Leads are fragile with lots of game left.
    if (econ.gensLeft > econ.params.awardHorizon) {
      winChance *= 0.6;
    }
    const swing = econ.opponents.length === 1 ? 5 * (1 + econ.attack()) : 5;
    return (winChance - 0.4) * swing * econ.vp() + (winChance > 0.5 ? 2 : 0);
  }

  private cardsToSell(input: SelectCardModel): {cards: Array<CardName>, value: number} {
    const econ = this.econ;
    const lastGen = econ.gensLeft < 0.5;
    const junk = input.cards
      .map((c) => ({name: c.name, keep: lastGen ? -1 : econ.cardPotential(c.name, c.calculatedCost)}))
      .filter((c) => c.keep < -3)
      .slice(0, input.max);
    if (junk.length < input.min) {
      return {cards: [], value: 0};
    }
    // Selling is a last resort: only worth it in the final generation or when the hand is clogged.
    const value = lastGen ? 0.1 * junk.length : junk.length - 4;
    return {cards: junk.map((c) => c.name), value};
  }

  // ---------- Playing cards ----------

  private payWithFor(c: CardModel, input: SelectProjectCardToPlayModel): PayWith {
    const info = cardInfo(c.name);
    const tags = info?.tags ?? [];
    const sp = c.standardProjectCanPayWith;
    return {
      steel: tags.includes(Tag.BUILDING) || sp?.steel === true,
      titanium: tags.includes(Tag.SPACE) || sp?.titanium === true,
      heat: input.paymentOptions.heat === true,
    };
  }

  private payment(amount: number, payWith: PayWith): Payment {
    return buildPayment(amount, payWith, this.econ.me) ?? {...Payment.EMPTY, megacredits: Math.min(amount, this.econ.me.megacredits)};
  }

  /*
   * What a payment actually costs me: steel and titanium at what they're worth to me, and everything scaled
   * down as the end of the game approaches and leftover resources become worthless.
   */
  private paymentCost(p: Payment): number {
    const e = this.econ;
    const raw = p.megacredits + p.steel * e.unit('steel') + p.titanium * e.unit('titanium') + p.heat * e.unit('heat');
    return raw * e.moneyWeight();
  }

  public projectCards(input: SelectProjectCardToPlayModel): Array<Move> {
    const econ = this.econ;
    const isStandardProjects = mentions(titleText(input.title), 'standard project');
    const moves: Array<Move> = [];
    for (const c of input.cards) {
      if (c.isDisabled) {
        continue;
      }
      const cost = c.calculatedCost ?? 0;
      const payment = buildPayment(cost, this.payWithFor(c, input), econ.me);
      if (payment === undefined) {
        continue;
      }
      let gross: number;
      if (isStandardProjects || STANDARD_PROJECT_VALUES[c.name] !== undefined) {
        gross = STANDARD_PROJECT_VALUES[c.name]?.(econ) ?? 0;
      } else {
        const info = cardInfo(c.name);
        gross = info === undefined ? 0 : econ.cardValue(info);
      }
      const value = gross - this.paymentCost(payment);
      // When money is about to become worthless, buy the most points per M€ first.
      const priority = econ.moneyWeight() < 0.5 ? 10 * gross / (cost + 1) : value;
      moves.push({label: `play ${c.name}`, value, priority, response: {type: 'projectCard', card: c.name, payment}});
    }
    if (this.random) {
      return this.shuffle(moves);
    }
    return moves.sort((a, b) => (b.priority ?? b.value) - (a.priority ?? a.value));
  }

  // ---------- Choosing cards ----------

  private initialCards(input: SelectInitialCardsModel): InputResponse {
    const econ = this.econ;
    let budget = 42;
    let cardCost = 3;
    const responses: Array<InputResponse> = [];
    for (const opt of input.options) {
      if (opt.type !== 'card') {
        responses.push(this.first(opt));
        continue;
      }
      const title = titleText(opt.title);
      if (mentions(title, 'corporation')) {
        const [corp] = this.rank([...opt.cards], (c) => econ.corporationValue(c.name));
        const corpCard = cardInfo(corp.name)?.card as ICorporationCard | undefined;
        budget = corpCard?.startingMegaCredits ?? 42;
        cardCost = corpCard?.cardCost ?? 3;
        responses.push({type: 'card', cards: [corp.name]});
      } else if (mentions(title, 'prelude')) {
        const picks = this.rank([...opt.cards], (c) => econ.preludeValue(c.name)).slice(0, opt.max);
        responses.push({type: 'card', cards: picks.map((c) => c.name)});
      } else if (mentions(title, 'initial cards', 'project')) {
        responses.push({type: 'card', cards: this.cardsToBuy(opt, budget - 10, cardCost)});
      } else {
        responses.push({type: 'card', cards: this.rank([...opt.cards], () => 0).slice(0, Math.max(opt.min, 1)).map((c) => c.name)});
      }
    }
    return {type: 'initialCards', responses};
  }

  private cardsToBuy(input: SelectCardModel, budget: number, cardCost: number): Array<CardName> {
    const econ = this.econ;
    const ranked = this.rank([...input.cards], (c) => econ.cardPotential(c.name));
    const chosen: Array<CardName> = [];
    let spent = 0;
    // Each card already in hand makes another one less likely to get played.
    const handPenalty = Math.max(0, econ.me.cardsInHandNbr - 6) * 0.5;
    for (const c of ranked) {
      if (chosen.length >= input.max || spent + cardCost > budget) {
        break;
      }
      const potential = econ.cardPotential(c.name);
      if (!this.random && potential - cardCost * econ.moneyWeight() < econ.params.buyThreshold + handPenalty + chosen.length * 0.5) {
        break;
      }
      if (this.rng !== undefined && this.rng() < 0.5) {
        continue;
      }
      chosen.push(c.name);
      spent += cardCost;
    }
    while (chosen.length < input.min) {
      const next = ranked.find((c) => !chosen.includes(c.name));
      if (next === undefined) {
        break;
      }
      chosen.push(next.name);
    }
    return chosen;
  }

  private selectCard(all: SelectCardModel): Array<InputResponse> {
    // Greyed-out cards are shown for information only.
    const input = {...all, cards: all.cards.filter((c) => !c.isDisabled)};
    const econ = this.econ;
    const title = titleText(input.title);
    const respond = (cards: Array<CardModel>): InputResponse => ({type: 'card', cards: cards.map((c) => c.name)});
    const count = Math.max(input.min, Math.min(input.max, 1));

    if (mentions(title, 'to buy')) {
      return [{type: 'card', cards: this.cardsToBuy(input, econ.me.megacredits, econ.me.cardCost)}];
    }
    if (mentions(title, 'keep and pass', 'to keep')) {
      const best = this.rank([...input.cards], (c) => econ.cardPotential(c.name));
      return [respond(best.slice(0, count))];
    }
    if (mentions(title, 'add')) {
      // Put resources where they score VP.
      const best = this.rank([...input.cards], (c) => econ.resourceOnCard(cardInfo(c.name)) + (c.resources ?? 0) * 0.01);
      return best.slice(0, 3).map((c) => respond([c]));
    }
    if (mentions(title, 'discard', 'remove', 'sell', 'lose')) {
      const worst = this.rank([...input.cards], (c) => -econ.cardPotential(c.name));
      return [respond(worst.slice(0, count))];
    }
    const best = this.rank([...input.cards], (c) => {
      const info = cardInfo(c.name);
      return info === undefined ? 0 : econ.cardValue(info);
    });
    return [respond(best.slice(0, count)), respond(best.slice(-count))];
  }

  // ---------- Generic choices ----------

  private orOptions(input: OrOptionsModel): Array<InputResponse> {
    const scored = input.options.map((opt, index) => {
      const title = titleText(opt.title);
      let score = 0;
      if (mentions(title, 'do not', 'don\'t', 'skip', 'do nothing', 'none')) {
        score -= 5;
      }
      const harmful = mentions(title, 'remove', 'lose', 'decrease', 'steal');
      const me = this.econ.me;
      const warnings = opt.type === 'option' ? opt.warnings ?? [] : [];
      if (warnings.some((w) => String(w).startsWith('removeOwn'))) {
        score -= 10;
      } else if (harmful && (mentions(title, me.name) || mentions(title, me.color))) {
        score -= 4;
      } else if (harmful && this.econ.opponents.some((p) => mentions(title, p.name) || mentions(title, p.color))) {
        score += 2;
      }
      if (mentions(title, 'gain', 'increase', 'add', 'draw')) {
        score += 1;
      }
      // Earlier options are the game's default.
      score -= index * 0.01;
      return {opt, index, score};
    });
    const ranked = this.rank(scored, (s) => s.score);
    const result: Array<InputResponse> = [];
    for (const s of ranked) {
      try {
        result.push({type: 'or', index: s.index, response: this.first(s.opt)});
      } catch {
        // Skip options the bot can't answer.
      }
    }
    return result;
  }

  /*
   * Answers "split N across these counters" inputs, like gaining N resources of your choice or paying heat
   * partly with floaters. Candidates must add up exactly (or cover the cost without overspending).
   */
  private splitAmounts(input: AndOptionsModel): Array<InputResponse> {
    const kids = input.options as Array<SelectAmountModel>;
    const title = titleText(input.title);
    const target = Number(/(\d+)/.exec(title)?.[1] ?? NaN);
    const respond = (amounts: ReadonlyArray<number>): InputResponse =>
      ({type: 'and', responses: amounts.map((amount) => ({type: 'amount', amount}))});
    if (isNaN(target)) {
      return [respond(kids.map((k) => k.max)), respond(kids.map((k) => k.min))];
    }
    const gaining = !mentions(title, 'spend', 'pay');
    const weight = kids.map((k) => (/2 heat each/i.test(titleText(k.title)) ? 2 : 1));
    const unitValue = kids.map((k) => {
      const name = titleText(k.title).toLowerCase();
      const unit = (['megacredits', 'steel', 'titanium', 'plants', 'energy', 'heat'] as const).find((u) => name.startsWith(u));
      return unit === undefined ? 1.5 : this.econ.unit(unit);
    });
    const valid = (a: ReadonlyArray<number>) => {
      const total = a.reduce((acc, x, i) => acc + x * weight[i], 0);
      if (gaining) {
        return total === target;
      }
      return total >= target && a.every((x, i) => x === 0 || total - weight[i] < target);
    };
    const candidates: Array<Array<number>> = [];
    if (kids.length <= 3) {
      const walk = (i: number, acc: Array<number>) => {
        if (i === kids.length) {
          if (valid(acc)) {
            candidates.push([...acc]);
          }
          return;
        }
        for (let x = kids[i].min; x <= Math.min(kids[i].max, target); x++) {
          walk(i + 1, [...acc, x]);
        }
      };
      walk(0, []);
    } else {
      kids.forEach((k, i) => {
        if (k.max >= target) {
          const a = kids.map((kid) => kid.min);
          a[i] = target;
          if (valid(a)) {
            candidates.push(a);
          }
        }
      });
    }
    // Gaining: take the most valuable mix. Spending: give up the least valuable mix.
    const worth = (a: ReadonlyArray<number>) => a.reduce((acc, x, i) => acc + x * unitValue[i], 0);
    const ranked = this.rank(candidates, (a) => (gaining ? worth(a) : -worth(a)));
    return ranked.length > 0 ? ranked.map(respond) : [respond(kids.map((k) => k.max))];
  }

  private productionToLose(cost: number, production: Units): Units {
    const lose = {...Units.EMPTY};
    let remaining = cost;
    const order: Array<keyof Units> = ['heat', 'energy', 'plants', 'steel', 'titanium', 'megacredits'];
    for (const r of order) {
      const available = r === 'megacredits' ? production[r] + 5 : production[r];
      const take = Math.max(0, Math.min(available, remaining));
      lose[r] = take;
      remaining -= take;
    }
    return lose;
  }

  // ---------- Tile placement ----------

  private tileKind(title: string): 'greenery' | 'city' | 'ocean' | 'other' {
    if (mentions(title, 'greenery', 'plants')) {
      return 'greenery';
    }
    if (mentions(title, 'city')) {
      return 'city';
    }
    if (mentions(title, 'ocean')) {
      return 'ocean';
    }
    return 'other';
  }

  private spaces(input: SelectSpaceModel): Array<SpaceId> {
    const kind = this.tileKind(titleText(input.title));
    return this.rank([...input.spaces], (id) => this.placementValue(this.board.get(id), kind));
  }

  /* Extra value of putting a tile of this kind on this space, on top of the tile's own value. */
  private placementValue(space: SpaceModel | undefined, kind: 'greenery' | 'city' | 'ocean' | 'other'): number {
    if (space === undefined) {
      return 0;
    }
    const econ = this.econ;
    const me = this.view.color;
    let v = 0;
    for (const bonus of space.bonus) {
      switch (bonus) {
      case SpaceBonus.TITANIUM: v += econ.unit('titanium'); break;
      case SpaceBonus.STEEL: v += econ.unit('steel'); break;
      case SpaceBonus.PLANT: v += econ.unit('plants'); break;
      case SpaceBonus.HEAT: v += econ.unit('heat'); break;
      case SpaceBonus.DRAW_CARD: v += econ.cardDraw(); break;
      case SpaceBonus.MEGACREDITS: v += 1; break;
      default: v += 0.5;
      }
    }
    const adjacent = this.board.adjacent(space.id);
    for (const adj of adjacent) {
      if (this.board.isOcean(adj)) {
        v += 2;
      }
      if (kind === 'greenery' && this.board.isCity(adj)) {
        // Greeneries score for the city owner.
        v += adj.color === me ? econ.vp() : -econ.vp() * econ.attack();
      }
      if (kind === 'city') {
        if (this.board.isGreenery(adj)) {
          v += econ.vp();
        } else if (this.board.isEmptyLand(adj)) {
          // Room for future greeneries around the city.
          v += econ.vp() * 0.3;
        }
      }
      if (kind === 'greenery' && adj.color === me) {
        // Keep my territory together.
        v += 0.3;
      }
      if (kind === 'ocean' && adj.color !== undefined && adj.color !== me) {
        // Oceans next to opponents pay them later.
        v -= 0.5;
      }
    }
    return v;
  }
}

/* The real bot: picks moves by estimating their value in M€. */
export class SmartPolicy implements Policy {
  constructor(public readonly params: Params = DEFAULT_PARAMS, public readonly name = 'smart') {}

  public respond(view: PlayerViewModel): Array<InputResponse> {
    if (view.waitingFor === undefined || view.waitingFor.optional === true) {
      return [];
    }
    return new Decider(view, this.params).answer(view.waitingFor);
  }

  /* The bot's ranked view of its turn, for explaining what it's thinking. */
  public explain(view: PlayerViewModel): Array<Move> {
    const input = view.waitingFor;
    if (input === undefined || input.type !== 'or') {
      return [];
    }
    return new Decider(view, this.params).actionMenu(input);
  }
}

/* A baseline that makes legal but arbitrary moves. Anything decent should crush it. */
export class RandomPolicy implements Policy {
  public readonly name = 'random';
  private state: number;

  constructor(seed = 1) {
    this.state = seed;
  }

  private next = (): number => {
    // Mulberry32: small, fast, seedable.
    this.state = (this.state + 0x6D2B79F5) | 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  public respond(view: PlayerViewModel): Array<InputResponse> {
    if (view.waitingFor === undefined || view.waitingFor.optional === true) {
      return [];
    }
    return new Decider(view, DEFAULT_PARAMS, this.next).answer(view.waitingFor);
  }
}
