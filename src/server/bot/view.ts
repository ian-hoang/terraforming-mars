import {IGame} from '@/server/IGame';
import {IPlayer} from '@/server/IPlayer';
import {Board} from '@/server/boards/Board';
import {Space} from '@/server/boards/Space';
import {GameOptions} from '@/server/game/GameOptions';
import {Server} from '@/server/models/ServerModel';
import {cardsToModel, coloniesToModel} from '@/server/models/ModelUtils';
import {getTurmoilModel} from '@/server/models/TurmoilModel';
import {CardModel} from '@/common/models/CardModel';
import {GameModel} from '@/common/models/GameModel';
import {GameOptionsModel} from '@/common/models/GameOptionsModel';
import {PlayerViewModel, Protection, PublicPlayerModel} from '@/common/models/PlayerModel';
import {SpaceHighlight, SpaceModel} from '@/common/models/SpaceModel';
import {Expansion} from '@/common/cards/GameModule';
import {CardName} from '@/common/cards/CardName';
import {Resource} from '@/common/Resource';
import {TileType} from '@/common/TileType';
import {toName} from '@/common/utils/utils';

/* Expansions whose boards and players carry things the lean view leaves out. */
const FULL_VIEW_EXPANSIONS: ReadonlyArray<Expansion> = ['ares', 'moon', 'pathfinders', 'ceo', 'starwars', 'underworld', 'deltaProject'];

/* What decides how one space is modelled. */
type SpaceState = Pick<Space, 'tile' | 'player' | 'coOwner' | 'cube'>;

/* The model of a board's spaces, with the state it was built from. */
type ModelledBoard = {readonly states: ReadonlyArray<SpaceState>, readonly spaces: ReadonlyArray<SpaceModel>};

/*
 * A seat's view of its game, as `Server.getPlayerModel` builds it, for a bot that looks at it thousands of times.
 *
 * It holds the same values, less a few that only a screen needs: what is drawn on played cards, the names of map spaces,
 * and the markers some promo cards leave on them. The ones a bot seldom reads are worked out when they are read, and
 * what hasn't changed since the last view (the map, the game options) is shared with it. So read it before the game
 * moves on, and don't change it.
 */
export class BotView {
  private static readonly boards = new WeakMap<Board, ModelledBoard>();
  private static readonly options = new WeakMap<GameOptions, GameOptionsModel>();

  public static of(player: IPlayer): PlayerViewModel {
    const game = player.game;
    if (game.players.length < 2 || game.gameOptions.automa === true || FULL_VIEW_EXPANSIONS.some((e) => game.gameOptions.expansions[e])) {
      return Server.getPlayerModel(player);
    }
    let full: PlayerViewModel | undefined;
    const whole = () => {
      full ??= Server.getPlayerModel(player);
      return full;
    };
    const players = game.playersInGenerationOrder.map((p, i) => BotView.player(p, () => whole().players[i]));
    const thisPlayer = players.find((p) => p.color === player.color) ?? players[0];
    let hand: ReadonlyArray<CardModel> | undefined;
    return {
      get cardsInHand() {
        hand ??= cardsToModel(player, player.cardsInHand, {showCalculatedCost: true});
        return hand;
      },
      ceoCardsInHand: [],
      get dealtCorporationCards() {
        return whole().dealtCorporationCards;
      },
      get dealtPreludeCards() {
        return whole().dealtPreludeCards;
      },
      dealtCeoCards: [],
      get dealtProjectCards() {
        return whole().dealtProjectCards;
      },
      draftedCards: cardsToModel(player, player.draftedCards, {showCalculatedCost: true}),
      game: BotView.game(game),
      id: player.id,
      color: player.color,
      get pickedCorporationCard() {
        return whole().pickedCorporationCard;
      },
      preludeCardsInHand: cardsToModel(player, player.preludeCardsInHand),
      requestId: player.requestId,
      canUndo: false,
      thisPlayer,
      waitingFor: Server.getWaitingFor(player, player.getWaitingFor()),
      players,
      autopass: player.autopass,
    };
  }

  /*
   * A copy of `base` with `changes` made to it, for asking "what if".
   *
   * Everything else is read through to `base`, so what it works out on demand stays that way.
   */
  public static with<T extends object>(base: T, changes: Partial<T>): T {
    const copy: T = Object.create(base);
    for (const [key, value] of Object.entries(changes)) {
      Object.defineProperty(copy, key, {value, writable: true, enumerable: true, configurable: true});
    }
    return copy;
  }

  /* The public side of one player. `whole` is the same player in the full model, for what a bot seldom reads. */
  private static player(player: IPlayer, whole: () => PublicPlayerModel): PublicPlayerModel {
    const game = player.game;
    return {
      actionsTakenThisRound: player.actionsTakenThisRound,
      actionsTakenThisGame: player.actionsTakenThisGame,
      actionsThisGeneration: Array.from(player.actionsThisGeneration),
      alliedParty: player.alliedParty,
      get availableBlueCardActionCount() {
        return player.getPlayableActionCards().length;
      },
      cardCost: player.cardCost,
      cardDiscount: player.colonies.cardDiscount,
      cardsInHandNbr: player.cardsInHand.length,
      citiesCount: game.board.getCities(player).length,
      coloniesCount: player.getColoniesCount(),
      color: player.color,
      energy: player.energy,
      energyProduction: player.production.energy,
      fleetSize: player.colonies.getFleetSize(),
      get handicap() {
        return whole().handicap;
      },
      heat: player.heat,
      heatProduction: player.production.heat,
      id: undefined,
      influence: game.turmoil?.getInfluence(player) ?? 0,
      isActive: player.id === game.activePlayer.id,
      lastCardPlayed: player.lastCardPlayed,
      megacredits: player.megaCredits,
      megacreditProduction: player.production.megacredits,
      name: player.name,
      needsToDraft: player.needsToDraft,
      needsToResearch: !game.hasResearched(player),
      get noTagsCount() {
        return whole().noTagsCount;
      },
      plants: player.plants,
      plantProduction: player.production.plants,
      protectedResources: BotView.protectedResources(player),
      protectedProduction: BotView.protectedProduction(player),
      tableau: player.tableau.asArray().map((card) => {
        const model: CardModel = {name: card.name, resources: card.resourceCount, calculatedCost: card.cost};
        if (card.isDisabled) {
          model.isDisabled = true;
        }
        return model;
      }),
      get selfReplicatingRobotsCards() {
        return whole().selfReplicatingRobotsCards;
      },
      steel: player.steel,
      steelProduction: player.production.steel,
      steelValue: player.getSteelValue(),
      tags: player.tags.countAllTags(),
      terraformRating: player.terraformRating,
      get timer() {
        return whole().timer;
      },
      titanium: player.titanium,
      titaniumProduction: player.production.titanium,
      titaniumValue: player.getTitaniumValue(),
      tradesThisGeneration: player.colonies.usedTradeFleets,
      underworldData: player.underworldData,
      get victoryPointsBreakdown() {
        return whole().victoryPointsBreakdown;
      },
      get victoryPointsByGeneration() {
        return whole().victoryPointsByGeneration;
      },
      get globalParameterSteps() {
        return whole().globalParameterSteps;
      },
    };
  }

  private static game(game: IGame): GameModel {
    let milestones: GameModel['milestones'] | undefined;
    let awards: GameModel['awards'] | undefined;
    return {
      aresData: undefined,
      get awards() {
        awards ??= Server.getAwards(game);
        return awards;
      },
      colonies: coloniesToModel(game, game.colonies, false, true),
      deckSize: game.projectDeck.drawPile.length,
      discardPileSize: game.projectDeck.discardPile.length,
      get otherDeckSizes() {
        return Server.getGameModel(game).otherDeckSizes;
      },
      discardedColonies: game.discardedColonies.map(toName),
      get expectedPurgeTimeMs() {
        return game.expectedPurgeTimeMs();
      },
      gameAge: game.gameAge,
      gameOptions: BotView.gameOptions(game.gameOptions),
      generation: game.getGeneration(),
      globalsPerGeneration: [],
      isSoloModeWin: false,
      isTerraformed: game.marsIsTerraformed(),
      lastSoloGeneration: game.lastSoloGeneration(),
      get milestones() {
        milestones ??= Server.getMilestones(game);
        return milestones;
      },
      moon: undefined,
      name: game.name,
      oceans: game.board.getOceanSpaces().length,
      oxygenLevel: game.getOxygenLevel(),
      passedPlayers: game.getPassedPlayers(),
      pathfinders: undefined,
      phase: game.phase,
      spaces: BotView.spaces(game.board),
      spectatorId: game.spectatorId,
      step: game.lastSaveId,
      temperature: game.getTemperature(),
      tags: game.tags,
      turmoil: getTurmoilModel(game),
      undoCount: game.undoCount,
      venusScaleLevel: game.getVenusScaleLevel(),
    };
  }

  private static gameOptions(options: GameOptions): GameOptionsModel {
    let model = this.options.get(options);
    if (model === undefined) {
      model = Server.getGameOptionsAsModel(options);
      this.options.set(options, model);
    }
    return model;
  }

  /* The spaces of the board. The same array comes back for as long as no tile or marker on the board changes. */
  private static spaces(board: Board): ReadonlyArray<SpaceModel> {
    const last = this.boards.get(board);
    const same = (a: SpaceState, b: SpaceState) => a.tile === b.tile && a.player === b.player && a.coOwner === b.coOwner && a.cube === b.cube;
    if (last !== undefined && last.states.every((s, i) => same(s, board.spaces[i]))) {
      return last.spaces;
    }
    const states = board.spaces.map((s): SpaceState => ({tile: s.tile, player: s.player, coOwner: s.coOwner, cube: s.cube}));
    const spaces = board.spaces.map((s, i) => (last !== undefined && same(last.states[i], s) ? last.spaces[i] : BotView.space(board, s)));
    this.boards.set(board, {states, spaces});
    return spaces;
  }

  private static space(board: Board, space: Space): SpaceModel {
    const highlight: SpaceHighlight = space.volcanic ? 'volcanic' : board.noctisCitySpaceId === space.id ? 'noctis' : undefined;
    const tileType = space.tile?.tileType;
    const model: SpaceModel = {
      id: space.id,
      spaceType: space.spaceType,
      bonus: space.bonus,
      tileType,
      // Oceans have no owner, whoever placed them.
      color: tileType === TileType.OCEAN ? undefined : space.player?.color,
      highlight,
      coOwner: space.coOwner?.color,
    };
    if (space.cube !== undefined) {
      model.cube = space.cube;
    }
    return model;
  }

  private static protectedResources(player: IPlayer): Record<Resource, Protection> {
    const alloys = player.alloysAreProtected() ? 'on' : 'off';
    const plants = player.plantsAreProtected() ? 'on' : player.tableau.has(CardName.BOTANICAL_EXPERIENCE) ? 'half' : 'off';
    return {megacredits: 'off', steel: alloys, titanium: alloys, plants, energy: 'off', heat: 'off'};
  }

  private static protectedProduction(player: IPlayer): Record<Resource, Protection> {
    const all = player.tableau.has(CardName.PRIVATE_SECURITY) ? 'on' : 'off';
    const alloys = player.alloysAreProtected() ? 'on' : all;
    return {megacredits: all, steel: alloys, titanium: alloys, plants: all, energy: all, heat: all};
  }
}
