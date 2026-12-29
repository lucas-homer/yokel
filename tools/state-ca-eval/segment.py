#!/usr/bin/env python3
"""Shared segmentation for every California arm (ADR 0020).

Splits one OAL Notice Register issue into notices, so arms are compared on extraction alone.
The table of contents gives each notice's agency heading and first register page; the notice's
text runs from that heading in the body (searched from its first page) to the next notice's
heading. Several notices from one agency on one page are told apart by order.

Usage as a check: segment.py REGISTER_DIR GOLD.jsonl  (reports how many gold wordings fall
inside the segment matched to them). Standard library plus `pdftotext`.
"""
import json, re, subprocess, sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

SECTIONS = ("PROPOSED ACTION ON REGULATIONS", "GENERAL PUBLIC INTEREST", "GENERAL PUBLIC NOTICE")
STOP = ("DECISION NOT TO PROCEED", "PROPOSITION 65", "SUMMARY OF REGULATORY ACTIONS",
        "RULEMAKING PETITION DECISIONS", "PETITION DECISIONS", "PETITION DECISION",
        "CCR CHANGES FILED WITH THE SECRETARY OF STATE", "AVAILABILITY OF INDEX OF PRECEDENTIAL DECISIONS")


def norm(s):
    return (s.replace("\u2013", "-").replace("\u2014", "-").replace("\u2019", "'")
             .replace("\u201c", '"').replace("\u201d", '"'))


def _pdftotext(pdf, *args):
    out = subprocess.run(["pdftotext", *args, str(pdf), "-"], capture_output=True, text=True, check=True).stdout
    return [norm(p) for p in out.split("\f")]


GUTTERS = (294, 318)  # the text block shifts between even and odd pages


def raw_pages(pdf):
    """Page texts in reading order. The body is two columns and pdftotext's default order
    sometimes puts a notice's text ahead of its own heading, so each column is read separately,
    cut at whichever gutter splits fewer words. Pages where both cuts would split many words
    (contents pages, full-width tables) stay whole."""
    crops = [()]
    for g in GUTTERS:
        crops += [("-x", "0", "-y", "0", "-W", str(g), "-H", "792"),
                  ("-x", str(g), "-y", "0", "-W", str(612 - g), "-H", "792")]
    with ThreadPoolExecutor(len(crops)) as ex:
        whole, *halves = ex.map(lambda a: _pdftotext(pdf, *a), crops)
    out = []
    for i, w in enumerate(whole):
        words = set(w.split())
        options = []
        for left, right in zip(halves[::2], halves[1::2]):
            if i < len(left) and i < len(right):
                cut = sum(1 for t in (left[i] + " " + right[i]).split() if t not in words)
                options.append((cut, left[i] + "\n" + right[i]))
        cut, text = min(options, default=(99, w))
        out.append(w if i < 2 or cut > 12 else text)
    return out


def pages(pdf):
    return [re.sub(r"\s+", " ", p) for p in raw_pages(pdf)]


def page_offset(pgs):
    for i, p in enumerate(pgs[1:8], start=1):
        m = re.search(r"(?:^| )(1\d{3})(?: |$)", p[-12:]) or re.search(r"^ ?(1\d{3}) ", p[:8])
        if m:
            return int(m.group(1)) - i
    raise ValueError("no page number found")


def toc_entries(raw):
    """Parse the TOC from line-broken text: an all-caps line is an agency heading, and the
    mixed-case lines after it up to a dot leader and page number are one entry's title."""
    toc = "\n".join(raw[:3]).split("The California Regulatory Notice Register is an official")[0]
    entries, section, agency, buf = [], None, None, []
    for line in toc.splitlines():
        t = line.strip()
        if not t:
            continue
        if t in SECTIONS or t in STOP:
            section, agency, buf = t, None, []
            continue
        if section not in SECTIONS:
            continue
        if re.match(r"\(Continued|Time-? ?Dated|Material$", t):
            continue
        leader = re.search(r"(?:\s?\.){3,}\s*(\d{4})\s*$", t)
        if t.startswith("TITLE "):
            agency, buf = t, []
            continue
        if not leader and t.upper() == t and re.search(r"[A-Z]", t) and not buf:
            # Another all-caps line: sub-labels of conflict codes, the rest of a wrapped TITLE
            # heading, or a new agency in the non-TITLE sections.
            if re.match(r"(AMENDMENT|ADOPTION|REPEAL|MULTI-COUNTY|STATE AGENCY)", t):
                continue
            wrapped = agency and agency.startswith("TITLE ") and (not entries or entries[-1]["agency_heading"] != agency)
            agency = f"{agency} {t}" if wrapped else t
            continue
        buf.append(re.sub(r"(?:\s?\.){3,}\s*\d{4}\s*$", "", t))
        if leader:
            text = " ".join(buf).strip()
            nf = re.search(r"Notice File\s+Number\s+(Z?\d{4}-[\d-]+)", text)
            entries.append({"toc_text": f"{agency} {text}", "agency_heading": agency,
                            "register_page": int(leader.group(1)),
                            "notice_file": nf.group(1).rstrip("-") if nf else None})
            buf = []
    return entries


def segments(pdf):
    """Yield (entry, text) for each TOC entry of one issue."""
    raw = raw_pages(pdf)
    pgs = [re.sub(r"\s+", " ", p) for p in raw]
    off = page_offset(pgs)
    starts, pos = [], 0
    for p in pgs:
        starts.append(pos)
        pos += len(p) + 1
    full = " ".join(pgs)
    ents = sorted(toc_entries(raw), key=lambda e: e["register_page"])
    seen = {}
    offs = []
    for e in ents:
        pi = e["register_page"] - off
        base = starts[pi] if 0 <= pi < len(starts) else 0
        k = seen.get((e["agency_heading"], pi), 0)
        seen[(e["agency_heading"], pi)] = k + 1
        at = None
        if e["agency_heading"]:
            pat = re.compile(r"\s*".join(re.escape(w) for w in e["agency_heading"].split()))
            hits = [m.start() for m in pat.finditer(full, base)]
            # The heading must start on the notice's first page (or just after a page break).
            hits = [h for h in hits if h < (starts[pi + 1] if pi + 1 < len(starts) else len(full)) + 50]
            if len(hits) > k:
                at = hits[k]
        offs.append(at if at is not None else base)
    for i, e in enumerate(ents):
        end = len(full)
        for j in range(i + 1, len(ents)):
            if offs[j] > offs[i]:
                end = offs[j]
                break
        text = full[offs[i]:end]
        # Drop running headers and page numbers so sentences read across page breaks.
        yield e, re.sub(r"(?:\b1\d{3} )?\s*CALIFORNIA REGULATORY NOTICE REGISTER \d{4}, VOLUME NUMBER \d+-Z(?: 1\d{3}\b)?", " ", text)


def issue_of(pdf):
    return re.search(r"No\.-(\d+)-Z", Path(pdf).name).group(1) + "-Z"


def register_pdfs(d):
    return sorted(Path(d).glob("*Notice-Register-No.-*-Z-*.pdf"))


if __name__ == "__main__":
    reg, gold_p = sys.argv[1], sys.argv[2]
    gold = [json.loads(l) for l in open(gold_p)]
    segs = {}
    for pdf in register_pdfs(reg):
        for e, t in segments(pdf):
            t = re.sub(r"\s+", " ", t)
            segs[(issue_of(pdf), e["notice_file"])] = (e, t)
            segs.setdefault((issue_of(pdf), e["register_page"]), (e, t))
    ok = miss = 0
    for g in gold:
        w = (g.get("comment") or {}).get("wording")
        if not (g.get("in_scope") and w):
            continue
        probe = re.sub(r"\s+", " ", norm(w.split("...")[0]))[:45]
        s = segs.get((g["issue"], g.get("notice_file") or 0)) or segs.get((g["issue"], g["register_page"]))
        if s and probe in s[1]:
            ok += 1
        else:
            miss += 1
            print("MISS", g["issue"], g["register_page"], g.get("notice_file"), "| seg:" , (s[0]["agency_heading"] if s else None), "|", probe)
    print(f"wording inside matched segment: {ok}/{ok + miss}")
