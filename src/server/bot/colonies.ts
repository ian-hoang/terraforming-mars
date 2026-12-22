import {ColonyModel} from '@/common/models/ColonyModel';
import {ColonyName} from '@/common/colonies/ColonyName';
import {ColonyBenefit} from '@/common/colonies/ColonyBenefit';
import {ColonyMetadata} from '@/common/colonies/ColonyMetadata';
import {MAX_COLONY_TRACK_POSITION, MAX_COLONIES_PER_TILE} from '@/common/constants';
import {Resource} from '@/common/Resource';
import {Units} from '@/common/Units';
import {CardResource} from '@/common/CardResource';
import {ALL_COLONIES_TILES} from '@/server/colonies/ColonyManifest';
import {Econ} from './econ';
import {cardInfo} from './cards';

/* What each colony tile pays, by name. Printed on the tiles, so it never changes. */
const METADATA: ReadonlyMap<ColonyName, ColonyMetadata> = new Map(ALL_COLONIES_TILES.map((f) => [f.colonyName, new f.Factory().metadata]));

const UNIT_RESOURCES: ReadonlyArray<string> = ['megacredits', 'steel', 'titanium', 'plants', 'energy', 'heat'];

/* One way to pay a trade fee, from the fee's title, and what it costs the bot. */
export type TradeFee = {
  readonly index: number;
  readonly cost: number;
};

/*
 * The colony tiles as the bot sees them, and what trading and building colonies there is worth.
 *
 * Values are in M€ from the bot's side. A trade pays the income under the track marker (after any track bonus the
 * bot's cards give) and a colony bonus to every colony owner on the tile: the bot's own count for it, an
 * opponent's count against it.
 */
export class ColonyBoard {
  private readonly tradeOffset: number;

  constructor(private readonly econ: Econ) {
    let offset = 0;
    for (const c of econ.me.tableau) {
      offset += cardInfo(c.name)?.behavior?.colonies?.tradeOffset ?? 0;
    }
    this.tradeOffset = offset;
  }

  /* What one colony benefit is worth to the bot right now. */
  private benefit(type: ColonyBenefit, quantity: number, resource: Resource | undefined, cardResource: CardResource | undefined): number {
    const e = this.econ;
    const unit = resource !== undefined && UNIT_RESOURCES.includes(resource) ? resource as keyof Units : undefined;
    switch (type) {
    case ColonyBenefit.GAIN_RESOURCES:
      return unit === undefined ? quantity : quantity * e.unit(unit);
    case ColonyBenefit.GAIN_PRODUCTION:
      return unit === undefined ? quantity * 4 : e.productionChange(unit, quantity);
    case ColonyBenefit.DRAW_CARDS:
      return quantity * e.cardDraw();
    case ColonyBenefit.DRAW_EARTH_CARD:
      return quantity * e.cardDraw();
    case ColonyBenefit.DRAW_CARDS_AND_DISCARD_ONE:
      return 0.4 * e.cardDraw();
    case ColonyBenefit.DRAW_CARDS_AND_KEEP_ONE:
      return e.cardDraw() * (1 + 0.3 * Math.log(Math.max(1, quantity)));
    case ColonyBenefit.DRAW_CARDS_AND_BUY_ONE:
      return 0.5 * e.cardDraw();
    case ColonyBenefit.ADD_RESOURCES_TO_CARD:
      return e.behavior({addResourcesToAnyCard: {count: quantity, type: cardResource}});
    case ColonyBenefit.ADD_RESOURCES_TO_VENUS_CARD:
      return quantity;
    case ColonyBenefit.PLACE_OCEAN_TILE:
      return e.ocean();
    case ColonyBenefit.INCREASE_VENUS_SCALE:
      return e.globals({venus: quantity});
    case ColonyBenefit.GAIN_TR:
      return e.behavior({tr: quantity});
    case ColonyBenefit.GAIN_VP:
      return quantity * e.vp();
    case ColonyBenefit.STEAL_RESOURCES: {
      if (unit === undefined) {
        return quantity;
      }
      const most = Math.max(0, ...e.opponents.map((p) => p[unit]));
      return Math.min(quantity, most) * e.unit(unit) * (1 + e.attack());
    }
    case ColonyBenefit.LOSE_RESOURCES:
      return unit === undefined ? -quantity : -Math.min(quantity, e.me[unit]) * e.unit(unit);
    case ColonyBenefit.OPPONENT_DISCARD:
      return 0.5 * e.cardDraw() * e.attack();
    case ColonyBenefit.GAIN_INFLUENCE:
      return e.params.influenceValue;
    case ColonyBenefit.PLACE_DELEGATES:
      return quantity * 2;
    case ColonyBenefit.GAIN_CARD_DISCOUNT:
      return 1;
    default:
      return quantity;
    }
  }

  private metadata(colony: ColonyModel): ColonyMetadata | undefined {
    return METADATA.get(colony.name);
  }

  /* What a trade at this track position pays. */
  private income(meta: ColonyMetadata, position: number): number {
    const p = Math.max(0, Math.min(MAX_COLONY_TRACK_POSITION, position));
    const t = meta.trade;
    const resource = Array.isArray(t.resource) ? t.resource[p] : t.resource;
    return this.benefit(t.type, t.quantity[p], resource, meta.cardResource);
  }

  /* The colony bonus every trade at this tile pays each colony on it. */
  private colonyBonus(meta: ColonyMetadata): number {
    const c = meta.colony;
    return this.benefit(c.type, c.quantity, c.resource, meta.cardResource);
  }

  /* Gross value of trading with this colony now: income and colony bonuses, before the fee. */
  public tradeValue(colony: ColonyModel): number {
    const meta = this.metadata(colony);
    if (meta === undefined) {
      return colony.trackPosition;
    }
    // The bot moves the marker up only where that pays more ('no' tiles pay less higher up).
    const up = meta.shouldIncreaseTrack === 'no' ? 0 : this.tradeOffset;
    let v = Math.max(this.income(meta, colony.trackPosition), this.income(meta, colony.trackPosition + up));
    const bonus = this.colonyBonus(meta);
    for (const owner of colony.colonies) {
      v += owner === this.econ.me.color ? bonus : -bonus * this.econ.attack();
    }
    return v;
  }

  /* Gross value of only the income from this colony's track, as when copying another tile's trade income. */
  public incomeValue(colony: ColonyModel): number {
    const meta = this.metadata(colony);
    return meta === undefined ? colony.trackPosition : this.income(meta, colony.trackPosition);
  }

  /* Value of moving this colony's track marker `steps` up (negative for down), for whoever trades there next. */
  public trackShift(colony: ColonyModel, steps: number): number {
    const meta = this.metadata(colony);
    if (meta === undefined) {
      return steps;
    }
    return this.income(meta, colony.trackPosition + steps) - this.income(meta, colony.trackPosition);
  }

  /*
   * Value of building a colony on this tile: its placement bonus now, and the colony bonus from the trades the
   * table makes there for the rest of the game.
   */
  public buildValue(colony: ColonyModel): number {
    const meta = this.metadata(colony);
    if (meta === undefined || colony.colonies.length >= MAX_COLONIES_PER_TILE) {
      return 0;
    }
    const e = this.econ;
    const b = meta.build;
    const placement = this.benefit(b.type, b.quantity[colony.colonies.length] ?? 0, b.resource, meta.cardResource);
    // The track never drops below the number of colonies, so trades there pay a little more.
    const floor = colony.trackPosition < colony.colonies.length + 1 ? Math.max(0, this.trackShift(colony, 1)) * 0.5 : 0;
    return placement + this.colonyBonus(meta) * e.params.colonyTrades * e.annuity() + floor;
  }

  /* Best value of building a colony on any open tile the bot has no colony on yet, or 0 when none is open. */
  public bestBuild(): number {
    const me = this.econ.me.color;
    const open = this.econ.view.game.colonies.filter((c) => c.isActive && !c.colonies.includes(me) && c.colonies.length < MAX_COLONIES_PER_TILE);
    return Math.max(0, ...open.map((c) => this.buildValue(c)));
  }

  /*
   * Value of one more trade fleet: a trade each generation from now on, at the second-best colony open today
   * (the best one is what the fleets the bot has already go to), paid the cheapest standard way.
   */
  public fleetValue(gensLeft: number): number {
    const e = this.econ;
    const open = e.view.game.colonies.filter((c) => c.isActive);
    const values = open.map((c) => this.tradeValue(c)).sort((a, b) => b - a);
    const fee = Math.min(3 * e.unit('energy'), 3 * e.unit('titanium'), 9 * e.moneyWeight());
    const net = (values[1] ?? values[0] ?? 0) - fee;
    return Math.max(0, net) * (1 + e.annuity(gensLeft)) * 0.8;
  }

  /*
   * Cost to the bot of each way to pay a trade fee, by its title ("Pay 3 energy", "Pay 9 M€", "Pay 1 floater ...").
   *
   * Energy and titanium cost what the bot values them at; M€ costs its money weight. Card resources cost what a
   * resource on a card is worth, about 2 M€. Energy and titanium fees the bot does not hold enough for are left out.
   */
  public fees(titles: ReadonlyArray<string>): Array<TradeFee> {
    const e = this.econ;
    return titles.flatMap((title, index) => {
      if (/for free/i.test(title)) {
        return [{index, cost: 0}];
      }
      const m = /pay\s+(\d+)\s+(energy|titanium|M€)/i.exec(title);
      if (m === null) {
        const n = Number(/pay\s+(\d+)/i.exec(title)?.[1] ?? 1);
        return [{index, cost: 2 * n}];
      }
      const n = Number(m[1]);
      const what = m[2].toLowerCase();
      if ((what === 'energy' && n > e.me.energy) || (what === 'titanium' && n > e.me.titanium)) {
        return [];
      }
      const cost = what === 'energy' ? n * e.unit('energy') : what === 'titanium' ? n * e.unit('titanium') : n * e.moneyWeight();
      return [{index, cost}];
    });
  }
}
