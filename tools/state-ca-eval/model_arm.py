#!/usr/bin/env python3
"""Arm 2 of ADR 0020: a model over the native text, one call per notice, via `claude -p`.

Usage: model_arm.py SEGMENTS.jsonl.gz OUT.jsonl --model MODEL [--limit N] [--jobs 4]

Each call runs in an empty temporary directory with no tools, no MCP servers and no settings or
CLAUDE.md, so the model sees only the prompt below and cannot reach the gold labels. Finished
notices are skipped on a re-run, so an interrupted run resumes. Failed calls are not written.
"""
import argparse, gzip, json, subprocess, sys, tempfile, threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

SYSTEM = "You extract public-comment facts from California regulatory notices. Use only the notice text given."
PROMPT = """Extract these facts from one notice in the California Regulatory Notice Register.

- close: the last day to submit written comments remotely (mail, email, fax or portal), as YYYY-MM-DD.
  Comments handed in at a hearing do not move this date. If the notice corrects or extends an earlier
  date, give the new date. Use null if the notice sets no written comment deadline.
  Printed dates can contain errors. If the printed date cannot be right and the notice makes the
  intended date clear, give the intended date. If you cannot tell, use "conflicting".
- close_time: the printed cut-off time on that day as HH:MM (24-hour), "end of day" if it says that, else null.
- hearing_status: "scheduled" if a hearing date is set, "on_request" if one is held only if requested, else null.
- hearing_dates: every scheduled hearing date as YYYY-MM-DD, in order, with printed errors handled the same way.
- date_problem: one short sentence on any printed date that looks wrong, else null.

Register issue {issue}, published {published}. Contents entry: {toc_text}

<notice>
{text}
</notice>"""
NULLABLE = {"type": ["string", "null"]}
SCHEMA = {"type": "object", "additionalProperties": False,
          "required": ["close", "close_time", "hearing_status", "hearing_dates", "date_problem"],
          "properties": {"close": NULLABLE, "close_time": NULLABLE, "hearing_status": NULLABLE,
                         "hearing_dates": {"type": "array", "items": {"type": "string"}}, "date_problem": NULLABLE}}


def call(seg, model, cwd):
    cmd = ["claude", "-p", "--model", model, "--tools", "", "--strict-mcp-config", "--setting-sources", "",
           "--no-session-persistence", "--system-prompt", SYSTEM, "--output-format", "json",
           "--json-schema", json.dumps(SCHEMA)]
    r = subprocess.run(cmd, input=PROMPT.format(**seg), capture_output=True, text=True, cwd=cwd, timeout=300)
    if r.returncode:
        raise RuntimeError((r.stderr or r.stdout)[:300])
    body = json.loads(r.stdout)
    if body.get("is_error") or not isinstance(body.get("structured_output"), dict):
        raise RuntimeError(str(body.get("result"))[:300])
    return body


def key(r):
    return (r["issue"], r["register_page"], r["toc_text"])


def main():
    a = argparse.ArgumentParser()
    a.add_argument("segments"); a.add_argument("out"); a.add_argument("--model", required=True)
    a.add_argument("--limit", type=int); a.add_argument("--jobs", type=int, default=4)
    a = a.parse_args()
    segs = [json.loads(l) for l in gzip.open(a.segments, "rt")][: a.limit]
    out = Path(a.out)
    done = {key(json.loads(l)) for l in out.open()} if out.exists() else set()
    todo = [s for s in segs if key(s) not in done]
    lock, failed = threading.Lock(), []
    with tempfile.TemporaryDirectory() as cwd, out.open("a") as fh, ThreadPoolExecutor(a.jobs) as ex:
        def work(s):
            try:
                b = call(s, a.model, cwd)
            except Exception as e:  # reported below; a re-run retries it
                failed.append((s["issue"], s["register_page"], str(e)))
                return
            rec = {k: s[k] for k in ("issue", "register_page", "notice_file", "toc_text")} | b["structured_output"]
            rec |= {"model": a.model, "cost_usd": b.get("total_cost_usd"), "duration_ms": b.get("duration_ms")}
            with lock:
                fh.write(json.dumps(rec) + "\n"); fh.flush()
        list(ex.map(work, todo))
    print(f"{len(todo) - len(failed)} new, {len(done)} already done, {len(failed)} failed")
    for f in failed:
        print("FAILED", *f)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
