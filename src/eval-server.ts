import { evalApi, evalToken, runEval, type EvalClient, type EvalItem, type EvalJudge, type EvalVerdict } from "./evals.js";
import { SDK_VERSION } from "./version.js";

/**
 * Evals started from the console. `serveEvals` tells CostKey which agents and
 * workflows this process can run, and asks for work every few seconds. When
 * someone presses Run on a dataset, it runs the cases through your function
 * here and sends the answers back. All requests go out from this process, so
 * it works on a laptop or in a private network, and your model keys stay put.
 */

type Task = (item: EvalItem) => unknown;

export interface EvalTarget {
  /** Your agent, workflow or model call for one case; return its answer. */
  task: Task;
  /** Shown under the name in the console. */
  description?: string;
  /** Your own scorer, instead of the judge or the default one. */
  score?: (item: EvalItem, output: any) => EvalVerdict | Promise<EvalVerdict>;
  judge?: EvalJudge;
  /** What this version is, e.g. { model, promptVersion }; shown on its runs. */
  configuration?: Record<string, unknown>;
  /** Cases run at once (default 2). */
  concurrency?: number;
}

export interface ServeEvalsOptions {
  /** What people can run, by the name the console shows. */
  targets: Record<string, Task | EvalTarget>;
  /** Compares answers with expected text by meaning, for every target without its own. */
  judge?: EvalJudge;
  /** A CostKey token that can run evals; default COSTKEY_API_TOKEN. */
  apiToken?: string;
}

export interface EvalServer {
  /** Stop taking work. A run in progress stops after the cases it is on. */
  stop: () => Promise<void>;
  /** Settles once stopped; rejects if the token isn't accepted. */
  done: Promise<void>;
}

interface Job { id: string; datasetId: string; target: string; name: string | null }

const POLL_MS = 3000;
const MAX_WAIT_MS = 60_000;
/** Also how soon a cancelled run stops. */
const HEARTBEAT_MS = 2000;

export function serveEvals(client: EvalClient | null, options: ServeEvalsOptions): EvalServer {
  if (!client) throw new Error("CostKey.serveEvals() needs CostKey.init() with a DSN first");
  const targets = new Map(Object.entries(options?.targets ?? {}).map(([name, target]) => [name, typeof target === "function" ? { task: target } : target] as const));
  if (targets.size === 0 || [...targets.values()].some((target) => typeof target?.task !== "function")) {
    throw new TypeError("CostKey.serveEvals() needs targets: { \"my-agent\": (item) => myAgent(item.text) }");
  }
  const token = evalToken(options.apiToken);
  if (!token) throw new Error("CostKey.serveEvals() needs a token that can run evals: pass apiToken or set COSTKEY_API_TOKEN (create one from a dataset's Run eval panel in the console)");

  const request = evalApi(client, token);
  const runnerId = `run_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
  const names = [...targets].map(([name, target]) => ({ name, ...(target.description ? { description: target.description } : {}) }));
  let stopping = false;
  let wake = (): void => {};
  const wait = (ms: number): Promise<void> => new Promise((resolve) => {
    if (stopping) { resolve(); return; }
    const timer = setTimeout(resolve, ms);
    wake = () => { clearTimeout(timer); resolve(); };
  });

  const runJob = async (job: Job): Promise<void> => {
    const target = targets.get(job.target)!;
    const path = `/eval-jobs/${encodeURIComponent(job.id)}/update`;
    let cancelled = false;
    let progress: { executionId?: string; total?: number } = {};
    const update = async (state: "running" | "completed" | "failed", error?: string): Promise<boolean> => {
      const response = await request(path, { runnerId, state, ...progress, ...(error ? { error } : {}) }).catch(() => null);
      if (!response?.ok) return false;
      const body = await response.json().catch(() => null) as { state?: string } | null;
      if (state === "running" && body?.state && body.state !== "running") cancelled = true;
      return true;
    };
    const finish = async (state: "completed" | "failed", error?: string): Promise<void> => {
      for (let attempt = 0; attempt < 3 && !await update(state, error); attempt++) await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
    };
    const heartbeat = setInterval(() => void update("running"), HEARTBEAT_MS);
    console.log(`[costkey] Running an eval on ${job.target}`);
    try {
      const summary = await runEval(client, {
        dataset: job.datasetId,
        name: job.name ?? job.target,
        task: target.task,
        score: target.score,
        judge: target.judge ?? options.judge,
        concurrency: target.concurrency,
        configuration: { target: job.target, ...target.configuration },
        apiToken: token,
      }, {
        started: (run) => { progress = run; void update("running"); },
        stopped: () => cancelled || stopping,
      });
      clearInterval(heartbeat);
      if (stopping && summary.total < (progress.total ?? 0)) await finish("failed", "The process running this eval was stopped");
      else if (!cancelled) await finish("completed");
      console.log(`[costkey] Eval on ${job.target}: ${summary.passed} of ${summary.scored} passed${cancelled ? " (cancelled)" : ""}`);
    } catch (reason) {
      clearInterval(heartbeat);
      const message = reason instanceof Error ? reason.message : String(reason);
      console.warn(`[costkey] Eval on ${job.target} failed: ${message}`);
      await finish("failed", message);
    }
  };

  const loop = async (): Promise<void> => {
    let failures = 0;
    let connected = false;
    while (!stopping) {
      const response = await request("/eval-runner/poll", { runnerId, host: await hostName(), sdk: `js/${SDK_VERSION}`, targets: names }).catch(() => null);
      if (response?.ok) {
        failures = 0;
        if (!connected) {
          connected = true;
          console.log(`[costkey] Ready to run evals on ${names.map((target) => target.name).join(", ")}. Start one from a dataset in the console.`);
        }
        const { job } = await response.json().catch(() => ({ job: null })) as { job: Job | null };
        if (job && targets.has(job.target)) { await runJob(job); continue; }
        await wait(POLL_MS);
        continue;
      }
      const status = response?.status;
      // These don't fix themselves; anything else (a deploy, a network blip) does.
      if (status === 400 || status === 401 || status === 403 || status === 404) {
        const body = await response!.json().catch(() => null) as { error?: string } | null;
        throw new Error(`CostKey.serveEvals() was refused (${status}): ${body?.error ?? "this CostKey server doesn't run evals from the console yet; update it"}`);
      }
      failures++;
      if (failures === 1) console.warn(`[costkey] Can't reach CostKey for evals${status ? ` (${status})` : ""}; retrying`);
      await wait(Math.min(MAX_WAIT_MS, POLL_MS * 2 ** Math.min(failures, 5)));
    }
    await request("/eval-runner/poll", { runnerId, targets: names, stopping: true }).catch(() => null);
  };

  const done = loop();
  // Reported here, so an app that serves evals next to its own work isn't taken down by it.
  done.catch((reason: unknown) => console.error(`[costkey] ${reason instanceof Error ? reason.message : String(reason)}`));
  return {
    done,
    stop: async () => {
      stopping = true;
      wake();
      await done.catch(() => undefined);
    },
  };
}

async function hostName(): Promise<string | undefined> {
  try { return (await import("node:os")).hostname(); } catch { return undefined; }
}
