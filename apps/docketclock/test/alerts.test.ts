/**
 * alerts.test.ts — the cloud alert rules (src/alerts/):
 *   - evaluate(): each Mini rule ported (poller, passes, llm, accuracy, api, review queue), and the
 *     "no input → no ping" rule for checks whose pass did not run;
 *   - report.ts: config parsing, delivery URLs (hc-ping.com/<key>/<slug>[/fail]), never throws;
 *   - recentPassFailures(): the poll_cycles look-back (needs a THROWAWAY Postgres, like cycle-log.test.ts).
 *
 *   DATABASE_URL=postgres://... tsx test/alerts.test.ts
 */
import { createClient } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";
import { CHECKS, RULES } from "../src/alerts/checks.js";
import {
  evaluate,
  type CycleSignals,
  type Ping,
} from "../src/alerts/evaluate.js";
import {
  alertConfig,
  deliver,
  probeApi,
  recentPassFailures,
} from "../src/alerts/report.js";
import { recordPollCycle, type PassRecord } from "../src/poll/cycle-log.js";

let failures = 0;
const out: string[] = [];
function assert(name: string, cond: boolean, detail = "") {
  out.push(
    `  ${cond ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`,
  );
  if (!cond) failures++;
}

const ok = (name: string, summary: PassRecord["summary"] = {}): PassRecord => ({
  name,
  ok: true,
  ms: 1,
  summary,
});
const bad = (name: string, error = "boom"): PassRecord => ({
  name,
  ok: false,
  ms: 1,
  summary: {},
  error,
});

const NOW = new Date("2026-11-19T10:31:00Z");

const base = (over: Partial<CycleSignals> = {}): CycleSignals => ({
  now: NOW,
  outcome: "ok",
  passes: [
    ok("chain", { llmCalls: 10, llmErrors: 0 }),
    ok("verify"),
    ok("queue_stats"),
  ],
  recentPassFailures: [],
  accuracy: { ratio: 0.99, sample: 50 },
  queue: { escalated: 0, oldestAgeSeconds: 3600 },
  api: null,
  ...over,
});

const ping = (pings: Ping[], check: Ping["check"]) =>
  pings.find((p) => p.check === check);

try {
  // ── evaluate ─────────────────────────────────────────────────────────────────────────────────────
  {
    const ev = evaluate(base());
    assert(
      "healthy cycle: poller, passes, llm, accuracy all succeed",
      ["poller", "passes", "llm", "accuracy"].every(
        (c) => ping(ev.pings, c as Ping["check"])?.kind === "success",
      ),
    );
    assert(
      "healthy cycle: no api ping when not probed",
      !ping(ev.pings, "api"),
    );
    assert(
      "healthy cycle: review queue clear → review success",
      ping(ev.pings, "review")?.kind === "success",
    );
  }
  {
    const ev = evaluate(base({ outcome: "failed", passes: [] }));
    assert(
      "failed cycle → poller /fail",
      ping(ev.pings, "poller")?.kind === "fail",
    );
    assert("failed cycle → only the poller ping", ev.pings.length === 1);
  }
  {
    const ev = evaluate(
      base({ outcome: "failed", passes: [], api: { ok: true, detail: "200" } }),
    );
    assert(
      "failed cycle still reports the API probe",
      ping(ev.pings, "api")?.kind === "success",
    );
  }
  {
    const ev = evaluate(base({ outcome: "skipped", passes: [] }));
    assert(
      "skipped cycle → poller success (scheduler alive)",
      ping(ev.pings, "poller")?.kind === "success",
    );
    assert("skipped cycle → no other checks", ev.pings.length === 1);
  }
  {
    const ev = evaluate(
      base({
        outcome: "pass_failed",
        passes: [
          bad("fr"),
          ok("chain", { llmCalls: 1, llmErrors: 0 }),
          ok("verify"),
        ],
        recentPassFailures: [{ name: "fr", failures: 2, lastError: "x" }],
      }),
    );
    assert(
      "pass_failed cycle → poller still success",
      ping(ev.pings, "poller")?.kind === "success",
    );
    assert(
      "poller body names the failed pass",
      /fr/.test(ping(ev.pings, "poller")!.body),
    );
    assert(
      "2 failures in an hour → passes success",
      ping(ev.pings, "passes")?.kind === "success",
    );
  }
  {
    const ev = evaluate(
      base({
        outcome: "pass_failed",
        recentPassFailures: [
          {
            name: "regs",
            failures: RULES.passFailuresPerHour,
            lastError: "429",
          },
        ],
      }),
    );
    const p = ping(ev.pings, "passes");
    assert(
      "3 failures of one pass in an hour → passes /fail",
      p?.kind === "fail",
    );
    assert(
      "passes body names pass + error",
      /regs/.test(p!.body) && /429/.test(p!.body),
    );
  }
  {
    const ev = evaluate(base({ recentPassFailures: null }));
    assert("look-back unavailable → no passes ping", !ping(ev.pings, "passes"));
  }
  {
    const at = evaluate(
      base({ passes: [ok("chain", { llmCalls: 9, llmErrors: 3 })] }),
    );
    const over = evaluate(
      base({ passes: [ok("chain", { llmCalls: 9, llmErrors: 4 })] }),
    );
    assert(
      "3 LLM errors → llm success (rule is > 3)",
      ping(at.pings, "llm")?.kind === "success",
    );
    assert(
      "4 LLM errors → llm /fail",
      ping(over.pings, "llm")?.kind === "fail",
    );
    const failed = evaluate(base({ passes: [bad("chain"), ok("verify")] }));
    assert("chain pass failed → no llm ping", !ping(failed.pings, "llm"));
  }
  {
    const low = evaluate(base({ accuracy: { ratio: 0.9, sample: 40 } }));
    assert(
      "HIGH accuracy 90% on n=40 → accuracy /fail",
      ping(low.pings, "accuracy")?.kind === "fail",
    );
    const small = evaluate(base({ accuracy: { ratio: 0.5, sample: 5 } }));
    assert(
      "small sample → accuracy success (not judged)",
      ping(small.pings, "accuracy")?.kind === "success",
    );
    const none = evaluate(base({ accuracy: { ratio: null, sample: 0 } }));
    assert(
      "no sample → accuracy success",
      ping(none.pings, "accuracy")?.kind === "success",
    );
    const noVerify = evaluate(
      base({
        passes: [ok("chain", { llmCalls: 0, llmErrors: 0 }), bad("verify")],
      }),
    );
    assert(
      "verify failed → no accuracy ping",
      !ping(noVerify.pings, "accuracy"),
    );
  }
  {
    const down = evaluate(base({ api: { ok: false, detail: "503" } }));
    assert(
      "API probe not ok → api /fail",
      ping(down.pings, "api")?.kind === "fail",
    );
  }
  {
    const esc = evaluate(
      base({ queue: { escalated: 2, oldestAgeSeconds: 60 } }),
    );
    const e = ping(esc.pings, "review");
    assert(
      "escalations → review /fail",
      e?.kind === "fail" && /2 escalated/.test(e.body),
    );
    const rot = evaluate(
      base({
        queue: { escalated: 0, oldestAgeSeconds: RULES.reviewRotSeconds + 1 },
      }),
    );
    const r = ping(rot.pings, "review");
    assert(
      "oldest conflict > 7d → review /fail",
      r?.kind === "fail" && /oldest/.test(r.body),
    );
    const noQueue = evaluate(
      base({
        passes: [
          ok("chain", { llmCalls: 0, llmErrors: 0 }),
          ok("verify"),
          bad("queue_stats"),
        ],
      }),
    );
    assert(
      "queue_stats failed → no review ping",
      !ping(noQueue.pings, "review"),
    );
  }

  // ── report: config + delivery ────────────────────────────────────────────────────────────────────
  {
    const cfg = alertConfig({
      HEALTHCHECKS_PING_KEY: " key123 ",
      DOCKETCLOCK_API_URL: "https://api.example/",
    });
    assert("config trims the ping key", cfg.pingKey === "key123");
    assert(
      "config drops the API URL's trailing slash",
      cfg.apiUrl === "https://api.example",
    );
    const off = alertConfig({});
    assert("unset config → all off", !off.pingKey && !off.apiUrl);
  }
  {
    const calls: { url: string; body: string; title?: string }[] = [];
    const fake = (async (url: string, init: RequestInit) => {
      calls.push({
        url,
        body: String(init.body),
        title: (init.headers as Record<string, string>).Title,
      });
      return new Response("OK", { status: 200 });
    }) as unknown as typeof fetch;
    await deliver(
      { pingKey: "K", apiUrl: "" },
      {
        pings: [
          { check: "poller", kind: "success", body: "a" },
          { check: "llm", kind: "fail", body: "b" },
          { check: "passes", kind: "log", body: "c" },
        ],
      },
      fake,
    );
    const urls = calls.map((c) => c.url).sort();
    assert(
      "deliver: ping URLs are hc-ping.com/<key>/<slug>[/fail|/log]",
      urls.includes(`https://hc-ping.com/K/${CHECKS.poller.slug}`) &&
        urls.includes(`https://hc-ping.com/K/${CHECKS.llm.slug}/fail`) &&
        urls.includes(`https://hc-ping.com/K/${CHECKS.passes.slug}/log`),
      urls.join(" "),
    );
  }
  {
    const boom = (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    let threw = false;
    try {
      await deliver(
        { pingKey: "K", apiUrl: "" },
        {
          pings: [{ check: "poller", kind: "success", body: "" }],
        },
        boom,
      );
    } catch {
      threw = true;
    }
    assert("deliver never throws on a network error", !threw);
    const fast = { budgetMs: 0, sleep: async () => {} };
    const probe = await probeApi("https://api.example", boom, fast);
    assert(
      "probeApi: network error → not ok",
      !probe.ok && /network down/.test(probe.detail),
    );
    const r503 = await probeApi(
      "https://api.example",
      (async () =>
        new Response('{"status":"unavailable"}', {
          status: 503,
        })) as unknown as typeof fetch,
      fast,
    );
    assert("probeApi: 503 → not ok", !r503.ok && /503/.test(r503.detail));
    const r200 = await probeApi(
      "https://api.example",
      (async () =>
        new Response('{"status":"ok"}', {
          status: 200,
        })) as unknown as typeof fetch,
    );
    assert("probeApi: 200 → ok", r200.ok);

    // Cold start: the first attempts time out, then the container is up. Must NOT page.
    let calls = 0;
    const coldStart = (async () => {
      calls++;
      if (calls < 4)
        throw new Error("The operation was aborted due to timeout");
      return new Response('{"status":"ok"}', { status: 200 });
    }) as unknown as typeof fetch;
    const cold = await probeApi("https://api.example", coldStart, {
      budgetMs: 60_000,
      retryDelayMs: 5_000,
      sleep: async () => {},
    });
    assert(
      "probeApi: cold start (3 timeouts, then 200) → ok",
      cold.ok && calls === 4 && /4 attempts/.test(cold.detail),
      cold.detail,
    );

    // Real outage: never answers within the budget → not ok, and says how many tries.
    let downCalls = 0;
    const down = await probeApi(
      "https://api.example",
      (async () => {
        downCalls++;
        return new Response("unavailable", { status: 503 });
      }) as unknown as typeof fetch,
      {
        budgetMs: 20,
        retryDelayMs: 5,
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      },
    );
    assert(
      "probeApi: down for the whole budget → not ok after retries",
      !down.ok && downCalls >= 2 && /attempts/.test(down.detail),
      down.detail,
    );
  }

  // ── recentPassFailures (DB) ──────────────────────────────────────────────────────────────────────
  const sql = createClient();
  try {
    await sql.unsafe(
      "drop schema if exists public cascade; create schema public;",
    );
    await runMigrations(sql);
    const now = Date.now();
    const cycle = (minsAgo: number, passes: PassRecord[]) =>
      recordPollCycle(sql, {
        startedAt: new Date(now - minsAgo * 60_000),
        finishedAt: new Date(now - minsAgo * 60_000 + 1000),
        outcome: passes.every((p) => p.ok) ? "ok" : "pass_failed",
        runOnce: true,
        traceId: null,
        passes,
      });
    await cycle(90, [bad("regs", "too old")]); // outside the hour
    await cycle(45, [bad("regs", "first"), ok("fr")]);
    await cycle(30, [bad("regs", "second"), bad("fr", "fr-err")]);
    await cycle(15, [ok("regs"), ok("fr")]);
    await cycle(1, [bad("regs", "latest")]);
    const got = await recentPassFailures(sql);
    const regs = got.find((g) => g.name === "regs");
    const fr = got.find((g) => g.name === "fr");
    assert(
      "look-back counts only the last hour",
      regs?.failures === 3,
      JSON.stringify(got),
    );
    assert("look-back carries the newest error", regs?.lastError === "latest");
    assert("look-back counts each pass separately", fr?.failures === 1);
  } finally {
    await sql.end({ timeout: 5 });
  }
} catch (err) {
  failures++;
  out.push(`  FAIL  unexpected error — ${String(err)}`);
}

console.log(`alerts.test.ts\n${out.join("\n")}`);
console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
