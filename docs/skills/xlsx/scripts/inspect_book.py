# inspect_book.py — local, read-only structural audit with openpyxl.
# Does not run macros, update links, evaluate formulas or emit cell values.
import json
import sys
from openpyxl import load_workbook


def inspect(path):
    book = load_workbook(path, read_only=True, keep_links=False, data_only=False)
    try:
        for sheet in book.worksheets:
            sheet.reset_dimensions()
            rows = width = formulas = errors = 0
            for row in sheet.iter_rows():
                rows += 1
                width = max(width, len(row))
                formulas += sum(c.data_type == "f" for c in row)
                errors += sum(c.data_type == "e" for c in row)
            yield dict(sheet=sheet.title, state=sheet.sheet_state, rows=rows,
                       width=width, formulas=formulas, literal_errors=errors)
    finally:
        book.close()


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("usage: inspect_book.py file.xlsx")
    for result in inspect(sys.argv[1]):
        print(json.dumps(result))
