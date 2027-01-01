#!/usr/bin/env python3
"""Score an extraction arm's predictions against the California gold labels (ADR 0020).

Usage: score.py GOLD.jsonl PREDICTIONS.jsonl [--detail]

Unit: one in-scope gold record with a headline comment close. Predictions are matched by
(issue, Notice File Number), falling back to the notice's first register page.

Headline close outcomes:
  correct   predicted date equals gold close
  abstain   no prediction, or the arm returned "conflicting"/"unknown"
  wrong     any other date
Cost: wrong = 5, abstain = 1, correct = 0 (ADR 0020: a wrong end date is the costliest error).
Where gold carries a printed-date conflict flag, "conflicting" counts as correct, not abstain.
"""
import collections, json, re, sys

WRONG_COST, ABSTAIN_COST = 5, 1
CONFLICT_FLAGS = {"year_typo_in_close", "register_text_conflicts_agency_notice", "weekday_date_mismatch"}


def norm_time(t):
    """Same cut-off, different spelling: "before 12:00" is 12:00, and midnight is end of day."""
    t = re.sub(r"^before ", "", t) if t else t
    return "end of day" if t == "24:00" else t


def load(p):
    return [json.loads(l) for l in open(p) if l.strip()]


def main(gold_p, pred_p, detail=False):
    gold = [g for g in load(gold_p) if g.get("in_scope") and (g.get("comment") or {}).get("close")]
    # Match by Notice File Number; fall back to the first page for notices printed without one
    # (or with a truncated one). Two notices can start on the same page.
    by_nf, by_page = {}, {}
    for p in load(pred_p):
        if p.get("notice_file"):
            by_nf.setdefault((p["issue"], p["notice_file"]), p)
        by_page.setdefault((p["issue"], p["register_page"]), []).append(p)

    def match(g):
        hit = by_nf.get((g["issue"], g.get("notice_file")))
        if hit:
            return hit
        words = set(re.findall(r"[a-z]{4,}", g["title"].lower()))
        cands = by_page.get((g["issue"], g["register_page"]), [])
        return max(cands, key=lambda p: len(words & set(re.findall(r"[a-z]{4,}", p["toc_text"].lower()))), default=None)

    out = collections.Counter()
    hear = collections.Counter()
    rows = []
    for g in gold:
        p = match(g)
        gc = g["comment"]
        pc = (p or {}).get("close")
        if pc in (None, "unknown"):
            res = "abstain"
        elif pc == "conflicting":
            res = "correct" if CONFLICT_FLAGS & set(g["flags"]) else "abstain"
        elif pc == gc["close"]:
            res = "correct"
        else:
            res = "wrong"
        out[res] += 1
        if res == "correct" and p:
            out["time_checked"] += 1
            out["time_ok"] += (norm_time(p.get("close_time")) == norm_time(gc.get("close_time")))
        gh = (g.get("hearing") or {}).get("status")
        ph = (p or {}).get("hearing_status")
        if gh:
            hear["n"] += 1
            hear["status_ok"] += (gh == ph)
            if gh == "scheduled":
                gd = sorted({s["date"] for s in g["hearing"]["sessions"] if isinstance(s, dict) and s.get("date")})
                hear["sched_n"] += 1
                hear["sched_dates_ok"] += (ph == "scheduled" and (p.get("hearing_dates") or []) == gd)
        rows.append((res, g["issue"], g["register_page"], g.get("notice_file"), gc["close"], pc, sorted(g["flags"])))
    n = len(gold)
    cost = out["wrong"] * WRONG_COST + out["abstain"] * ABSTAIN_COST
    print(f"records scored: {n}")
    for k in ("correct", "abstain", "wrong"):
        print(f"  {k:8s} {out[k]:3d}  ({out[k] / n:.0%})")
    print(f"  cost     {cost}  (wrong x{WRONG_COST}, abstain x{ABSTAIN_COST}; worst case {n * WRONG_COST})")
    if out["time_checked"]:
        print(f"close time right, of correct dates: {out['time_ok']}/{out['time_checked']}")
    print(f"hearing status right: {hear['status_ok']}/{hear['n']}")
    print(f"scheduled hearing dates exactly right: {hear['sched_dates_ok']}/{hear['sched_n']}")
    if detail:
        for r in sorted(rows):
            if r[0] != "correct":
                print("  ", *r)


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2], "--detail" in sys.argv)
