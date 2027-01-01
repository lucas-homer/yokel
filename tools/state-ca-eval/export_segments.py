#!/usr/bin/env python3
"""Write every segment of the register issues as JSONL, the fixed input for the model arms.

Usage: export_segments.py REGISTER_DIR | gzip -n > segments.jsonl.gz
Carries only what is printed in the register. It must never include gold labels.
"""
import json, sys
from datetime import datetime
from pathlib import Path
import re

sys.path.insert(0, str(Path(__file__).resolve().parent))
import segment  # noqa: E402

for pdf in segment.register_pdfs(sys.argv[1]):
    m = re.search(r"-Z-([A-Z][a-z]+)-(\d+)-(\d{4})", pdf.name)
    published = datetime.strptime(" ".join(m.groups()), "%B %d %Y").date().isoformat()
    for e, text in segment.segments(pdf):
        print(json.dumps({"issue": segment.issue_of(pdf), "published": published, "register_page": e["register_page"],
                          "notice_file": e["notice_file"], "toc_text": e["toc_text"], "text": text}))
