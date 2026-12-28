# check_pages.py — smoke-test rendering and count extracted characters per page.
# A successful render does not guarantee correct layout or OCR accuracy.
import json
import sys
import pymupdf


def inspect(path):
    with pymupdf.open(path) as doc:
        if doc.needs_pass or not doc.is_pdf or not doc.page_count:
            raise ValueError("expected a readable nonempty PDF")
        for page in doc:
            scale = 768 / max(page.rect.width, page.rect.height)
            image = page.get_pixmap(matrix=pymupdf.Matrix(scale, scale), alpha=False)
            yield dict(page=page.number + 1, chars=len(page.get_text().strip()),
                       rotation=page.rotation, preview=[image.width, image.height])


if __name__ == "__main__":
    for result in inspect(sys.argv[1]):
        print(json.dumps(result))
