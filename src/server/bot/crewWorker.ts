/* What each thread of a `ThreadCrew` runs: plays the worlds it is sent and answers with the results. */
import {parentPort, workerData} from 'worker_threads';
import {globalInitialize} from '@/server/globalInitialize';
import {markAsLiveServer} from '@/server/utils/server';
import {Judge} from './judge';
import {Playbook} from './plans';
import {SmartPolicy} from './policy';
import {Simulator} from './simulator';
import {CrewJob, CrewReply, CrewSettings} from './ThreadCrew';

markAsLiveServer();
globalInitialize();

const settings: CrewSettings = workerData;
const simulator = new Simulator(new Playbook(new SmartPolicy()), Judge.standard(), settings.winShare);

parentPort?.on('message', (job: CrewJob) => {
  let reply: CrewReply;
  try {
    reply = {id: job.id, results: simulator.playAll(job.problem, job.world, job.live)};
  } catch (e) {
    reply = {id: job.id, error: e instanceof Error ? e.message : String(e)};
  }
  parentPort?.postMessage(reply);
});
