import {expect} from 'chai';
import {Phase} from '@/common/Phase';
import {Judge} from '@/server/bot/judge';
import {Playbook} from '@/server/bot/plans';
import {SmartPolicy} from '@/server/bot/policy';
import {Problem, Simulator} from '@/server/bot/simulator';
import {Snapshot} from '@/server/bot/snapshot';
import {ThreadCrew} from '@/server/bot/ThreadCrew';
import {BotView} from '@/server/bot/view';
import {testGame} from '../TestGame';

describe('ThreadCrew', () => {
  let crew: ThreadCrew;

  beforeEach(() => {
    crew = new ThreadCrew(2, {winShare: 0});
  });

  afterEach(() => {
    crew.disband();
  });

  /* A choice between the policy's first two moves at the start of the action phase. */
  function problem(): Problem {
    const policy = new SmartPolicy();
    const [game] = testGame(2, {skipInitialCardSelection: false, expansions: {corpera: true, prelude: true}, draftVariant: true});
    Simulator.playOut(game, policy, (g) => g.phase === Phase.ACTION && g.deferredActions.length === 0);
    const player = game.activePlayer;
    return {
      before: Snapshot.of(game).toString(),
      seat: player.id,
      since: [],
      prompt: undefined,
      lines: policy.respond(BotView.of(player)).slice(0, 2).map((answer) => ({answer, plan: 'balanced'})),
      horizon: 0,
      seed: [1, 2, 3],
    };
  }

  it('plays worlds exactly like the thread that asks', async () => {
    const p = problem();
    const simulator = new Simulator(new Playbook(new SmartPolicy()), Judge.standard());

    const results = await Promise.all([0, 1, 2].map((world) => crew.play(p, world, [0, 1])));

    expect(results).deep.eq([0, 1, 2].map((world) => simulator.playAll(p, world, [0, 1])));
  }).timeout(20000);

  it('reports a world that cannot be played, and carries on', async () => {
    const p = problem();
    let message = '';
    try {
      await crew.play({...p, before: 'nonsense'}, 0, [0]);
    } catch (e) {
      message = String(e);
    }
    expect(message).contains('JSON');
    expect(crew.size).eq(2);
    expect(await crew.play(p, 0, [0])).has.length(1);
  }).timeout(20000);

  it('takes no more work once disbanded', async () => {
    crew.disband();
    expect(crew.size).eq(0);
    let refused = false;
    try {
      await crew.play(problem(), 0, [0]);
    } catch {
      refused = true;
    }
    expect(refused).is.true;
  });
});
