# compare_csv.py — compare two UTF-8 CSV files by a unique text key.
# Validate both inputs before emitting JSON Lines, preserving spelling and order.
import csv
import json
import sys


def read_rows(path, key):
    with open(path, encoding="utf-8-sig", newline="") as stream:
        reader = csv.DictReader(stream, strict=True)
        fields = reader.fieldnames or []
        if key not in fields or len(set(fields)) != len(fields) or "" in fields:
            raise ValueError("missing key or ambiguous header")
        rows = {}
        for row in reader:
            if None in row or None in row.values():
                raise ValueError(f"invalid width at line {reader.line_num}")
            value = row[key]
            if not value.strip() or value in rows:
                raise ValueError(f"empty or duplicate key at line {reader.line_num}")
            rows[value] = row
        return fields, rows


def compare(old, new, key):
    fields, left = read_rows(old, key)
    other, right = read_rows(new, key)
    if set(fields) != set(other):
        raise ValueError("different columns; reconcile schemas first")
    counts = dict(added=0, removed=0, changed=0, unchanged=0)
    for value in dict.fromkeys([*left, *right]):
        before, after = left.get(value), right.get(value)
        if before == after:
            counts["unchanged"] += 1
            continue
        kind = "added" if before is None else "removed" if after is None else "changed"
        counts[kind] += 1
        changes = {f: [(before or {}).get(f), (after or {}).get(f)] for f in fields
                   if (before or {}).get(f) != (after or {}).get(f)}
        yield {"key": value, "kind": kind, "fields": changes}
    yield {"summary": counts}


if __name__ == "__main__":
    if len(sys.argv) != 4:
        sys.exit("usage: compare_csv.py old.csv new.csv key")
    for item in compare(*sys.argv[1:]):
        print(json.dumps(item))
