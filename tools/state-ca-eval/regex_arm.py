#!/usr/bin/env python3
"""Arm 1 of ADR 0020: a non-model baseline over the register's native text layer.

Reads OAL Notice Register PDFs, finds notices from the table of contents, and pulls the
headline comment close (date and time) and the hearing status with plain regular expressions.
It copies printed values as they are: it does not repair typos. That is deliberate; the
baseline measures what plain text matching gets right before any model is involved.

Usage: regex_arm.py REGISTER_DIR > predictions.jsonl
Needs `pdftotext` (poppler) on PATH. Standard library only.
"""
import json, re, subprocess, sys
from pathlib import Path

MONTHS = "January|February|March|April|May|June|July|August|September|October|November|December"
DATE = rf"(?:(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),?\s+)?({MONTHS})\s+(\d{{1,2}}),?\s+(\d{{4}})"
MNUM = {m: i + 1 for i, m in enumerate(MONTHS.split("|"))}
TIME = r"(\d{1,2})(?::(\d{2}))?\s*([ap])\.?\s*m\.?|(noon|midnight)"
# Sections of the TOC whose entries can carry comment periods.
SECTIONS = ("PROPOSED ACTION ON REGULATIONS", "GENERAL PUBLIC INTEREST")
STOP = ("DECISION NOT TO PROCEED", "PROPOSITION 65", "SUMMARY OF REGULATORY ACTIONS",
        "RULEMAKING PETITION DECISIONS", "PETITION DECISION", "CCR CHANGES FILED")


def norm(s):
    return (s.replace("\u2013", "-").replace("\u2014", "-").replace("\u2019", "'")
             .replace("\u201c", '"').replace("\u201d", '"'))


def pages(pdf):
    out = subprocess.run(["pdftotext", str(pdf), "-"], capture_output=True, text=True, check=True).stdout
    return [norm(p) for p in out.split("\f")]


def page_offset(pgs):
    """Register page number = pdf index + offset, read from a bare page-number line."""
    for i, p in enumerate(pgs[1:8], start=1):
        m = re.search(r"^\s*(1\d{3})\s*$", p, re.M)
        if m:
            return int(m.group(1)) - i
    raise ValueError("no page number found")


def toc_entries(pgs):
    toc = " ".join(pgs[:3]).split("The California Regulatory Notice Register is an official")[0]
    toc = re.sub(r"\s+", " ", toc)
    # Cut into sections, keep the ones that can hold comment periods.
    heads = list(re.finditer("|".join(re.escape(s) for s in SECTIONS + STOP), toc))
    entries = []
    for i, h in enumerate(heads):
        if h.group(0) not in SECTIONS:
            continue
        body = toc[h.end(): heads[i + 1].start() if i + 1 < len(heads) else len(toc)]
        for m in re.finditer(r"(.+?)(?:\s?\.){3,}\s*(\d{4})", body):
            text = m.group(1).strip()
            nf = re.search(r"Notice File\s+Number\s+(Z?\d{4}-[\d-]+)", text)
            entries.append({"toc_text": text, "register_page": int(m.group(2)),
                            "notice_file": nf.group(1).rstrip("-") if nf else None})
    return entries


def to_date(m):
    return f"{int(m.group(3)):04d}-{MNUM[m.group(1)]:02d}-{int(m.group(2)):02d}"


def to_time(m):
    if m.group(4):
        return "12:00" if m.group(4) == "noon" else "24:00"
    h = int(m.group(1)) % 12 + (12 if m.group(3) == "p" else 0)
    return f"{h:02d}:{m.group(2) or '00'}"


CLOSE_CUES = re.compile(
    r"(comment period (?:closes|ends|will close)|comments? (?:must|should) be received|"
    r"received (?:no later than|by)|no later than|closes on|close of (?:the )?(?:written )?comment|"
    r"through|until|deadline)", re.I)


def extract(text):
    text = re.sub(r"\s+", " ", text)
    pred = {"close": None, "close_time": None, "hearing_status": None, "hearing_dates": []}
    # Headline close: first sentence that talks about written comments and a deadline cue.
    # Split sentences, but not after "a.m."/"p.m." ("through 5:00 p.m. on January 20").
    for sent in re.split(r"(?<![ap]\.m\.)(?<=[.;])\s+", text):
        if not re.search(r"comment", sent, re.I) or not CLOSE_CUES.search(sent):
            continue
        if re.search(r"hearing", sent, re.I) and not re.search(r"written|comment period", sent, re.I):
            continue
        ds = list(re.finditer(DATE, sent))
        # A sentence like "from October 30 through December 14" names the start first: take
        # the latest date in the sentence as the close.
        d = max(ds, key=to_date) if ds else None
        if d:
            pred["close"] = to_date(d)
            after = sent[max(0, d.start() - 40): d.end() + 40]
            t = re.search(TIME, after, re.I)
            if t:
                pred["close_time"] = to_time(t)
            elif re.search(r"end of (?:the )?day|close of business", after, re.I):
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
    for pdf in sorted(Path(register_dir).glob("*Notice-Register-No.-*-Z-*.pdf")):
        issue = re.search(r"No\.-(\d+)-Z", pdf.name).group(1) + "-Z"
        pgs = pages(pdf)
        off = page_offset(pgs)
        ents = sorted(toc_entries(pgs), key=lambda e: e["register_page"])
        for i, e in enumerate(ents):
            start = e["register_page"]
            end = ents[i + 1]["register_page"] if i + 1 < len(ents) else start + 6
            lo, hi = start - off, max(start, end) - off
            text = " ".join(pgs[lo: hi + 1])
            # Start reading at the notice's own heading, if it can be found on its first page.
            key = re.escape(e["toc_text"].split(" - Notice File")[0][:30].strip())
            m = re.search(key, text, re.I)
            if m and m.start() < len(pgs[lo]) + 200:
                text = text[m.start():]
            nxt = ents[i + 1]["toc_text"].split(" - Notice File")[0][:30].strip() if i + 1 < len(ents) else None
            if nxt:
                k = re.search(re.escape(nxt), text[50:], re.I)
                if k:
                    text = text[: 50 + k.start()]
            yield {"issue": issue, "register_page": start, "notice_file": e["notice_file"],
                   "toc_text": e["toc_text"][:160], **extract(text)}


if __name__ == "__main__":
    for rec in run(sys.argv[1]):
        print(json.dumps(rec, ensure_ascii=False))
