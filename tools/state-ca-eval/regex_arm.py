#!/usr/bin/env python3
"""Arm 1 of ADR 0020: a non-model baseline over the register's native text layer.

Reads OAL Notice Register PDFs, takes notices from the shared segmenter (segment.py), and pulls the
headline comment close (date and time) and the hearing status with plain regular expressions.
It copies printed values as they are: it does not repair typos. That is deliberate; the
baseline measures what plain text matching gets right before any model is involved.

Usage: regex_arm.py REGISTER_DIR > predictions.jsonl
Needs `pdftotext` (poppler) on PATH. Standard library only.
"""
import json, re, sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import segment  # noqa: E402

MONTHS = "January|February|March|April|May|June|July|August|September|October|November|December"
DATE = rf"(?:(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),?\s+)?({MONTHS})\s+(\d{{1,2}}),?\s+(\d{{4}})"
MNUM = {m: i + 1 for i, m in enumerate(MONTHS.split("|"))}
TIME = r"(\d{1,2})(?::(\d{2}))?\s*([ap])\.?\s*m\.?|(noon|midnight)"


def to_date(m):
    return f"{int(m.group(3)):04d}-{MNUM[m.group(1)]:02d}-{int(m.group(2)):02d}"


def to_time(m):
    if m.group(4):
        return "12:00" if m.group(4).lower() == "noon" else "24:00"
    h = int(m.group(1)) % 12 + (12 if m.group(3).lower() == "p" else 0)
    return f"{h:02d}:{m.group(2) or '00'}"


# A deadline cue followed closely by a date. "from X through Y" works because the cue sits
# before Y. The gap may hold a time ("no later than 5:00 p.m. on") but not another date or a
# sentence break.
CUE_DATE = re.compile(
    r"(comment period (?:closes|ends|will close|will end)|clos(?:es|ing) (?:on|at)|ends on|due by|"
    r"received (?:by|before|no later than)|no later than|postmarked|through|until)"
    rf"((?:(?!{MONTHS}|(?-i:\. [A-Z])).){{0,90}}?){DATE}", re.I | re.S)


def extract(text):
    text = re.sub(r"\s+", " ", text)
    pred = {"close": None, "close_time": None, "hearing_status": None, "hearing_dates": []}
    for m in CUE_DATE.finditer(text):
        before = text[max(0, m.start() - 250): m.start()]
        if not re.search(r"comment", before + m.group(1), re.I):
            continue
        # "A person may request a hearing no later than ..." is not the comment close.
        if re.search(r"request[^.]*hearing[^.]*$", before[-120:], re.I):
            continue
        month = next(k for k in MNUM if k.lower() == m.group(3).lower())
        pred["close"] = f"{int(m.group(5)):04d}-{MNUM[month]:02d}-{int(m.group(4)):02d}"
        near = m.group(2) + " | " + text[m.end(): m.end() + 40]
        t = re.search(TIME, near, re.I)
        if t:
            pred["close_time"] = to_time(t)
        elif re.search(r"end of (?:the )?day|close of business", near, re.I):
            pred["close_time"] = "end of day"
        break
    # Hearing: on request if the notice says none is scheduled, else dates near "hearing".
    if re.search(r"(?:not|no public hearing (?:is|has been)) (?:currently )?scheduled|has not scheduled|"
                 r"no (?:public )?hearing (?:is|has been) scheduled|hearing is not scheduled", text, re.I):
        pred["hearing_status"] = "on_request"
    else:
        for m in re.finditer(r"(?:public )?hearing", text, re.I):
            win = text[m.start(): m.start() + 400]
            for d in re.finditer(DATE, win):
                pred["hearing_dates"].append(to_date(d))
            if pred["hearing_dates"]:
                pred["hearing_status"] = "scheduled"
                break
        pred["hearing_dates"] = sorted(set(pred["hearing_dates"]))
    return pred


def run(register_dir):
    for pdf in segment.register_pdfs(register_dir):
        for e, text in segment.segments(pdf):
            yield {"issue": segment.issue_of(pdf), "register_page": e["register_page"],
                   "notice_file": e["notice_file"], "toc_text": e["toc_text"][:160], **extract(text)}


if __name__ == "__main__":
    for rec in run(sys.argv[1]):
        print(json.dumps(rec, ensure_ascii=False))
