# log_levels.py — stream a UTF-8 text log and group explicit severity markers.
# Report line numbers only. Continuations without a severity are not new events.
import json
import re
import sys


def levels(path):
    pattern = re.compile(r"\b(TRACE|DEBUG|INFO|WARN(?:ING)?|ERROR|FATAL|CRITICAL)\b", re.I)
    groups = {}
    total = 0
    with open(path, encoding="utf-8-sig") as stream:
        for total, line in enumerate(stream, 1):
            match = pattern.search(line)
            if not match:
                continue
            level = match[1].upper()
            group = groups.setdefault(level, {"first": total, "hits": 0})
            group["hits"] += 1
            group["last"] = total
    return {"physical_lines": total, "markers": groups}


if __name__ == "__main__":
    print(json.dumps(levels(sys.argv[1])))
