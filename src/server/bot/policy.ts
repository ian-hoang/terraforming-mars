import {PlayerViewModel} from '@/common/models/PlayerModel';
import {
  AndOptionsModel,
  OrOptionsModel,
  SelectAmountModel,
  PlayerInputModel,
  SelectCardModel,
  SelectInitialCardsModel,
  SelectPartyModel,
  SelectColonyModel,
  SelectProjectCardToPlayModel,
  SelectSpaceModel,
} from '@/common/models/PlayerInputModel';
import {InputResponse} from '@/common/inputs/InputResponse';
import {CardModel} from '@/common/models/CardModel';
import {CardName} from '@/common/cards/CardName';
import {Tag} from '@/common/cards/Tag';
import {Units} from '@/common/Units';
import {SpaceId} from '@/common/Types';
import {ICorporationCard} from '@/server/cards/corporation/ICorporationCard';
import {IPreludeCard} from '@/server/cards/prelude/IPreludeCard';
import {TitledBehavior} from '@/server/behavior/Behavior';
import {DEFAULT_PAYMENT_VALUES, Payment} from '@/common/inputs/Payment';
import {FLOATERS_VALUE, GRAPHENE_VALUE, MICROBES_VALUE, MILESTONE_COST} from '@/common/constants';
import {Behavior} from '@/server/behavior/Behavior';
import {Countable} from '@/server/behavior/Countable';
import {BoardView} from './board';
import {CardInfo, cardInfo} from './cards';
import {DEFAULT_PARAMS, Econ, Params, TileKind} from './econ';
import {Raise} from './endgame';
import {Effect, Race} from './race';
import {MilestoneName} from '@/common/ma/MilestoneName';
import {CardType} from '@/common/cards/CardType';
import {CardResource} from '@/common/CardResource';
import {asArray} from '@/common/utils/utils';
import {buildPayment, PayWith} from './payment';
import {Picks} from './picks';
import {PartyName} from '@/common/turmoil/PartyName';
import {Phase} from '@/common/Phase';
import {ColonyModel} from '@/common/models/ColonyModel';
import {mentions, mentionsWord, titleText} from './text';

/* Something that can sit in a seat. Returns candidate answers, best first; runners fall back down the list. */
export type Policy = {
  readonly name: string;
  respond(view: PlayerViewModel): Array<InputResponse>;
  /* Like `respond`, but may leave out everything after the first answer to get there sooner. For simulations. */
  quick?(view: PlayerViewModel): Array<InputResponse>;
};

/* One thing the bot could do on its turn, and what it thinks that's worth. */
export type Move = {
  label: string;
  /* Net value in M€: what it gains minus what it costs. Taken only if above the pass threshold. */
  value: number;
  /* Sort order among moves worth taking. Defaults to value. */
  priority?: number;
  response: InputResponse;
  /* Global-parameter steps the move makes, for ending the game on purpose (or not). */
  raise?: Raise;
  /* M€ the move takes from the bank (heat paying as M€ included). */
  cash?: number;
  /* M€ the Reds charge for the move, where `effect` and `raise` don't tell: a card action's own raise. */
  tax?: number;
  /* What the move changes that milestones and awards count. */
  effect?: Effect;
  /* True when the move takes something from an opponent that the opponent could spend or protect first. */
  attack?: boolean;
};

/*
 * Priority bands for the end of the game: free steps toward ending it, contested moves, purchases, the paid steps
 * that end the game, and what waits for them.
 */
const FREE_STEP = 1700;
const CONTESTED = 1500;
const PURCHASE = 500;
const FINISHING = 400;
const AFTER_FINISHING = 200;

/*
 * Closing lead, in VP, below which the bot fills the tracks before its contested moves: with a thin lead, the
 * opponent's replies in between could turn the end-game model against closing.
 */
const THIN_LEAD = 10;

/* What selling patents before the last generation must overcome, in M€: it is a last resort for a clogged hand. */
const SELL_PENALTY = 4;

/* True when a behavior takes plants or card resources from an opponent, which the opponent could still spend. */
function isAttack(b: Behavior | undefined): boolean {
  if (b === undefined) {
    return false;
  }
  const r = b.removeResourcesFromAnyCard;
  if (b.removeAnyPlants !== undefined || (r !== undefined && r.source !== 'self')) {
    return true;
  }
  return b.or?.behaviors.some((x) => isAttack(x)) ?? false;
}

/* What each standard project changes that milestones and awards count, beyond its payment. */
const STANDARD_PROJECT_EFFECTS: Partial<Record<CardName, Effect>> = {
  [CardName.POWER_PLANT_STANDARD_PROJECT]: {production: {energy: 1}},
  [CardName.ASTEROID_STANDARD_PROJECT]: {tr: 1},
  [CardName.AQUIFER_STANDARD_PROJECT]: {tr: 1},
  [CardName.GREENERY_STANDARD_PROJECT]: {tr: 1, greeneries: 1, tiles: 1},
  [CardName.CITY_STANDARD_PROJECT]: {cities: 1, tiles: 1, production: {megacredits: 1}},
  [CardName.AIR_SCRAPPING_STANDARD_PROJECT]: {tr: 1},
  [CardName.BUFFER_GAS_STANDARD_PROJECT]: {tr: 1},
};

/* Adds the stock a payment uses to an effect. */
function withPayment(e: Effect, p: Payment): Effect {
  return {
    ...e,
    floaters: (e.floaters ?? 0) - p.floaters,
    heat: (e.heat ?? 0) - p.heat,
    steel: (e.steel ?? 0) - p.steel,
    titanium: (e.titanium ?? 0) - p.titanium,
  };
}

/* Global raise of each terraforming standard project. */
const STANDARD_PROJECT_RAISES: Partial<Record<CardName, Raise>> = {
  [CardName.ASTEROID_STANDARD_PROJECT]: {temperature: 1},
  [CardName.AQUIFER_STANDARD_PROJECT]: {oceans: 1},
  [CardName.GREENERY_STANDARD_PROJECT]: {oxygen: 1},
  [CardName.AIR_SCRAPPING_STANDARD_PROJECT]: {venus: 1},
};

/* Steps a raise names, each counted as one, whatever the tracks then give. */
function nominalSteps(raise: Raise | undefined): number {
  return raise === undefined ? 0 : (raise.temperature ?? 0) + (raise.oxygen ?? 0) + (raise.oceans ?? 0) + (raise.venus ?? 0);
}

/* Global raise a declared behavior makes, if any. */
function behaviorRaise(b: Behavior | undefined): Raise | undefined {
  if (b === undefined) {
    return undefined;
  }
  const raise: Raise = {
    temperature: Math.max(0, b.global?.temperature ?? 0),
    oxygen: Math.max(0, b.global?.oxygen ?? 0) + (b.greenery !== undefined ? 1 : 0),
    oceans: b.ocean !== undefined ? b.ocean.count ?? 1 : 0,
    venus: Math.max(0, b.global?.venus ?? 0),
  };
  return nominalSteps(raise) > 0 ? raise : undefined;
}

/* Global raise a card makes when played, read from its declared behavior. */
function cardRaise(info: CardInfo | undefined): Raise | undefined {
  return behaviorRaise(info?.behavior);
}

/* Global raise an option's title names ("Raise Venus 2 steps", "Increase the oxygen level"), if any. */
function titleRaise(title: string): Raise | undefined {
  const m = /\b(raise|increase)\s+(the\s+)?(temperature|oxygen|venus)(\s+level)?(\s+(\d+)\s+steps?)?/i.exec(title);
  if (m === null) {
    return undefined;
  }
  const track = m[3].toLowerCase() as 'temperature' | 'oxygen' | 'venus';
  return {[track]: Number(m[6] ?? 1)};
}

type Rng = () => number;

type UnitName = keyof Units;
const UNIT_NAMES: ReadonlyArray<UnitName> = ['megacredits', 'steel', 'titanium', 'plants', 'energy', 'heat'];

const STANDARD_PROJECT_VALUES: Record<string, (econ: Econ) => number> = {
  [CardName.POWER_PLANT_STANDARD_PROJECT]: (e) => e.production('energy'),
  [CardName.ASTEROID_STANDARD_PROJECT]: (e) => e.tempStep(),
  [CardName.AQUIFER_STANDARD_PROJECT]: (e) => e.ocean(),
  [CardName.GREENERY_STANDARD_PROJECT]: (e) => e.greenery(),
  [CardName.CITY_STANDARD_PROJECT]: (e) => e.city() + e.production('megacredits'),
  [CardName.AIR_SCRAPPING_STANDARD_PROJECT]: (e) => e.venusStep(),
  [CardName.BUFFER_GAS_STANDARD_PROJECT]: (e) => e.tr(),
  [CardName.BUILD_COLONY_STANDARD_PROJECT]: (e) => e.colony(),
};

/* Words in option titles, mapped to the standard resource they name. */
const UNIT_WORDS: ReadonlyArray<[RegExp, UnitName]> = [
  [/^(m€|mc|megacredits?)$/i, 'megacredits'],
  [/^steel$/i, 'steel'],
  [/^titanium$/i, 'titanium'],
  [/^plants?$/i, 'plants'],
  [/^energy$/i, 'energy'],
  [/^heat$/i, 'heat'],
];

function unitWord(word: string): UnitName | undefined {
  return UNIT_WORDS.find(([re]) => re.test(word))?.[1];
}

/* Normalises a title for matching against a declared behavior's title. */
function plainTitle(title: string): string {
  return title.trim().replace(/\.$/, '').toLowerCase();
}

/* The decision logic. `random` turns it into a baseline that makes legal but arbitrary choices. */
class Decider {
  private readonly econ: Econ;
  private readonly board: BoardView;
  private readonly view: PlayerViewModel;
  private readonly race: Race;
  private readonly picks: Picks | undefined;

  /* With `quick`, only the first answer matters, so work that can't change it is skipped. */
  constructor(view: PlayerViewModel, params: Params, private readonly rng?: Rng, private readonly quick = false) {
    this.view = view;
    this.econ = new Econ(view, params);
    this.board = this.econ.board;
    this.race = new Race(this.econ);
    this.picks = params.picks > 0 && rng === undefined ? new Picks(this.econ) : undefined;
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
    case 'initialCards': {
      const packages = this.picks?.openings(input) ?? [];
      return this.quick && packages.length > 0 ? packages : [...packages, this.initialCards(input)];
    }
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
      return this.amounts(input);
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
      return this.colonyChoice(input).map((c) => ({type: 'colony', colonyName: c.name}));
    case 'delegate':
      // Delegates are removed: the opponent's first, then neutral ones, the bot's own last.
      return this.rank([...input.players], (c) => (c === this.view.color ? -1 : c === 'neutral' ? 0 : 1)).map((player) => ({type: 'delegate', player}));
    case 'party':
      return this.parties(input);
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

  /*
   * Lists every move on offer this turn, best first.
   *
   * Passing is in the list when the game offers it, and the list is never empty.
   */
  public actionMenu(input: OrOptionsModel): Array<Move> {
    const econ = this.econ;
    const moves: Array<Move> = [];
    let pass: Move | undefined;
    const wrap = (index: number, response: InputResponse): InputResponse => ({type: 'or', index, response});

    input.options.forEach((opt, i) => {
      const title = titleText(opt.title);
      if (mentions(title, 'undo')) {
        // Never undo: the same position comes straight back.
        return;
      }
      if (opt.type === 'projectCard') {
        for (const m of this.projectCards(opt, true)) {
          moves.push({...m, response: wrap(i, m.response)});
        }
      } else if (opt.type === 'card' && opt.selectBlueCardAction) {
        for (const c of opt.cards) {
          if (c.isDisabled) {
            continue;
          }
          const info = cardInfo(c.name);
          const action = info?.actionBehavior;
          const simple = action === undefined || action.or !== undefined ? undefined : action;
          const effect = simple === undefined ? undefined : this.behaviorEffect(simple, info);
          // An action's raise is not in its `effect`, and the server lets the action start without the tax in hand.
          const raise = behaviorRaise(simple);
          const tax = raise === undefined ? undefined : this.redsTax((effect?.tr ?? 0) + nominalSteps(raise), raise);
          moves.push({label: `action: ${c.name}`, value: this.actionNow(c), response: wrap(i, {type: 'card', cards: [c.name]}), tax, effect, attack: isAttack(action)});
        }
      } else if (opt.type === 'card' && mentions(title, 'sell patents')) {
        if (this.quick && !econ.lastGeneration && opt.cards.length <= SELL_PENALTY && econ.params.playThreshold >= 0) {
          // Selling this few cards is never worth more than passing.
          return;
        }
        const sell = this.cardsToSell(opt);
        if (sell.cards.length > 0) {
          moves.push({
            label: `sell ${sell.cards.length} cards`,
            value: sell.value,
            priority: sell.priority,
            response: wrap(i, {type: 'card', cards: sell.cards}),
            effect: {cardsInHand: -sell.cards.length},
          });
        }
      } else if (opt.type === 'space') {
        const spaces = this.spaces(opt);
        const space = spaces.length > 0 ? this.board.get(spaces[0]) : undefined;
        if (space !== undefined) {
          // Not charged for the plants: they have no better use, and an early greenery takes oxygen steps first.
          const value = econ.greeneryBase() + econ.siteValue(space, 'greenery');
          const effect = {greeneries: 1, tiles: 1, tr: econ.oxygenSteps > 0 ? 1 : 0, plants: -econ.endGame.plantsPerGreenery()};
          moves.push({label: 'plants -> greenery', value, response: wrap(i, {type: 'space', spaceId: space.id}), raise: {oxygen: 1}, effect});
        }
      } else if (opt.type === 'option') {
        if (mentions(title, 'pass for this generation')) {
          pass = {label: 'pass', value: econ.params.playThreshold, response: wrap(i, {type: 'option'})};
        } else if (mentions(title, 'end turn')) {
          moves.push({label: 'end turn', value: -1, response: wrap(i, {type: 'option'})});
        } else if (mentions(title, 'heat into temperature')) {
          const effect = {heat: -8, tr: 1};
          moves.push({label: 'heat -> temperature', value: econ.tempStep() - 0.1, response: wrap(i, {type: 'option'}), raise: {temperature: 1}, effect});
        } else if (mentions(title, '(turmoil')) {
          moves.push({...this.partyAction(opt), response: wrap(i, {type: 'option'})});
        } else {
          moves.push({label: title, value: 0.5, response: wrap(i, {type: 'option'})});
        }
      } else if (opt.type === 'or' && mentions(title, 'claim a milestone')) {
        opt.options.forEach((m, j) => {
          const value = this.race.claimValue(titleText(m.title) as MilestoneName);
          moves.push({
            label: `milestone: ${titleText(m.title)}`,
            value,
            // Slots are few and the opponent may take one at any moment: claim before anything else.
            priority: 2000 + value,
            response: wrap(i, {type: 'or', index: j, response: {type: 'option'}}),
            cash: MILESTONE_COST,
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
            cash: cost,
          });
        });
      } else if (opt.type === 'party' && econ.politics !== undefined && mentions(title, 'send a delegate')) {
        const cost = Number(/\((\d+) M€\)/.exec(title)?.[1] ?? 0);
        for (const m of this.delegateMoves(opt, cost)) {
          moves.push({...m, response: wrap(i, m.response)});
        }
      } else if (opt.type === 'and' && econ.colonies !== undefined && mentions(title, 'trade with a colony')) {
        for (const m of this.tradeMoves(opt)) {
          moves.push({...m, response: wrap(i, m.response)});
        }
      } else {
        // CEO actions and other expansion moves: worth trying, cheaply.
        const answers = this.answer(opt);
        if (answers.length > 0) {
          moves.push({label: title || opt.type, value: 1, response: wrap(i, answers[0])});
        }
      }
    });

    if (moves.length === 0 && pass === undefined) {
      // Forced to act with nothing worth doing (e.g. Head Start leaving only "Sell patents"): take whatever is legal.
      input.options.forEach((opt, i) => {
        const title = titleText(opt.title);
        if (mentions(title, 'undo')) {
          return;
        }
        try {
          for (const response of this.answer(opt)) {
            moves.push({label: `forced: ${title || opt.type}`, value: -10, response: wrap(i, response)});
          }
        } catch {
          // Skip options the bot can't answer.
        }
      });
    }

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
    if (econ.policy === 'rp01') {
      // Reds charge 3 M€ per TR step on top of the price, track bonuses included. The server doesn't check that
      // for TR from effects (Pharmacy Union), and fails halfway through the move when the money runs out.
      const cash = this.cash();
      for (let i = moves.length - 1; i >= 0; i--) {
        const m = moves[i];
        const tax = m.tax ?? this.redsTax(m.effect?.tr ?? 0, m.raise);
        if (tax > 0) {
          m.cash = (m.cash ?? 0) + tax;
          if (m.cash > cash) {
            moves.splice(i, 1);
          }
        }
      }
    }
    this.addRaces(moves);
    this.planEnding(moves);
    this.planLastGeneration(moves, threshold);
    const worthIt = moves.filter((m) => m.value > threshold);
    const rest = moves.filter((m) => m.value <= threshold);
    worthIt.sort((a, b) => (b.priority ?? b.value) - (a.priority ?? a.value));
    rest.sort((a, b) => b.value - a.value);
    return pass === undefined ? [...worthIt, ...rest] : [...worthIt, pass, ...rest];
  }

  /*
   * Ends the game on purpose, or keeps it going, by re-ranking the moves that raise global parameters.
   *
   * When the end-game model advises closing, the bot sets aside the M€ that finishing the tracks still needs. Free
   * steps go first, then contested moves that leave that reserve intact (see `planLastGeneration`), then the paid
   * steps, cheapest per step first, so the tracks still fill this generation. Other purchases, and moves that would
   * eat into the reserve, wait until the tracks are full; with a thin lead, so do the contested moves. When the bot
   * could close but would lose (or gains more from a longer game), it doesn't make the moves that complete the last
   * steps.
   */
  private planEnding(moves: Array<Move>): void {
    const endGame = this.econ.endGame;
    const left = endGame.stepsLeft();
    if (left === 0 || this.view.players.length < 2) {
      return;
    }
    const advice = endGame.closeAdvice();
    const holdOff = advice.reason === 'behind' || advice.reason === 'playOn';
    const spare = this.spareCash();
    const lockIn = this.locksIn();
    for (const m of moves) {
      const steps = m.raise === undefined ? 0 : endGame.stepsFrom(m.raise);
      if (advice.close) {
        if (steps > 0) {
          m.value = Math.max(m.value, 0.1);
          const cash = m.cash ?? 0;
          if (cash === 0) {
            m.priority = FREE_STEP + m.value;
          } else if (!lockIn && this.isContested(m) && endGame.canFinishAfter(m.raise ?? {}, cash)) {
            m.priority = CONTESTED + m.value;
          } else {
            m.priority = FINISHING - cash / steps;
          }
        } else if (lockIn || (m.cash ?? 0) > spare) {
          m.priority = Math.min(m.priority ?? m.value, AFTER_FINISHING);
        }
      } else if (holdOff && steps >= left) {
        m.value = Math.min(m.value, -1);
        m.priority = undefined;
      }
    }
  }

  /* True when the bot is closing the game with a thin lead, so it fills the tracks before anything else. */
  private locksIn(): boolean {
    const endGame = this.econ.endGame;
    if (endGame.stepsLeft() === 0 || this.view.players.length < 2) {
      return false;
    }
    const advice = endGame.closeAdvice();
    return advice.close && advice.margin < THIN_LEAD;
  }

  /*
   * M€ the bot can spend on moves that don't raise the tracks and still finish them this generation, when it is
   * closing the game; all of its M€ otherwise.
   */
  private spareCash(): number {
    const endGame = this.econ.endGame;
    const cash = Math.floor(this.cash());
    if (endGame.stepsLeft() === 0 || this.view.players.length < 2 || !endGame.closeAdvice().close) {
      return cash;
    }
    if (!endGame.canFinishAfter({}, 0)) {
      return 0;
    }
    let lo = 0;
    let hi = cash;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (endGame.canFinishAfter({}, mid)) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    return lo;
  }

  /*
   * True when the opponent could take the move away by acting first: a tile placement (the best spots go), a claim
   * or an award (slots run out), or an attack on resources the opponent could spend.
   */
  private isContested(m: Move): boolean {
    return (m.effect?.tiles ?? 0) > 0 || m.attack === true || m.label.startsWith('milestone:') || m.label.startsWith('award:');
  }

  /* Adds what each move does for the milestone and award races to its value. */
  private addRaces(moves: Array<Move>): void {
    const cash = this.econ.me.megacredits;
    for (const m of moves) {
      if (m.effect === undefined) {
        continue;
      }
      const bonus = this.race.milestoneProgress(m.effect, cash - (m.cash ?? 0)) + this.race.awardImpact(m.effect);
      if (bonus !== 0) {
        m.value += bonus;
        if (m.priority !== undefined) {
          m.priority += bonus;
        }
      }
    }
  }

  /* What executing a declared behavior changes that milestones and awards count. */
  private behaviorEffect(b: Behavior, info: CardInfo | undefined): Effect {
    const econ = this.econ;
    const count = (c: Countable | undefined) => econ.count(c, info);
    const production: Partial<Units> = {};
    for (const r of UNIT_NAMES) {
      const n = count(b.production?.[r]);
      if (n !== 0) {
        production[r] = n;
      }
    }
    const stock = (r: UnitName) => count(b.stock?.[r]) - (typeof b.spend?.[r] === 'number' ? b.spend[r] : 0);
    const raised = nominalSteps(cardRaise(info));
    const cities = b.city !== undefined ? 1 : 0;
    const greeneries = b.greenery !== undefined ? 1 : 0;
    const draw = b.drawCard === undefined ? 0 : typeof b.drawCard === 'number' ? b.drawCard : (b.drawCard.keep ?? count(b.drawCard.count));
    return {
      tr: count(b.tr) + (b === info?.behavior ? raised : 0),
      heat: stock('heat'),
      energy: stock('energy'),
      steel: stock('steel'),
      plants: stock('plants'),
      titanium: stock('titanium'),
      production,
      cities,
      greeneries,
      tiles: cities + greeneries + (b.tile !== undefined ? 1 : 0),
      cardsInHand: draw,
      cardResources: b.addResources !== undefined ? count(b.addResources) : 0,
      floaters: this.floatersFrom(b, info),
    };
  }

  /* Floaters a behavior adds to the bot's cards, less those it spends from the card itself. */
  private floatersFrom(b: Behavior, info: CardInfo | undefined): number {
    const count = (c: Countable | undefined) => this.econ.count(c, info);
    const here = info?.card.resourceType === CardResource.FLOATER;
    let n = here && b.addResources !== undefined ? count(b.addResources) : 0;
    for (const a of asArray(b.addResourcesToAnyCard ?? [])) {
      if (a.type === CardResource.FLOATER) {
        n += count(a.count);
      }
    }
    if (here && typeof b.spend?.resourcesHere === 'number') {
      n -= b.spend.resourcesHere;
    }
    return n;
  }

  /* What playing a card from hand changes that milestones and awards count. */
  private cardEffect(info: CardInfo | undefined, payment: Payment): Effect {
    if (info === undefined) {
      return withPayment({cardsInHand: -1}, payment);
    }
    const base = info.behavior === undefined ? {} : this.behaviorEffect(info.behavior, info);
    return withPayment({
      ...base,
      tr: (base.tr ?? 0) + this.pharmacyUnionTr(info),
      tags: info.type === CardType.EVENT ? [] : info.tags,
      cardsInHand: (base.cardsInHand ?? 0) - 1,
      played: {type: info.type, requirements: info.card.requirements.length > 0, cost: info.cost},
    }, payment);
  }

  /* TR that Pharmacy Union gives for the science tags of a card the bot plays: one per disease it removes. */
  private pharmacyUnionTr(info: CardInfo): number {
    const union = this.econ.me.tableau.find((c) => c.name === CardName.PHARMACY_UNION);
    if (union === undefined || union.isDisabled === true) {
      return 0;
    }
    return Math.min(info.tags.filter((t) => t === Tag.SCIENCE).length, union.resources ?? 0);
  }

  /* Value of using a blue card's action right now. */
  private actionNow(c: CardModel): number {
    const info = cardInfo(c.name);
    if (info === undefined) {
      return 1;
    }
    if (info.actionBehavior !== undefined) {
      // Right now the resources are either there or not (the server only offers actions you can afford).
      if (info.actionBehavior.or === undefined) {
        return this.econ.behavior(info.actionBehavior, info);
      }
      const have = c.resources ?? 0;
      const affordable = info.actionBehavior.or.behaviors.filter((b) => {
        const spend = b.spend?.resourcesHere;
        return typeof spend !== 'number' || spend <= have;
      });
      const branches = affordable.length > 0 ? affordable : info.actionBehavior.or.behaviors;
      return Math.max(...branches.map((b) => this.econ.behavior(b, info)));
    }
    // Unknown actions are usually good (that's why they're on the card), but not always.
    return 2;
  }

  /*
   * Value of funding an award, before paying for it: the bot's chance of finishing first where the standings are
   * headed (heat and metal get spent, production and tiles stay), with the uncertainty of the game still to play.
   */
  private awardValue(name: string): number {
    const v = this.race.fundValue(name) * this.econ.params.awardWorth + this.econ.lesson(name);
    // Funding early gives the opponent a target and time to catch up; the price ladder rarely punishes waiting.
    return this.econ.gensLeft > this.econ.params.awardHorizon ? v * this.econ.params.awardEarly : v;
  }

  /*
   * Cards to sell, and what selling them is worth.
   *
   * In the last generation every card that can't be played to some profit with the money there is goes, since a card
   * left in hand scores nothing and each sale is 1 M€ toward something that does. Before that, selling is a last
   * resort for a clogged hand.
   */
  private cardsToSell(input: SelectCardModel): {cards: Array<CardName>, value: number, priority?: number} {
    const econ = this.econ;
    if (econ.lastGeneration) {
      const budget = this.cash() + input.cards.length;
      const dead = input.cards.filter((c) => !this.playableAtTheEnd(c, budget)).slice(0, input.max);
      if (dead.length < Math.max(1, input.min)) {
        return {cards: [], value: 0};
      }
      return {cards: dead.map((c) => c.name), value: 0.5, priority: 900};
    }
    const junk = input.cards
      .map((c) => ({name: c.name, keep: econ.cardPotential(c.name, c.calculatedCost)}))
      .filter((c) => c.keep < -3)
      .slice(0, input.max);
    if (junk.length < input.min) {
      return {cards: [], value: 0};
    }
    return {cards: junk.map((c) => c.name), value: junk.length - SELL_PENALTY};
  }

  /* True when a card in hand can be played this generation, scores something, and fits in `budget` M€. */
  private playableAtTheEnd(c: CardModel, budget: number): boolean {
    const info = cardInfo(c.name);
    if (info === undefined) {
      return false;
    }
    const req = this.econ.requirements(info);
    return !req.impossible && req.delay === 0 && this.econ.cardValue(info, 0) > 0 && this.effectiveCost(c) <= budget;
  }

  /* M€ the bot can spend: its money, and its heat when heat pays like money (Helion). */
  private cash(): number {
    const me = this.econ.me;
    const helion = me.tableau.some((c) => c.name === CardName.HELION);
    return me.megacredits + (helion ? me.heat : 0);
  }

  /*
   * M€ the Reds charge for a move's TR, or 0 when they don't rule.
   *
   * `tr` is the move's TR with each step of `raise` counted as one. The charge follows what the tracks really give,
   * as the server's own check does: nothing for a step past the end of a track, more when a step sets off a bonus.
   */
  private redsTax(tr: number, raise: Raise | undefined): number {
    if (this.econ.policy !== 'rp01') {
      return 0;
    }
    if (raise === undefined) {
      return 3 * Math.max(0, tr);
    }
    return 3 * (Math.max(0, tr - nominalSteps(raise)) + this.econ.endGame.trFrom(raise));
  }

  /*
   * Spends the last generation's money on the set of purchases that scores the most.
   *
   * Money is worthless once the game ends, so the bot picks the best combination of purchases that fits in its cash
   * (a knapsack over M€, less what closing the game still needs). Contested moves among them, and free contested
   * moves like plants to greenery, go first in value order, since the opponent may take them; the other purchases
   * follow, best value per M€ first (after the last steps, when the bot is closing).
   */
  private planLastGeneration(moves: Array<Move>, threshold: number): void {
    if (!this.econ.lastGeneration) {
      return;
    }
    const endGame = this.econ.endGame;
    for (const m of moves) {
      const free = (m.cash ?? 0) === 0;
      const steps = m.raise === undefined ? 0 : endGame.stepsFrom(m.raise);
      if (free && m.value > threshold && (m.priority ?? 0) < CONTESTED && (this.isContested(m) || steps > 0)) {
        m.priority = CONTESTED + m.value;
      }
    }
    const budget = this.spareCash();
    const closing = budget < Math.floor(this.cash());
    const buys = moves.filter((m) => m.value > threshold && (m.cash ?? 0) > 0 && (m.priority ?? 0) < 900 &&
      (!closing || m.raise === undefined || endGame.stepsFrom(m.raise) === 0));
    if (buys.length === 0) {
      return;
    }
    const total = buys.reduce((acc, m) => acc + Math.ceil(m.cash ?? 0), 0);
    let chosen: Array<Move>;
    if (total <= budget) {
      chosen = buys;
    } else {
      // best[i][b]: most value from the first i purchases with b M€.
      const best: Array<Array<number>> = [new Array(budget + 1).fill(0)];
      buys.forEach((m, i) => {
        const cost = Math.ceil(m.cash ?? 0);
        const row = [...best[i]];
        for (let b = cost; b <= budget; b++) {
          row[b] = Math.max(row[b], best[i][b - cost] + m.value);
        }
        best.push(row);
      });
      chosen = [];
      let b = budget;
      for (let i = buys.length; i > 0; i--) {
        if (best[i][b] !== best[i - 1][b]) {
          chosen.push(buys[i - 1]);
          b -= Math.ceil(buys[i - 1].cash ?? 0);
        }
      }
    }
    // While closing, purchases nobody can take away wait for the last steps, so a change of plan can't strand them.
    const lockIn = this.locksIn();
    const purchase = closing || lockIn ? AFTER_FINISHING : PURCHASE;
    for (const m of chosen) {
      const perMc = m.value / (m.cash ?? 1);
      if (this.isContested(m)) {
        m.priority = lockIn ? AFTER_FINISHING + 50 + perMc : CONTESTED + m.value;
      } else {
        m.priority = purchase + perMc;
      }
    }
  }

  // ---------- Turmoil ----------

  /* One move per party for the action menu's "send a delegate", at `cost` M€. */
  private delegateMoves(input: SelectPartyModel, cost: number): Array<Move> {
    const politics = this.econ.politics;
    if (politics === undefined) {
      return [];
    }
    return input.parties.map((partyName) => {
      // The free delegate is never wasted: it goes somewhere even when nowhere gains much.
      const value = politics.sendValue(partyName, cost) + (cost === 0 ? 0.1 : 0);
      return {
        label: `delegate: ${partyName}${cost > 0 ? ` (${cost} M€)` : ''}`,
        value,
        response: {type: 'party', partyName},
        cash: cost,
      };
    });
  }

  /* Answers a party prompt outside the action menu, best party first. */
  private parties(input: SelectPartyModel): Array<InputResponse> {
    const politics = this.econ.politics;
    const title = titleText(input.title);
    const respond = (list: ReadonlyArray<PartyName>) => list.map((partyName): InputResponse => ({type: 'party', partyName}));
    if (politics === undefined || this.random) {
      return respond(this.shuffle([...input.parties]));
    }
    if (mentions(title, 'remove')) {
      if (!mentions(title, 'neutral')) {
        return respond(input.parties);
      }
      return respond(this.rank([...input.parties], (p) => politics.replaceValue(p, 'neutral')));
    }
    if (!mentions(title, 'delegate')) {
      return respond(input.parties);
    }
    const count = /\b(two|2)\b/i.test(title) ? 2 : 1;
    return respond(this.rank([...input.parties], (p) => politics.freeSendValue(p, count)));
  }

  /* The ruling party's paid action ("Pay 10 M€ to draw 3 cards (Turmoil Scientists)"), valued. */
  private partyAction(opt: PlayerInputModel): Omit<Move, 'response'> {
    const econ = this.econ;
    const title = titleText(opt.title);
    const cost = Number(/\b(?:pay|spend)\s+(\d+)\s+M€/i.exec(title)?.[1] ?? 0);
    let gross: number;
    if (econ.policy === 'sp01') {
      gross = 3 * econ.cardDraw();
    } else if (econ.policy === 'kp01') {
      gross = econ.productionChange('energy', 1) + econ.production('heat');
    } else {
      // Other agendas: what the title says it gains, with the price added back so it's charged once below.
      gross = (this.textValue(opt) ?? 0.5) + cost;
    }
    return {label: title, value: gross - cost * econ.moneyWeight(), cash: cost};
  }

  // ---------- Colonies ----------

  /*
   * One move per colony for the action menu's trade, each paid the cheapest way on offer.
   *
   * Empty when the prompt isn't the usual pair of a fee choice and a colony choice.
   */
  private tradeMoves(input: AndOptionsModel): Array<Move> {
    const board = this.econ.colonies;
    const [pay, pick] = input.options;
    if (board === undefined || pay?.type !== 'or' || pick?.type !== 'colony') {
      return [];
    }
    const fees = board.fees(pay.options.map((o) => titleText(o.title)));
    if (fees.length === 0) {
      return [];
    }
    const fee = fees.reduce((a, b) => (b.cost < a.cost ? b : a));
    const feeTitle = titleText(pay.options[fee.index].title);
    const cash = Number(/pay\s+(\d+)\s+M€/i.exec(feeTitle)?.[1] ?? 0);
    return pick.coloniesModel.map((c) => ({
      label: `trade: ${c.name} (${feeTitle})`,
      value: board.tradeValue(c) - fee.cost,
      response: {type: 'and', responses: [{type: 'or', index: fee.index, response: {type: 'option'}}, {type: 'colony', colonyName: c.name}]},
      cash,
    }));
  }

  /* Ranks the colonies of a colony prompt by what the prompt does with the chosen one. */
  private colonyChoice(input: SelectColonyModel): Array<ColonyModel> {
    const board = this.econ.colonies;
    const list = [...input.coloniesModel];
    const title = titleText(input.title);
    if (board === undefined || this.random) {
      return this.rank(list, (c) => c.trackPosition);
    }
    if (mentions(title, 'build')) {
      return this.rank(list, (c) => board.buildValue(c));
    }
    if (mentions(title, 'income')) {
      return this.rank(list, (c) => board.incomeValue(c));
    }
    if (mentions(title, 'trade')) {
      return this.rank(list, (c) => board.tradeValue(c));
    }
    if (mentions(title, 'increase')) {
      return this.rank(list, (c) => board.trackShift(c, 1));
    }
    if (mentions(title, 'decrease')) {
      return this.rank(list, (c) => -board.trackShift(c, -1));
    }
    return this.rank(list, (c) => c.trackPosition);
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
      // The server refuses to spend the last microbe on Soil Enrichment or the last floater on Stratospheric Birds.
      microbes: tags.includes(Tag.PLANT) && c.name !== CardName.SOIL_ENRICHMENT ? input.microbes : 0,
      floaters: tags.includes(Tag.VENUS) && c.name !== CardName.STRATOSPHERIC_BIRDS ? input.floaters : 0,
      graphene: tags.includes(Tag.SPACE) || tags.includes(Tag.CITY) ? input.graphene : 0,
      kuiperAsteroids: sp?.kuiperAsteroids === true ? input.kuiperAsteroids : 0,
      // Only standard projects carry `sp`, and Spire's science pays for any of them.
      spireScience: sp !== undefined ? input.spireScience : 0,
    };
  }

  private payment(amount: number, payWith: PayWith): Payment {
    return buildPayment(amount, payWith, this.econ.me) ?? {...Payment.EMPTY, megacredits: Math.min(amount, this.econ.me.megacredits)};
  }

  /*
   * What a payment actually costs me: steel, titanium and card resources at what they're worth to me, and
   * everything scaled down as the end of the game approaches and leftover resources become worthless.
   */
  private paymentCost(p: Payment): number {
    const e = this.econ;
    const cardResources = p.microbes * MICROBES_VALUE + p.floaters * FLOATERS_VALUE + p.graphene * GRAPHENE_VALUE +
      p.kuiperAsteroids * DEFAULT_PAYMENT_VALUES.kuiperAsteroids + p.spireScience * DEFAULT_PAYMENT_VALUES.spireScience;
    const raw = p.megacredits + p.steel * e.unit('steel') + p.titanium * e.unit('titanium') + p.heat * e.unit('heat') + cardResources * 0.8;
    return raw * e.moneyWeight();
  }

  /* M€ the cards in my hand would save from this card's discount. */
  private handSavings(info: CardInfo | undefined): number {
    const d = info?.card.cardDiscount;
    if (info === undefined || d === undefined) {
      return 0;
    }
    const list = Array.isArray(d) ? d : [d];
    let saved = 0;
    for (const c of this.view.cardsInHand) {
      if (c.name === info.name) {
        continue;
      }
      const other = cardInfo(c.name);
      if (other === undefined) {
        continue;
      }
      for (const x of list) {
        if (x.tag === undefined) {
          saved += x.amount;
        } else if (other.tags.includes(x.tag)) {
          saved += x.amount * (x.per === 'tag' ? other.tags.filter((t) => t === x.tag).length : 1);
        }
      }
    }
    return saved;
  }

  /*
   * Lists the plays on offer in `input`, best first.
   *
   * `inMenu` is true when `input` is an option of the action menu, where the bot is free to play none of the cards.
   */
  public projectCards(input: SelectProjectCardToPlayModel, inMenu = false): Array<Move> {
    const econ = this.econ;
    const isStandardProjects = mentions(titleText(input.title), 'standard project');
    const moves: Array<Move> = [];
    for (const c of input.cards) {
      if (c.isDisabled) {
        continue;
      }
      const standard = isStandardProjects || STANDARD_PROJECT_VALUES[c.name] !== undefined;
      // After a rejected move the game repeats the menu it built before the move, which can still list a card the
      // bot has just played. Playing it again would put a second copy in play.
      if (inMenu && !standard && econ.me.tableau.some((t) => t.name === c.name)) {
        continue;
      }
      const info = standard ? undefined : cardInfo(c.name);
      const raise = standard ? STANDARD_PROJECT_RAISES[c.name] : cardRaise(info);
      const unpaid = standard ? STANDARD_PROJECT_EFFECTS[c.name] ?? {} : this.cardEffect(info, Payment.EMPTY);
      const cost = c.calculatedCost ?? 0;
      // The Reds' tax is charged after the price, in M€, so the payment leaves it in hand. A prompt outside the menu
      // has to be answered, so there a payment without that margin is better than none.
      const payWith = this.payWithFor(c, input);
      const payment = buildPayment(cost, payWith, econ.me, this.redsTax(unpaid.tr ?? 0, raise)) ??
        (inMenu ? undefined : buildPayment(cost, payWith, econ.me));
      if (payment === undefined) {
        continue;
      }
      const effect = withPayment(unpaid, payment);
      let gross: number;
      let savings = 0;
      let attack = false;
      if (standard) {
        gross = (STANDARD_PROJECT_VALUES[c.name]?.(econ) ?? 0) + econ.lesson(c.name);
      } else {
        gross = info === undefined ? 0 : econ.cardValue(info);
        savings = this.handSavings(info) * econ.moneyWeight();
        attack = isAttack(info?.behavior);
      }
      const value = gross - this.paymentCost(payment);
      // When money is about to become worthless, buy the most points per M€ first.
      // A card that makes the rest of the hand cheaper goes before those cards.
      const priority = econ.moneyWeight() < 0.5 ? 10 * gross / (cost + 1) : value + savings;
      const cash = payment.megacredits + payment.heat;
      moves.push({label: `play ${c.name}`, value, priority, response: {type: 'projectCard', card: c.name, payment}, raise, cash, effect, attack});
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

  /* What playing this card will cost me: its discounted price, with the steel and titanium I can put toward it. */
  private effectiveCost(c: CardModel): number {
    const info = cardInfo(c.name);
    const cost = c.calculatedCost ?? info?.cost ?? 0;
    const tags = info?.tags ?? [];
    const {steel, titanium, steelValue, titaniumValue} = this.econ.me;
    const purse = {megacredits: Infinity, heat: 0, steel, titanium, steelValue, titaniumValue};
    const payment = buildPayment(cost, {steel: tags.includes(Tag.BUILDING), titanium: tags.includes(Tag.SPACE)}, purse);
    if (payment === undefined) {
      return cost;
    }
    const e = this.econ;
    return payment.megacredits + payment.steel * e.unit('steel') + payment.titanium * e.unit('titanium');
  }

  /* Net value of holding a card on offer, at what it will actually cost me. */
  private potential(c: CardModel): number {
    return this.econ.cardPotential(c.name, this.effectiveCost(c));
  }

  private cardsToBuy(input: SelectCardModel, budget: number, cardCost: number): Array<CardName> {
    const econ = this.econ;
    const potentials = new Map(input.cards.map((c) => [c.name, this.potential(c)]));
    const ranked = this.rank([...input.cards], (c) => potentials.get(c.name) ?? 0);
    const chosen: Array<CardName> = [];
    let spent = 0;
    // Each card already in hand makes another one less likely to get played.
    const handPenalty = Math.max(0, econ.me.cardsInHandNbr - 6) * 0.5;
    for (const c of ranked) {
      if (chosen.length >= input.max || spent + cardCost > budget) {
        break;
      }
      const potential = potentials.get(c.name) ?? 0;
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

  /* True when every card on offer is in someone's tableau (so the choice is about cards in play, not in hand). */
  private allInPlay(cards: ReadonlyArray<CardModel>): boolean {
    return cards.length > 0 && cards.every((c) => this.econ.ownerOf(c.name) !== undefined);
  }

  /* Value of the best card to take resources from, for "Select card to remove N ..." prompts. */
  private removalChoice(input: SelectCardModel): {cards: Array<CardModel>, value: number} | undefined {
    const title = titleText(input.title);
    if (!mentions(title, 'remove') || !this.allInPlay(input.cards)) {
      return undefined;
    }
    const count = Number(/remove (\d+)/i.exec(title)?.[1] ?? 1);
    const ranked = this.rank([...input.cards], (c) => this.econ.removalValue(c, count));
    return {cards: ranked, value: ranked.length > 0 ? this.econ.removalValue(ranked[0], count) : 0};
  }

  private selectCard(all: SelectCardModel): Array<InputResponse> {
    // Greyed-out cards are shown for information only.
    const input = {...all, cards: all.cards.filter((c) => !c.isDisabled)};
    const econ = this.econ;
    const title = titleText(input.title);
    const respond = (cards: Array<CardModel>): InputResponse => ({type: 'card', cards: cards.map((c) => c.name)});
    const count = Math.max(input.min, Math.min(input.max, 1));

    if (mentions(title, 'to buy')) {
      const picked = this.picks?.buy(input, econ.me.megacredits, econ.me.cardCost);
      if (this.quick && picked !== undefined) {
        return [{type: 'card', cards: picked}];
      }
      const own = this.cardsToBuy(input, econ.me.megacredits, econ.me.cardCost);
      return (picked === undefined ? [own] : [picked, own]).map((cards) => ({type: 'card', cards}));
    }
    if (mentions(title, 'keep and pass', 'to keep')) {
      const picked = this.picks?.draft(input);
      if (this.quick && picked !== undefined) {
        return [{type: 'card', cards: picked}];
      }
      const best = this.rank([...input.cards], (c) => this.potential(c));
      const own = respond(best.slice(0, count));
      return picked === undefined ? [own] : [{type: 'card', cards: picked}, own];
    }
    const priced = this.pricedPick(input);
    if (priced !== undefined) {
      return priced;
    }
    const removal = this.removalChoice(input);
    if (removal !== undefined) {
      // Hit the opponent's most valuable resources; my own cards only when there's no other choice.
      return removal.cards.slice(0, 3).map((c) => respond([c]));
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
    const answers = [respond(best.slice(0, count)), respond(best.slice(-count))];
    if (input.min === 0) {
      answers.push(respond([]));
    }
    return answers.filter((a, i) => answers.findIndex((b) => JSON.stringify(b) === JSON.stringify(a)) === i);
  }

  /*
   * Answers an optional pick that states its price ("pay 12 M€ ... to play X"), or undefined for any other prompt.
   *
   * The bot takes the card it values most only when that value beats the price and its cash covers the price, the
   * M€ the card charges when played, and the Reds' tax on the TR the card raises. Otherwise it takes none.
   */
  private pricedPick(input: SelectCardModel): Array<InputResponse> | undefined {
    const match = /pay\s+(\d+)\s+M€/i.exec(titleText(input.title));
    if (input.min !== 0 || match === null) {
      return undefined;
    }
    const econ = this.econ;
    const price = Number(match[1]);
    const none: InputResponse = {type: 'card', cards: []};
    const cash = this.cash();
    const offers = input.cards.flatMap((c) => {
      const info = cardInfo(c.name);
      if (info === undefined) {
        return [];
      }
      const prelude = info.type === CardType.PRELUDE;
      const value = prelude ? econ.preludeValue(info.name, true) : econ.cardValue(info);
      const charge = prelude ? Math.max(0, -((info.card as IPreludeCard).startingMegaCredits ?? 0)) : 0;
      const tax = this.redsTax(this.cardEffect(info, Payment.EMPTY).tr ?? 0, cardRaise(info));
      return value > price && price + charge + tax <= cash ? [{name: c.name, value}] : [];
    });
    if (offers.length === 0) {
      return [none];
    }
    const [best] = this.rank(offers, (o) => o.value);
    return [{type: 'card', cards: [best.name]}, none];
  }

  // ---------- Generic choices ----------

  /* Cards whose declared choices could be on screen: the bot's tableau and the card it just played. */
  private contextCards(): Array<CardInfo> {
    const me = this.econ.me;
    const names: Array<CardName> = [];
    if (me.lastCardPlayed !== undefined) {
      names.push(me.lastCardPlayed);
    }
    const actions = me.actionsThisGeneration;
    if (actions.length > 0) {
      names.push(actions[actions.length - 1]);
    }
    for (const c of me.tableau) {
      names.push(c.name);
    }
    const result: Array<CardInfo> = [];
    for (const name of names) {
      const info = cardInfo(name);
      if (info !== undefined && !result.includes(info)) {
        result.push(info);
      }
    }
    return result;
  }

  /*
   * Values each option of an `or` prompt by the branch of a card's declared behavior it matches, when every
   * option matches a branch of the same card.
   */
  private declaredBranchValues(input: OrOptionsModel): Array<number> | undefined {
    const titles = input.options.map((o) => plainTitle(titleText(o.title)));
    if (titles.some((t) => t === '')) {
      return undefined;
    }
    for (const info of this.contextCards()) {
      for (const branches of [info.actionBehavior?.or?.behaviors, info.behavior?.or?.behaviors]) {
        if (branches === undefined) {
          continue;
        }
        const matched = titles.map((t) => branches.find((b: TitledBehavior) => plainTitle(b.title) === t));
        if (matched.every((b) => b !== undefined)) {
          return matched.map((b) => (b === undefined ? 0 : this.econ.behavior(b, info)));
        }
      }
    }
    return undefined;
  }

  /* My played card named in the text, if any. */
  private namedCard(text: string): CardInfo | undefined {
    for (const c of this.econ.me.tableau) {
      if (mentions(text, c.name)) {
        return cardInfo(c.name);
      }
    }
    if (mentions(text, 'this card', 'here')) {
      const acting = this.actingCard();
      return acting === undefined ? undefined : cardInfo(acting);
    }
    return undefined;
  }

  /* The card whose action the bot is in the middle of, if any. */
  private actingCard(): CardName | undefined {
    const actions = this.econ.me.actionsThisGeneration;
    return actions.length > 0 ? actions[actions.length - 1] : undefined;
  }

  /*
   * Reads the value of an option from its title, for prompts written in code ("Gain 5 plants", "Add 4 animals to
   * Birds", "Remove 3 plants from blue").
   *
   * Undefined when the title says nothing the bot can price.
   */
  private textValue(opt: PlayerInputModel): number | undefined {
    const econ = this.econ;
    const title = titleText(opt.title);
    if (opt.type === 'card') {
      const removal = this.removalChoice(opt);
      if (removal !== undefined) {
        return removal.value;
      }
      const add = /\badd (\d+)/i.exec(title);
      if (add !== null && opt.cards.length > 0) {
        return Number(add[1]) * Math.max(...opt.cards.map((c) => econ.resourceOnCard(cardInfo(c.name))));
      }
      return undefined;
    }
    if (opt.type === 'amount') {
      const value = this.amountValue(opt);
      if (value === undefined) {
        return undefined;
      }
      let best = -Infinity;
      for (let k = opt.min; k <= Math.min(opt.max, opt.min + 200); k++) {
        best = Math.max(best, value(k));
      }
      return best;
    }
    if (opt.type !== 'option') {
      return undefined;
    }
    if (/^(do not|don't|skip|do nothing|none)\b/i.test(title)) {
      return 0;
    }
    let v = 0;
    let known = false;
    let m: RegExpExecArray | null;
    // "Gain 1 M€ per floater here (max 4)" pays once per resource on the card.
    const perHere = /\bper\s+\w+\s+here\b/i.test(title) ?
      Math.min(Number(/\(max (\d+)\)/i.exec(title)?.[1] ?? Infinity), this.econ.me.tableau.find((c) => c.name === this.actingCard())?.resources ?? 0) : 1;
    const gains = /\b(gain|get|receive)\s+(\d+)\s+([\w€]+)/gi;
    while ((m = gains.exec(title)) !== null) {
      const unit = unitWord(m[3]);
      if (unit !== undefined) {
        v += Number(m[2]) * perHere * econ.unit(unit);
        known = true;
      }
    }
    const costs = /\b(spend|pay)\s+(\d+)\s+([\w€]+)/gi;
    while ((m = costs.exec(title)) !== null) {
      const unit = unitWord(m[3]);
      if (unit !== undefined) {
        v -= Number(m[2]) * econ.unit(unit);
        known = true;
      }
    }
    m = /\badd\s+(\d+)\s+\w+?s?\s+to\b/i.exec(title);
    if (m !== null) {
      const card = this.namedCard(title);
      v += Number(m[1]) * econ.resourceOnCard(card);
      known = true;
    }
    const raise = titleRaise(title);
    if (raise !== undefined) {
      v += econ.globals(raise);
      known = true;
    }
    m = /\b(increase|raise)\s+(your\s+)?([\w€]+)\s+production\s+(\d+)/i.exec(title);
    if (m !== null) {
      const unit = unitWord(m[3]);
      if (unit !== undefined) {
        v += econ.productionChange(unit, Number(m[4]));
        known = true;
      }
    }
    m = /\b(decrease|reduce)\s+(your\s+)?([\w€]+)\s+production\s+(\d+)/i.exec(title);
    if (m !== null) {
      const unit = unitWord(m[3]);
      if (unit !== undefined) {
        v += econ.productionChange(unit, -Number(m[4]));
        known = true;
      }
    }
    if (/\bplace\s+(an?\s+)?ocean/i.test(title)) {
      v += econ.ocean();
      known = true;
    } else if (/\bplace\s+(an?\s+)?greenery/i.test(title)) {
      v += econ.greenery();
      known = true;
    } else if (/\bplace\s+(an?\s+)?city/i.test(title)) {
      v += econ.city();
      known = true;
    }
    m = /\bdraw\s+(\d+)\s+cards?/i.exec(title);
    if (m !== null) {
      v += Number(m[1]) * econ.cardDraw();
      known = true;
    }
    m = /\bremove\s+(\d+)\s+plants\s+from\s+(.+)$/i.exec(title);
    if (m !== null) {
      const target = m[2];
      const lost = Number(m[1]) * econ.unit('plants');
      const isMe = mentionsWord(target, econ.me.name, econ.me.color);
      v += isMe ? -lost : lost * econ.attack();
      known = true;
    }
    return known ? v : undefined;
  }

  /* A rough score for an option whose value the bot can't read, from the words in its title. */
  private keywordScore(opt: PlayerInputModel): number {
    const title = titleText(opt.title);
    let score = 0;
    if (mentions(title, 'do not', 'don\'t', 'skip', 'do nothing', 'none')) {
      score -= 5;
    }
    const harmful = mentions(title, 'remove', 'lose', 'decrease', 'steal');
    const me = this.econ.me;
    if (harmful && mentionsWord(title, me.name, me.color)) {
      score -= 4;
    } else if (harmful && this.econ.opponents.some((p) => mentionsWord(title, p.name, p.color))) {
      score += 2;
    }
    if (mentions(title, 'gain', 'increase', 'add', 'draw', 'raise', 'place', 'terraform')) {
      score += 1;
    }
    return score;
  }

  /*
   * True when an option raises a global parameter and the Reds would charge more for it than the bot can pay.
   *
   * A raise in the solar phase (World Government Terraforming) gives no TR, so it is never charged.
   */
  private isUnpayableRaise(opt: PlayerInputModel): boolean {
    if (opt.type !== 'option' || this.view.game.phase === Phase.SOLAR) {
      return false;
    }
    const raise = titleRaise(titleText(opt.title));
    return raise !== undefined && this.redsTax(nominalSteps(raise), raise) > this.cash();
  }

  private orOptions(input: OrOptionsModel): Array<InputResponse> {
    const declared = this.declaredBranchValues(input);
    // Under the Reds, a raise whose tax the bot can't pay fails halfway through the move. Another option, if any, is
    // taken instead (Atmoscoop: temperature or Venus).
    const unpayable = input.options.map((opt) => this.isUnpayableRaise(opt));
    const options = unpayable.every((u) => u) ? input.options : input.options.filter((_, index) => !unpayable[index]);
    const scored = options.map((opt) => {
      const index = input.options.indexOf(opt);
      const warnings = opt.type === 'option' ? opt.warnings ?? [] : [];
      let score = declared?.[index] ?? this.textValue(opt) ?? this.keywordScore(opt);
      if (warnings.some((w) => String(w).startsWith('removeOwn'))) {
        score -= 10;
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
      if (this.quick && result.length > 0) {
        break;
      }
    }
    return result;
  }

  /* Value of each amount on offer, for prompts the bot understands. Undefined when it doesn't. */
  private amountValue(input: SelectAmountModel): ((k: number) => number) | undefined {
    const econ = this.econ;
    const title = titleText(input.title).toLowerCase();
    const acting = this.actingCard();
    const energy = econ.unit('energy');
    if (title.includes('energy to gain')) {
      // Energy Market: 2 M€ per energy.
      return (k) => k * (energy - 2 * Math.max(econ.moneyWeight(), 0.5));
    }
    if (title.includes('energy to spend')) {
      if (acting === CardName.POWER_INFRASTRUCTURE) {
        return (k) => k * (1 - energy);
      }
      if (acting === CardName.HI_TECH_LAB || acting === CardName.TYCHO_MAGNETICS) {
        // Look at k cards, keep the best one.
        return (k) => econ.cardDraw() * (1 + 0.4 * Math.log(k)) - k * energy;
      }
      return undefined;
    }
    if (title.includes('energy to convert to heat')) {
      return (k) => k * (econ.unit('heat') - energy);
    }
    if (title.includes('heat production to decrease')) {
      return (k) => k * (econ.production('megacredits') - econ.production('heat'));
    }
    if (title.includes('microbes to gain 3')) {
      return (k) => k * (3 - econ.resourceOnCard(cardInfo(CardName.SULPHUR_EATING_BACTERIA)));
    }
    if (title.includes('floaters on this card to gain x titanium')) {
      return (k) => k * (econ.unit('titanium') - econ.resourceOnCard(cardInfo(CardName.TITAN_SHUTTLES)));
    }
    return undefined;
  }

  /*
   * Picks an amount by what the trade is worth, best first.
   *
   * Prompts it can't read get the most it may take.
   */
  private amounts(input: SelectAmountModel): Array<InputResponse> {
    const value = this.amountValue(input);
    const respond = (amount: number): InputResponse => ({type: 'amount', amount});
    if (value === undefined || this.random || input.max - input.min > 200) {
      return [respond(input.max), respond(input.min)];
    }
    const options: Array<number> = [];
    for (let k = input.min; k <= input.max; k++) {
      options.push(k);
    }
    // Ties go to the smaller amount.
    return this.rank(options, (k) => value(k) - k * 1e-6).map(respond);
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

  private tileKind(title: string): TileKind {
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
    return this.rank([...input.spaces], (id) => {
      const space = this.board.get(id);
      return space === undefined ? 0 : this.econ.siteRank(space, kind);
    });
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

  public quick(view: PlayerViewModel): Array<InputResponse> {
    if (view.waitingFor === undefined || view.waitingFor.optional === true) {
      return [];
    }
    return new Decider(view, this.params, undefined, true).answer(view.waitingFor);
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
