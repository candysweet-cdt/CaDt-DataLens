# Regression checks for the read-only helpers shipped in docs/skills.
# Run with Python 3; optional Office/PDF cases follow locally installed libraries.
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1] / "docs" / "skills"


class SkillScripts(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)

    def check(self, script, *args, success=True):
        result = subprocess.run([sys.executable, "-B", ROOT / script, *args],
                                cwd=self.root, text=True, capture_output=True, timeout=30)
        self.assertEqual(result.returncode == 0, success, result.stderr)
        return [json.loads(line) for line in result.stdout.splitlines()]

    def test_compare(self):
        script = "data-compare/scripts/compare_csv.py"
        old, new = self.root / "a.csv", self.root / "b.csv"
        old.write_text('id,v\n001,5\n002,"a,b"\n003,42\n', encoding="utf-8-sig")
        new.write_text('v,id\n"a,b",002\n9,001\n42,004\n', encoding="utf-8")
        output = self.check(script, old, new, "id")
        self.assertEqual(output[0]["key"], "001")
        self.assertEqual(output[-1]["summary"], dict(changed=1, unchanged=1, removed=1, added=1))
        for text in ["id,v\n1,a\n1,b", "id,v\n,a", "id,v\n1", "id,id\na,b", "id,u\n1,a"]:
            new.write_text(text, encoding="utf-8")
            self.assertEqual(self.check(script, old, new, "id", success=False), [])

    def test_profile_and_logs(self):
        path = self.root / "data.csv"
        path.write_text('id,v\n001,\n002,  \n003,"a,b"\n', encoding="utf-8")
        result = self.check("data-analysis/scripts/profile_csv.py", path)[0]
        self.assertEqual(result["columns"]["v"], dict(empty=1, whitespace_only=1))
        path.write_text("INFO ok\nerror failed\n    details\nERROR failed", encoding="utf-8")
        result = self.check("log-analysis/scripts/log_levels.py", path)[0]
        self.assertEqual(result["markers"]["ERROR"], dict(first=2, last=4, hits=2))

    @unittest.skipUnless(importlib.util.find_spec("openpyxl"), "openpyxl")
    def test_book(self):
        from openpyxl import Workbook
        book = Workbook()
        book.active.append(["001", "=1+1"])
        book.create_sheet("hidden").sheet_state = "hidden"
        book.save(self.root / "data.xlsx")
        rows = self.check("xlsx/scripts/inspect_book.py", "data.xlsx")
        self.assertEqual(rows[0]["formulas"], 1)
        self.assertEqual(rows[1]["state"], "hidden")

    @unittest.skipUnless(importlib.util.find_spec("docx"), "python-docx")
    def test_text(self):
        from docx import Document
        doc = Document()
        doc.add_paragraph("测试")
        doc.add_table(rows=1, cols=1).cell(0, 0).text = "001"
        doc.save(self.root / "a.docx")
        doc.paragraphs[0].clear()
        for char in "测试":
            doc.paragraphs[0].add_run(char)
        doc.save(self.root / "b.docx")
        args = ("docx/scripts/check_text.py", "a.docx", "b.docx")
        self.assertIsNone(self.check(*args)[0]["first_difference"])
        doc.tables[0].cell(0, 0).text = "002"
        doc.save(self.root / "b.docx")
        self.assertEqual(self.check(*args, success=False)[0]["first_difference"], 2)

    @unittest.skipUnless(importlib.util.find_spec("pptx"), "python-pptx")
    def test_slide(self):
        from pptx import Presentation
        deck = Presentation()
        slide = deck.slides.add_slide(deck.slide_layouts[6])
        slide.shapes.add_textbox(-1000, 0, 4000, 4000)
        deck.save(self.root / "deck.pptx")
        self.assertTrue(self.check("pptx/scripts/check_bounds.py", "deck.pptx")[0]["outside"])

    @unittest.skipUnless(importlib.util.find_spec("pymupdf"), "PyMuPDF")
    def test_page(self):
        import pymupdf
        with pymupdf.open() as doc:
            doc.new_page().insert_text((50, 50), "Test")
            doc.save(self.root / "page.pdf")
        self.assertEqual(self.check("pdf/scripts/check_pages.py", "page.pdf")[0]["chars"], 4)


if __name__ == "__main__":
    unittest.main()
