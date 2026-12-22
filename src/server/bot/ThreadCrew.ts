import * as os from 'os';
import * as path from 'path';
import {Worker} from 'worker_threads';
import {Crew, Incomparable, Problem, WorldResults} from './simulator';

/* A world for a thread to play. */
export type CrewJob = {id: number, problem: Problem, world: number, live: ReadonlyArray<number>};

/* What came of it: its results, or why there are none. */
export type CrewReply = {id: number, results: WorldResults | Incomparable} | {id: number, error: string};

/* What a thread needs to know to simulate like the thread that asks. */
export type CrewSettings = {winShare: number};

/* Most threads worth starting on any machine. */
const MOST_THREADS = 8;
/* Memory to have for each thread, in bytes. One takes 100 to 150 MB. */
const THREAD_MEMORY = 256 * 1024 * 1024;

type Pending = {
  readonly worker: Worker;
  readonly resolve: (results: WorldResults | Incomparable) => void;
  readonly reject: (error: Error) => void;
};

/*
 * Worker threads that play simulated worlds, so the bot thinks on several cores and the server stays responsive.
 *
 * The threads start with the first job, and don't keep the process alive. If one breaks, the crew disbands: jobs under
 * way fail, and its size drops to 0.
 */
export class ThreadCrew implements Crew {
  private workers: ReadonlyArray<Worker> | undefined;
  private readonly pending = new Map<number, Pending>();
  private jobs = 0;
  private disbanded = false;

  constructor(private readonly threads: number, private readonly settings: CrewSettings) {}

  /* How many threads this machine can spare. One core, and memory for one more, stay free for the server. */
  public static affordable(): number {
    const memory = Math.min(os.totalmem(), process.constrainedMemory() || Infinity);
    return Math.max(0, Math.min(MOST_THREADS, os.availableParallelism() - 1, Math.floor(memory / THREAD_MEMORY) - 1));
  }

  public get size(): number {
    return this.disbanded ? 0 : this.threads;
  }

  public play(problem: Problem, world: number, live: ReadonlyArray<number>): Promise<WorldResults | Incomparable> {
    if (this.size === 0) {
      return Promise.reject(new Error('The crew has disbanded'));
    }
    this.workers ??= Array.from({length: this.threads}, () => this.hire());
    const id = this.jobs++;
    const job: CrewJob = {id, problem, world, live};
    const worker = this.idlest(this.workers);
    return new Promise((resolve, reject) => {
      this.pending.set(id, {worker, resolve, reject});
      worker.postMessage(job);
    });
  }

  /* The one of `workers` with the fewest jobs waiting. */
  private idlest(workers: ReadonlyArray<Worker>): Worker {
    const load = new Map<Worker, number>();
    this.pending.forEach(({worker}) => load.set(worker, (load.get(worker) ?? 0) + 1));
    return workers.reduce((a, b) => (load.get(b) ?? 0) < (load.get(a) ?? 0) ? b : a);
  }

  /* Stops the threads. Jobs under way fail. */
  public disband(reason = 'The crew was disbanded'): void {
    this.disbanded = true;
    this.workers?.forEach((w) => void w.terminate());
    this.workers = undefined;
    this.pending.forEach((job) => job.reject(new Error(reason)));
    this.pending.clear();
  }

  private hire(): Worker {
    // Next to this file, and compiled or not just like it.
    const worker = new Worker(path.join(__dirname, `crewWorker${path.extname(__filename)}`), {workerData: this.settings});
    worker.unref();
    worker.on('message', (reply: CrewReply) => {
      const job = this.pending.get(reply.id);
      this.pending.delete(reply.id);
      if ('error' in reply) {
        job?.reject(new Error(reply.error));
      } else {
        job?.resolve(reply.results);
      }
    });
    worker.on('error', (error: Error) => this.disband(`A bot thread broke: ${error.message}`));
    worker.on('exit', (code) => {
      if (!this.disbanded) {
        this.disband(`A bot thread stopped with code ${code}`);
      }
    });
    return worker;
  }
}
