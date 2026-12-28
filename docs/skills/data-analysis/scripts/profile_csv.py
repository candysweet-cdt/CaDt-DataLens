# profile_csv.py — stream a UTF-8 CSV, counting literal empty and blank fields.
# Fail on ragged rows or ambiguous headers instead of silently shifting columns.
import csv
import json
import sys


def profile(path):
    with open(path, encoding="utf-8-sig", newline="") as stream:
        reader = csv.reader(stream, strict=True)
        header = next(reader, [])
        if not header or len(set(header)) != len(header) or "" in header:
            raise ValueError("missing or ambiguous header")
        counts = {key: {"empty": 0, "whitespace_only": 0} for key in header}
        rows = 0
        for row in reader:
            if len(row) != len(header):
                raise ValueError(f"invalid width at line {reader.line_num}")
            rows += 1
            for key, value in zip(header, row):
                counts[key]["empty"] += value == ""
                counts[key]["whitespace_only"] += value.isspace()
        return {"rows": rows, "columns": counts}


if __name__ == "__main__":
    print(json.dumps(profile(sys.argv[1])))
