import {expect} from 'chai';
import {IGame} from '@/server/IGame';
import {Server} from '@/server/models/ServerModel';
import {Phase} from '@/common/Phase';
import {PlayerViewModel} from '@/common/models/PlayerModel';
import {SmartPolicy} from '@/server/bot/policy';
import {Simulator} from '@/server/bot/simulator';
import {BotView} from '@/server/bot/view';
import {testGame} from '../TestGame';
import {addGreenery} from '../TestingUtils';

const policy = new SmartPolicy();

/* The view as plain data, without what the lean view says it leaves out. */
function plain(view: PlayerViewModel): unknown {
  const copy: PlayerViewModel = JSON.parse(JSON.stringify(view));
  for (const p of [copy.thisPlayer, ...copy.players]) {
    for (const c of p.tableau) {
      delete c.discount;
      delete c.bonusResource;
      delete c.warnings;
    }
  }
  for (const s of copy.game.spaces) {
    delete s.a9;
    delete s.nomads;
    delete s.cathedral;
    delete s.gagarin;
  }
  return copy;
}

describe('BotView', () => {
  for (const run of [
    {name: 'the standard game', expansions: {corpera: true, prelude: true}},
    {name: 'every official expansion', expansions: {corpera: true, prelude: true, prelude2: true, venus: true, colonies: true, turmoil: true, promo: true}},
  ] as const) {
    it(`shows a seat what the server shows it, in ${run.name}`, () => {
      const [game] = testGame(2, {skipInitialCardSelection: false, expansions: run.expansions, draftVariant: true});
      let looks = 0;
      Simulator.playOut(game, policy, (g: IGame) => {
        if (looks % 25 === 0) {
          for (const player of g.players) {
            expect(plain(BotView.of(player))).deep.eq(plain(Server.getPlayerModel(player)));
          }
        }
        looks++;
        return g.phase === Phase.ACTION && g.generation > 6;
      });
      expect(looks).greaterThan(50);
    });
  }

  it('shares the map between views until a tile lands on it', () => {
    const [/* game */, player] = testGame(2);
    const before = BotView.of(player).game.spaces;
    expect(BotView.of(player).game.spaces).eq(before);

    const greenery = addGreenery(player);
    const after = BotView.of(player).game.spaces;

    expect(after).not.eq(before);
    expect(after.filter((s, i) => s !== before[i]).map((s) => s.id)).deep.eq([greenery.id]);
  });

  it('changes a copy without touching the original', () => {
    const [/* game */, player] = testGame(2);
    const view = BotView.of(player);
    const richer = BotView.with(view.thisPlayer, {megacredits: 99});

    expect(richer.megacredits).eq(99);
    expect(richer.terraformRating).eq(view.thisPlayer.terraformRating);
    expect(view.thisPlayer.megacredits).eq(player.megaCredits);
  });
});
