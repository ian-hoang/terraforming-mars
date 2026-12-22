/*
 * A game of two told in plain text to one of its seats: what happened, how things stand, and what it may do.
 */
import {SpaceBonus, spaceBonusToString} from '@/common/boards/SpaceBonus';
import {SpaceType} from '@/common/boards/SpaceType';
import {AWARD_COSTS, MAX_AWARDS, MAX_MILESTONES, MAX_OCEAN_TILES, MAX_OXYGEN_LEVEL, MAX_TEMPERATURE, MILESTONE_COST} from '@/common/constants';
import {Log} from '@/common/logs/Log';
import {LogMessageData} from '@/common/logs/LogMessageData';
import {LogMessageDataType} from '@/common/logs/LogMessageDataType';
import {LogMessageType} from '@/common/logs/LogMessageType';
import {Message} from '@/common/logs/Message';
import {CardModel} from '@/common/models/CardModel';
import {PlayerInputModel, SelectProjectCardToPlayModel} from '@/common/models/PlayerInputModel';
import {PlayerViewModel, PublicPlayerModel} from '@/common/models/PlayerModel';
import {SpaceModel} from '@/common/models/SpaceModel';
import {SpaceId} from '@/common/Types';
import {tileTypeToString} from '@/common/TileType';
import {partition} from '@/common/utils/utils';
import {IPlayer} from '@/server/IPlayer';
import {Server} from '@/server/models/ServerModel';
import {BoardView} from '@/server/bot/board';
import {Answers, printedName} from './answers';
import {CardText} from './cardText';

/* Hexes in each row of the map, top to bottom. */
const ROWS: ReadonlyArray<number> = [5, 6, 7, 8, 9, 8, 7, 6, 5];

/* Messages of the game log that tell a seat nothing. */
const SMALL_TALK = /^(Good luck|This game id was)/;

/* `n` with its sign, like "+3". */
function signed(n: number): string {
  return `${n < 0 ? '' : '+'}${n}`;
}

/*
 * The narrator of one seat's game. It tells what the seat's screen would show, and no more.
 *
 * The text of a card is told once, when the seat first comes across it.
 */
export class Narrator {
  /* Cards whose text the seat has been told. */
  private readonly known = new Set<string>();
  /* How many messages of the game log the seat has been told. */
  private told = 0;
  /* The generation the milestones and awards were last told in. */
  private raceTold = 0;
  /* The standings and the hand as they were last told. */
  private lastStandings = '';
  private lastHand = '';

  constructor(private readonly player: IPlayer, private readonly cards: CardText) {}

  /* What the seat's screen would show now. */
  public get view(): PlayerViewModel {
    return Server.getPlayerModel(this.player);
  }

  /* What happened since this was last asked, one line for each run of things the same side did. */
  public news(): string {
    const messages = this.player.game.gameLog;
    const fresh = messages.slice(this.told).filter((m) => m.playerId === undefined || m.playerId === this.player.id);
    this.told = messages.length;
    const answers = new Answers(this.view);
    const lines: Array<string> = [];
    let actor: string | undefined;
    for (const message of fresh) {
      const text = Narrator.text(message, answers).replace(/\s+/g, ' ').replace(/\bYou's\b/g, 'your').trim();
      if (SMALL_TALK.test(text)) {
        continue;
      }
      if (message.type === LogMessageType.NEW_GENERATION) {
        lines.push(`=== ${text} ===`);
        actor = undefined;
        continue;
      }
      const subject = ['You', 'Bot'].find((who) => text.startsWith(`${who} `));
      if (subject !== undefined && subject === actor) {
        lines[lines.length - 1] += `; ${text.slice(subject.length).trim()}`;
      } else {
        lines.push(text);
      }
      actor = subject;
    }
    return lines.join('\n');
  }

  /*
   * The decision the seat has to make, with the text of cards it hasn't met yet.
   *
   * How things stand is only told when it has changed since the last time, or always if `again` is true.
   */
  public prompt(again = false): string {
    const view = this.view;
    const input = view.waitingFor;
    if (input === undefined) {
      return 'There is nothing for you to decide right now.';
    }
    const parts: Array<string> = [];
    const standings = this.standings(view);
    if (again || standings !== this.lastStandings) {
      this.lastStandings = standings;
      parts.push(standings);
    }
    if (view.game.generation > this.raceTold && view.players.every((p) => p.tableau.length > 0)) {
      this.raceTold = view.game.generation;
      parts.push(this.races(view));
    }
    const fresh = this.fresh([...Narrator.cardsIn(input), ...view.cardsInHand, ...view.preludeCardsInHand, ...view.players.flatMap((p) => p.tableau)]);
    if (fresh.length > 0) {
      parts.push(`Cards you haven't seen before:\n${fresh.map((text) => `  ${text}`).join('\n')}`);
    }
    const hand = view.cardsInHand.map((card) => this.card(card)).join(', ');
    if (again || hand !== this.lastHand) {
      this.lastHand = hand;
      // Unless the menu is about to list it.
      if (input.type !== 'or' || !input.options.some((option, i) => Answers.labels(input)[i] === 'play' && Narrator.isOpen(option))) {
        parts.push(`Your hand: ${hand || 'empty'}`);
      }
    }
    parts.push(this.menu(view, input));
    return parts.join('\n');
  }

  /* Everything on the table: standings, races, what both sides have played, and the seat's hand. */
  public state(): string {
    const view = this.view;
    const played = view.players.map((p) =>
      `${new Answers(view).who(p.color)} played: ${p.tableau.map((card) => this.card({...card, calculatedCost: undefined})).join(', ') || 'nothing yet'}`);
    const hand = view.cardsInHand.map((card) => `  ${this.cards.of(card.name)}${card.calculatedCost === undefined ? '' : ` Costs you ${card.calculatedCost} M€ now.`}`);
    return [this.standings(view), this.races(view), ...played, `Your hand:${hand.length === 0 ? ' empty' : `\n${hand.join('\n')}`}`].join('\n');
  }

  /* The map of Mars, with what is on it and which bonuses are left. */
  public map(): string {
    const view = this.view;
    const board = BoardView.of(view.game.spaces);
    const mars = view.game.spaces.filter((s) => /^\d+$/.test(s.id)).sort((a, b) => Number(a.id) - Number(b.id));
    const cell = (s: SpaceModel) => {
      const owner = s.color === undefined ? '' : s.color === view.color ? 'y' : 'b';
      const tile = board.isOcean(s) ? 'O' : board.isGreenery(s) ? 'G' : board.isCity(s) ? 'C' : s.tileType !== undefined ? 'X' : '';
      return `${s.id}${tile === '' ? (s.spaceType === SpaceType.OCEAN ? '~' : '.') : tile}${owner}`.padEnd(6);
    };
    let next = 0;
    const rows = ROWS.map((count) => {
      const row = mars.slice(next, next + count);
      next += count;
      return `${' '.repeat((9 - count) * 3)}${row.map(cell).join('')}`.trimEnd();
    });
    const bonuses = mars.filter((s) => s.tileType === undefined && s.bonus.length > 0).map((s) => `${s.id} ${Narrator.bonus(s)}`);
    return [
      'Each hex touches the ones beside it and the nearest two in the rows above and below.',
      '. land, ~ kept for oceans, O ocean, G greenery, C city, X other tile; y yours, b the bot\'s',
      ...rows,
      `Bonuses left: ${bonuses.join(', ')}`,
      ...mars.filter((s) => s.highlight === 'noctis' && s.tileType === undefined).map((s) => `${s.id} is kept for Noctis City.`),
    ].join('\n');
  }

  /* The text of the card called `name`, as closely as it can be made out. */
  public lookUp(name: string): string {
    const view = this.view;
    const wanted = name.trim().toLowerCase();
    const near = [view.waitingFor === undefined ? [] : Narrator.cardsIn(view.waitingFor), view.cardsInHand, ...view.players.map((p) => p.tableau)].flat();
    const card = near.find((c) => c.name.toLowerCase().startsWith(wanted));
    return this.cards.of(card?.name ?? name.trim());
  }

  /* The final score, line by line. */
  public result(): string {
    const view = this.view;
    const answers = new Answers(view);
    const lines = view.players.map((p) => {
      const v = p.victoryPointsBreakdown;
      return `${answers.who(p.color)}: ${v.total} VP = ${v.terraformRating} TR + ${v.milestones} milestones + ${v.awards} awards + ` +
        `${v.greenery} greeneries + ${v.city} cities + ${v.victoryPoints} cards; ${p.megacredits} M€ left`;
    });
    return `GAME OVER after ${view.game.generation} generations.\n${lines.join('\n')}`;
  }

  // ---------- How things stand ----------

  private standings(view: PlayerViewModel): string {
    const {temperature, oxygenLevel, oceans, generation} = view.game;
    const left = (steps: number) => (steps === 0 ? 'done' : `${steps} to go`);
    return [
      `Generation ${generation}. Temperature ${signed(temperature)}°C (${left((MAX_TEMPERATURE - temperature) / 2)}), ` +
        `oxygen ${oxygenLevel}% (${left(MAX_OXYGEN_LEVEL - oxygenLevel)}), oceans ${oceans} of ${MAX_OCEAN_TILES}`,
      ...[view.thisPlayer, ...view.players.filter((p) => p.color !== view.color)].map((p) => this.side(view, p)),
    ].join('\n');
  }

  /* One side's resources, with production in brackets, and tags. */
  private side(view: PlayerViewModel, p: PublicPlayerModel): string {
    const worth = (value: number, usual: number) => (value === usual ? '' : `, worth ${value} each`);
    const tags = Object.entries(p.tags).filter(([, n]) => n > 0).map(([tag, n]) => `${n} ${tag}`);
    const {total} = p.victoryPointsBreakdown;
    return [
      `${new Answers(view).who(p.color)}: TR ${p.terraformRating}`,
      `${p.megacredits} M€ (${signed(p.megacreditProduction)})`,
      `${p.steel} steel (${signed(p.steelProduction)}${worth(p.steelValue, 2)})`,
      `${p.titanium} titanium (${signed(p.titaniumProduction)}${worth(p.titaniumValue, 3)})`,
      `${p.plants} plants (${signed(p.plantProduction)})`,
      `${p.energy} energy (${signed(p.energyProduction)})`,
      `${p.heat} heat (${signed(p.heatProduction)})`,
      `${p.cardsInHandNbr} card(s) in hand`,
      `tags: ${tags.length === 0 ? 'none' : tags.join(' ')}`,
      ...(total > 0 ? [`${total} VP so far`] : []),
      ...(view.game.passedPlayers.includes(p.color) ? ['has passed'] : []),
    ].join(', ');
  }

  /* The milestones and awards, and how far both sides are with each. */
  private races(view: PlayerViewModel): string {
    const answers = new Answers(view);
    const {milestones, awards} = this.player.game;
    const about = (all: ReadonlyArray<{name: string, description: string}>, name: string) => all.find((x) => x.name === name)?.description.replace(/\.$/, '') ?? '';
    const scores = (list: ReadonlyArray<{color: PublicPlayerModel['color'], score: number}>) => list.map((s) => `${answers.who(s.color).toLowerCase()} ${s.score}`).join(', ');
    const claimed = view.game.milestones.filter((m) => m.color !== undefined).length;
    const funded = view.game.awards.filter((a) => a.color !== undefined).length;
    return [
      `Milestones (${MILESTONE_COST} M€ to claim, 5 VP, ${MAX_MILESTONES - claimed} left): ` + view.game.milestones.map((m) =>
        `${m.name} [${about(milestones, m.name)}] ${m.color === undefined ? scores(m.scores) || 'gone' : `claimed by ${answers.who(m.color)}`}`).join('; '),
      `Awards (${funded < MAX_AWARDS ? `${AWARD_COSTS[funded]} M€ to fund, ` : ''}5 VP to whoever is first at the end, ${MAX_AWARDS - funded} left): ` + view.game.awards.map((a) =>
        `${a.name} [${about(awards, a.name)}] ${a.color === undefined ? '' : `funded by ${answers.who(a.color)}, `}${scores(a.scores) || 'gone'}`).join('; '),
    ].join('\n');
  }

  // ---------- The decision ----------

  private menu(view: PlayerViewModel, input: PlayerInputModel): string {
    const answers = new Answers(view);
    const title = Narrator.text(input.title, answers).trim();
    const warning = Narrator.text(input.warning, answers);
    const head = `>> ${title === '' ? 'Choose' : title}${warning === '' ? '' : ` (${warning})`}`;
    if (input.type === 'or') {
      const labels = Answers.labels(input);
      const lines = input.options.flatMap((option, i) => (Narrator.isOpen(option) ? [`  ${labels[i]}${this.option(view, option, labels[i])}`] : []));
      return `${head}. Type one of:\n${lines.join('\n')}`;
    }
    if (input.type === 'and' || input.type === 'initialCards') {
      const lines = input.options.map((option) => `  ${Narrator.text(option.title, answers)}: ${this.choices(view, option)}`);
      return `${head}. Type ${input.options.length} answers with | between them, in this order:\n${lines.join('\n')}`;
    }
    return `${head}. Type ${this.choices(view, input)}`;
  }

  /* False for a choice of cards or projects of which none can be had right now. */
  private static isOpen(input: PlayerInputModel): boolean {
    return input.type !== 'projectCard' || input.cards.some((card) => card.isDisabled !== true);
  }

  /* What follows `label` in a menu. */
  private option(view: PlayerViewModel, input: PlayerInputModel, label: string): string {
    const answers = new Answers(view);
    const title = Narrator.text(input.title, answers);
    switch (label) {
    case 'play':
    case 'project':
    case 'action':
      return ` ${this.choices(view, input)}`;
    case 'sell':
      return ' <cards from your hand, with commas> - for 1 M€ each';
    default:
      break;
    }
    switch (input.type) {
    case 'option': {
      const warnings = (input.warnings ?? []).filter((w) => w !== 'pass');
      return ` - ${title}${warnings.length === 0 ? '' : ` (warning: ${warnings.join(', ')})`}`;
    }
    case 'or':
      return ` <name> - ${title}: ${input.options.map((option) => Narrator.text(option.title, answers)).join(', ')}`;
    default:
      return ` - ${title}: ${this.choices(view, input)}`;
    }
  }

  /* What there is to choose from in `input`, starting with the form the answer takes. */
  private choices(view: PlayerViewModel, input: PlayerInputModel): string {
    const answers = new Answers(view);
    switch (input.type) {
    case 'card': {
      const enabled = input.cards.filter((card) => card.isDisabled !== true);
      const form = input.max === 1 ? (input.min === 0 ? '<card> or none' : '<card>') : `${input.min === input.max ? input.min : `${input.min} to ${input.max}`} <cards, with commas>${input.min === 0 ? ' or none' : ''}`;
      const inPlay = new Set(view.players.flatMap((p) => p.tableau).map((card) => card.name));
      return `${form}: ${enabled.map((card) => this.card(inPlay.has(card.name) ? {...card, calculatedCost: undefined} : card)).join(', ')}`;
    }
    case 'projectCard':
      return this.plays(answers, input);
    case 'space':
      return `<space>:\n${input.spaces.map((id) => `    ${this.space(view, id)}`).join('\n')}`;
    case 'player':
    case 'delegate':
      return `<who>: ${input.players.map((color) => answers.who(color)).join(', ')}`;
    case 'amount':
      return `<number from ${input.min} to ${input.max}>`;
    case 'payment':
      return `auto, or say how, like "pay 5 mc 2 heat", for ${input.amount} M€. You can use ` +
        ['mc', ...Object.entries(input.paymentOptions).filter(([, on]) => on).map(([unit]) => unit)].join(', ');
    case 'colony':
      return `<colony>: ${input.coloniesModel.map((colony) => colony.name).join(', ')}`;
    case 'party':
      return `<party>: ${input.parties.join(', ')}`;
    case 'globalEvent':
      return `<event>: ${input.globalEventNames.join(', ')}`;
    case 'resource':
      return `<resource>: ${input.include.join(', ')}`;
    case 'resources':
      return `<${input.count} resources, like "1 steel 1 plants">`;
    case 'productionToLose':
      return `<${input.payProduction.cost} steps of production to lose, like "1 energy 1 heat">`;
    case 'or':
      return this.menu(view, input);
    default:
      return Narrator.text(input.title, answers);
    }
  }

  /* The cards or standard projects on offer, what each costs, and what it is paid with if not just M€. */
  private plays(answers: Answers, input: SelectProjectCardToPlayModel): string {
    const offered = input.cards.filter((card) => card.isDisabled !== true).map((card) => {
      const payment = answers.automatic(card, input);
      const special = payment === undefined || payment.megacredits === (card.calculatedCost ?? 0) ? '' : ` (pays ${Answers.listed(payment)})`;
      return `${this.card(card)}${special}`;
    });
    const [possible, dear] = partition(input.cards.filter((card) => card.isDisabled === true), (card) => answers.automatic(card, input) !== undefined);
    const rest = (why: string, cards: ReadonlyArray<CardModel>) => (cards.length === 0 ? '' : `. ${why}: ${cards.map((card) => this.card(card)).join(', ')}`);
    return `<name>: ${offered.join(', ')}${rest('Too expensive now', dear)}${rest('Not allowed now', possible)}`;
  }

  /* A card by name, with its cost to the seat, the resources on it, and any warning. */
  private card(card: CardModel): string {
    const notes = [
      ...(card.resources === undefined || card.resources === 0 ? [] : [`${card.resources} on it`]),
      ...(card.warnings ?? []).map((warning) => `warning: ${warning}`),
    ];
    return `${printedName(card.name)}${card.calculatedCost === undefined || card.calculatedCost === 0 ? '' : ` ${card.calculatedCost}`}${notes.length === 0 ? '' : ` [${notes.join('; ')}]`}`;
  }

  /* A space of the map: what placing a tile there gives, and what is around it. */
  private space(view: PlayerViewModel, id: SpaceId): string {
    const board = BoardView.of(view.game.spaces);
    const space = board.get(id);
    if (space === undefined || !/^\d+$/.test(id)) {
      return `${id} (not on Mars)`;
    }
    const answers = new Answers(view);
    const owner = (s: SpaceModel) => (s.color === undefined ? '' : s.color === view.color ? 'your ' : `the ${answers.who(s.color).toLowerCase()}'s `);
    const around = board.adjacent(id);
    const tiles = around.filter((s) => s.tileType !== undefined).map((s) => `${owner(s)}${s.tileType === undefined ? '' : tileTypeToString[s.tileType]} ${s.id}`);
    const open = around.filter((s) => board.isOpenLand(s)).length;
    const water = around.filter((s) => s.tileType === undefined && s.spaceType === SpaceType.OCEAN).length;
    return [
      `${id}${space.bonus.length === 0 ? '' : ` +${Narrator.bonus(space)}`}`,
      tiles.length === 0 ? 'no tiles around' : `next to ${tiles.join(', ')}`,
      `${open} open land and ${water} open ocean spaces around`,
    ].join('; ');
  }

  // ---------- Small things ----------

  /* The text of the cards among `cards` that the seat hasn't been told yet. They count as told from now on. */
  private fresh(cards: ReadonlyArray<CardModel>): ReadonlyArray<string> {
    const names = [...new Set(cards.map((card) => card.name))].filter((name) => !this.known.has(name) && !name.endsWith(':SP'));
    names.forEach((name) => this.known.add(name));
    return names.map((name) => this.cards.of(name));
  }

  /* Every card the seat can choose in `input`, but for standard projects. */
  private static cardsIn(input: PlayerInputModel): ReadonlyArray<CardModel> {
    switch (input.type) {
    case 'or':
    case 'and':
    case 'initialCards':
      return input.options.flatMap((option) => Narrator.cardsIn(option));
    case 'card':
      return input.cards;
    case 'projectCard':
      return input.cards.filter((card) => card.standardProjectCanPayWith === undefined);
    default:
      return [];
    }
  }

  /* What placing a tile on `space` gives, like "2 plant". */
  private static bonus(space: SpaceModel): string {
    const counts = new Map<SpaceBonus, number>();
    space.bonus.forEach((bonus) => counts.set(bonus, (counts.get(bonus) ?? 0) + 1));
    return [...counts].map(([bonus, n]) => `${n} ${spaceBonusToString(bonus).toLowerCase()}`).join(' ');
  }

  /* A message of the game as the seat reads it, with names and words in place of colors and icons. */
  private static text(message: string | Message | undefined, answers: Answers): string {
    const text = message === undefined || typeof message === 'string' ? message ?? '' : Log.applyData(message, (datum) => Narrator.datum(datum, answers));
    return text.replace(/:i:tr:/g, ' TR').replace(/:p:([\w-]+):/g, ' $1 production').replace(/:c?r:([\w-]+):/g, ' $1');
  }

  /* One of the names and numbers in a message, as text. */
  private static datum(datum: LogMessageData, answers: Answers): string {
    switch (datum?.type) {
    case undefined:
      return '';
    case LogMessageDataType.PLAYER:
      return answers.who(datum.value);
    case LogMessageDataType.CARD:
      return printedName(datum.value);
    case LogMessageDataType.CARDS:
      return datum.value.map(printedName).join(', ');
    case LogMessageDataType.TILE_TYPE:
      return tileTypeToString[datum.value];
    case LogMessageDataType.SPACE_BONUS:
      return spaceBonusToString(datum.value);
    case LogMessageDataType.RESOURCE:
    case LogMessageDataType.CARD_RESOURCE:
      return ` ${datum.value}`;
    case LogMessageDataType.PRODUCTION:
      return ` ${datum.value} production`;
    default:
      return String(datum.value);
    }
  }
}
