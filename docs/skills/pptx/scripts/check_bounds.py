# check_bounds.py — flag top-level slide rectangles outside the canvas.
# Group internals, rotations, text overflow and deliberate bleed require visual review.
import json
import sys
from pptx import Presentation


def inspect(path):
    deck = Presentation(path)
    for number, slide in enumerate(deck.slides, 1):
        outside, unknown = [], []
        for shape in slide.shapes:
            x, y, w, h = shape.left, shape.top, shape.width, shape.height
            if None in (x, y, w, h):
                unknown.append(shape.shape_id)
            elif min(x, y) < 0 or x + w > deck.slide_width or y + h > deck.slide_height:
                outside.append(shape.shape_id)
        yield dict(slide=number, outside=outside, unknown=unknown)


if __name__ == "__main__":
    for result in inspect(sys.argv[1]):
        print(json.dumps(result))
