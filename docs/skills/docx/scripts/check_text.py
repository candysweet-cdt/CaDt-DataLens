# check_text.py — compare body paragraphs and table text in document order.
# No output of the underlying text. Headers, footnotes and layout need separate review.
import json
import sys
from docx import Document
from docx.oxml.ns import qn


def paragraphs(path):
    body = Document(path).element.body
    tags = {qn("w:t"), qn("w:tab"), qn("w:br"), qn("w:cr")}
    for paragraph in body.iter(qn("w:p")):
        markers = {qn("w:tab"): "\t", qn("w:br"): "\n", qn("w:cr"): "\n"}
        yield "".join(markers.get(tag.tag, tag.text or "") for tag in paragraph.iter() if tag.tag in tags)


if __name__ == "__main__":
    before, after = [list(paragraphs(path)) for path in sys.argv[1:]]
    different = next((i for i, pair in enumerate(zip(before, after), 1) if pair[0] != pair[1]), None)
    if different is None and len(before) != len(after):
        different = min(len(before), len(after)) + 1
    print(json.dumps(dict(before=len(before), after=len(after), first_difference=different)))
    sys.exit(int(different is not None))
