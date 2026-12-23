import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getCallContext } from "../context.js";
import { runEval, type EvalClient, type EvalItem } from "../evals.js";
import { serveEvals } from "../eval-server.js";

const rows = [
  { id: "a", label: "Golden", input: "Can I get a refund?", expected: "30 days" },
  { id: "b", label: "Golden", input: "Where is my order?", expected: "It shipped" },
  { id: "c", label: "Golden", input: { orderId: 7 }, expected: { status: "lost" } },
];

describe("evals run from the console", () => {
  const originalFetch = globalThis.fetch;
  let posts: Array<{ path: string; body: any }>;
  let jobs: Array<Record<string, unknown>>;
  let pollStatus: number;
  let resultsStatus: number;
  let jobState: string;
  const events: Array<Record<string, unknown>> = [];
  const client: EvalClient = { apiBase: "https://ck.test/api/v1", projectId: "proj", enqueue: (event) => events.push(event as unknown as Record<string, unknown>), flush: async () => {} };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const answers = () => posts.filter((post) => post.path.endsWith("/results")).flatMap((post) => post.body.results);
  const updates = () => posts.filter((post) => post.path.endsWith("/update")).map((post) => post.body);

  beforeEach(() => {
    posts = []; jobs = []; events.length = 0; pollStatus = 200; resultsStatus = 200; jobState = "running";
    for (const method of ["log", "warn", "error"] as const) vi.spyOn(console, method).mockImplementation(() => {});
    globalThis.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
      const path = String(input).replace("https://ck.test/api/v1/projects/proj", "");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer ck_pat_test");
      if (init?.method === "POST") {
        posts.push({ path, body: JSON.parse(String(init.body)) });
        if (path === "/eval-runner/poll") return pollStatus === 200 ? json({ job: jobs.shift() ?? null }) : json({ error: "This token can't run evals." }, pollStatus);
        if (path.endsWith("/update")) return json({ state: jobState });
        if (path.endsWith("/results")) return json({ saved: 1 }, resultsStatus);
      }
      if (path === "/datasets") return json({ datasets: [{ id: "ds_1", name: "support", revision: 2 }] });
      if (path === "/datasets/ds_1/export") return new Response(rows.map((row) => JSON.stringify(row)).join("\n"));
      return json({}, 404);
    }) as unknown as typeof fetch;
  });
  afterEach(() => { globalThis.fetch = originalFetch; vi.restoreAllMocks(); });

  it("runs a job through the named target, judges it, and sends the answers", async () => {
    jobs.push({ id: "evj_1", datasetId: "ds_1", target: "support-agent", name: "New prompt" });
    const phases: string[] = [];
    const server = serveEvals(client, {
      apiToken: "ck_pat_test",
      targets: {
        "support-agent": {
          description: "Answers customers",
          configuration: { model: "m1" },
          task: async (item) => {
            phases.push(`task:${getCallContext().phase}`);
            if (item.id === "c") return { status: "lost", eta: null };
            return item.text === "Can I get a refund?" ? "You have a month." : "No idea";
          },
        },
        "other-workflow": () => null,
      },
      judge: async (prompt) => {
        phases.push(`judge:${getCallContext().phase}`);
        return `Sure:\n{"pass": ${prompt.includes("a month")}, "reason": "Compared"}`;
      },
    });
    await vi.waitFor(() => expect(updates().some((update) => update.state === "completed")).toBe(true));
    await server.stop();
    await server.done;

    expect(posts[0]).toMatchObject({ path: "/eval-runner/poll", body: { targets: [{ name: "support-agent", description: "Answers customers" }, { name: "other-workflow" }] } });
    expect(posts.at(-1)!.body.stopping).toBe(true);
    const byItem = Object.fromEntries(answers().map((answer) => [answer.itemId, answer]));
    expect(byItem["a"]).toMatchObject({ output: "You have a month.", pass: true, reason: "Compared", error: null });
    expect(byItem["b"]).toMatchObject({ output: "No idea", pass: false });
    // Fields are compared exactly; the judge is only for text.
    expect(byItem["c"]).toMatchObject({ output: { status: "lost", eta: null }, pass: true, reason: "Has the expected fields" });
    expect(phases.filter((phase) => phase === "task:candidate")).toHaveLength(3);
    expect(phases.filter((phase) => phase === "judge:judge")).toHaveLength(2);
    const done = updates().at(-1);
    expect(done).toMatchObject({ state: "completed", total: 3 });
    expect(posts.find((post) => post.path.endsWith("/results"))!.path).toBe(`/datasets/ds_1/evals/${done.executionId}/results`);
    expect(events.filter((event) => event["eventType"] === "score" && event["name"] === "New prompt")).toHaveLength(3);
  });

  it("stops when the run is cancelled in the console", async () => {
    jobs.push({ id: "evj_1", datasetId: "ds_1", target: "t", name: null });
    jobState = "cancelled";
    let ran = 0;
    const server = serveEvals(client, { apiToken: "ck_pat_test", targets: { t: { concurrency: 1, task: async () => { ran++; await new Promise((resolve) => setTimeout(resolve, 20)); return "x"; } } } });
    await vi.waitFor(() => expect(posts.filter((post) => post.path === "/eval-runner/poll").length).toBeGreaterThan(1));
    await server.stop();
    expect(ran).toBeLessThan(3);
    expect(updates().every((update) => update.state === "running")).toBe(true);
  });

  it("gives up on a token that can't run evals, and says why", async () => {
    pollStatus = 403;
    const server = serveEvals(client, { apiToken: "ck_pat_test", targets: { t: () => null } });
    await expect(server.done).rejects.toThrow(/refused \(403\): This token can't run evals/);
    expect(() => serveEvals(client, { apiToken: "ck_pat_test", targets: {} })).toThrow(/needs targets/);
    expect(() => serveEvals(null, { targets: { t: () => null } })).toThrow(/CostKey.init/);
  });

  it("runEval with a read-only token still finishes, and a broken judge leaves the answer unscored", async () => {
    resultsStatus = 403;
    const summary = await runEval(client, {
      dataset: "support", apiToken: "ck_pat_test",
      task: (item: EvalItem) => { if (item.id === "b") throw new Error("boom"); return "It is 30 days"; },
      judge: () => "I can't say",
    });
    expect([summary.total, summary.scored, summary.passed, summary.failed, summary.errors]).toEqual([3, 2, 0, 2, 2]);
    expect(summary.results.find((result) => result.itemId === "a")).toMatchObject({ pass: null, reason: "The answer couldn't be scored" });
    expect(console.warn).toHaveBeenCalledTimes(1);
  });
});
