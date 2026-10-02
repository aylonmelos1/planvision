#!/usr/bin/env python3
"""Small, deterministic PDF inspection and visual-candidate worker.

The worker intentionally returns occurrences instead of totals. Node owns the
business rules, review state and report generation. Optional computer-vision
dependencies improve the baseline but are not required to inspect a PDF.
"""

from __future__ import annotations

import argparse
import csv
import gc
import json
import math
import os
import re
import shutil
import struct
import subprocess
import tempfile
import unicodedata
import xml.etree.ElementTree as ET
import warnings
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable

try:
    import cv2  # type: ignore
    import numpy as np  # type: ignore
except Exception:  # pragma: no cover - optional runtime dependency
    cv2 = None
    np = None

try:
    from PIL import Image  # type: ignore
except Exception:  # pragma: no cover - optional runtime dependency
    Image = None

try:
    from rapidocr_onnxruntime import RapidOCR  # type: ignore
except Exception:  # pragma: no cover - optional runtime dependency
    RapidOCR = None

try:
    import pymupdf as pdf_vector  # type: ignore
except Exception:  # pragma: no cover - PyMuPDF used to expose this as `fitz`
    try:
        with warnings.catch_warnings():
            warnings.filterwarnings("ignore", message=r"The `fitz` API is deprecated.*")
            import fitz as pdf_vector  # type: ignore
    except Exception:  # pragma: no cover - optional runtime dependency
        pdf_vector = None

try:
    from symbol_embeddings import attach_visual_matches  # type: ignore
except Exception:  # pragma: no cover - optional runtime dependency
    attach_visual_matches = None

_RAPIDOCR_ENGINE: Any | None = None


def normalize(value: str) -> str:
    value = unicodedata.normalize("NFD", value)
    value = "".join(char for char in value if unicodedata.category(char) != "Mn")
    value = re.sub(r"[^A-Za-z0-9]+", " ", value.upper())
    return re.sub(r"\s+", " ", value).strip()


def run(command: list[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(command, check=True, text=True, capture_output=True)


def parse_pdfinfo(filename: str) -> dict[str, Any]:
    completed = run(["pdfinfo", filename])
    values: dict[str, Any] = {}
    for line in completed.stdout.splitlines():
        if ":" not in line:
            continue
        key, value = line.split(":", 1)
        values[key.strip()] = value.strip()
    pages = int(values.get("Pages", "0"))
    if pages < 1:
        raise ValueError("PDF sem páginas")
    return {
        "pages": pages,
        "pageSize": values.get("Page size", ""),
        "rotation": int(values.get("Page rot", "0") or 0),
        "creator": values.get("Creator", ""),
        "producer": values.get("Producer", ""),
        "encrypted": values.get("Encrypted", "no").lower() == "yes",
    }


@dataclass
class TextSpan:
    text: str
    left: float
    top: float
    width: float
    height: float
    color: str = ""

    @property
    def right(self) -> float:
        return self.left + self.width

    @property
    def bottom(self) -> float:
        return self.top + self.height


def parse_xml(xml_filename: Path) -> list[dict[str, Any]]:
    tree = ET.parse(xml_filename)
    root = tree.getroot()
    fonts: dict[str, str] = {}
    # Poppler writes fontspec declarations inside each page.  Looking only at
    # the root silently drops the colour signal that is useful in CAD plans.
    for font in root.iter("fontspec"):
        fonts[font.attrib.get("id", "")] = font.attrib.get("color", "")

    pages: list[dict[str, Any]] = []
    for page_number, page in enumerate(root.findall("page"), start=1):
        width = float(page.attrib.get("width", "1"))
        height = float(page.attrib.get("height", "1"))
        spans: list[TextSpan] = []
        for node in page.findall("text"):
            text = "".join(node.itertext()).strip()
            if not text:
                continue
            spans.append(
                TextSpan(
                    text=text,
                    left=float(node.attrib.get("left", "0")),
                    top=float(node.attrib.get("top", "0")),
                    width=float(node.attrib.get("width", "0")),
                    height=float(node.attrib.get("height", "0")),
                    color=fonts.get(node.attrib.get("font", ""), ""),
                )
            )
        pages.append({
            "pageNumber": page_number,
            "width": width,
            "height": height,
            "spans": spans,
        })
    return pages


def bbox(x: float, y: float, width: float, height: float) -> dict[str, Any]:
    return {
        "x": max(0.0, min(1.0, x)),
        "y": max(0.0, min(1.0, y)),
        "width": max(0.0, min(1.0, width)),
        "height": max(0.0, min(1.0, height)),
        "coordinateSpace": "normalized",
    }


def region_from_pixels(left: float, top: float, right: float, bottom: float, width: float, height: float) -> dict[str, Any]:
    return bbox(left / width, top / height, (right - left) / width, (bottom - top) / height)


def text_for(spans: Iterable[TextSpan]) -> str:
    return " ".join(span.text for span in spans)


def classify_sheet(spans: list[TextSpan]) -> str:
    combined = normalize(text_for(spans))
    has_plan = any(token in combined for token in ["QUARTO", "SALA", "HALL", "COZINHA", "KITCHEN", "PAV BLOCO"])
    if "DETALHES E LEGENDAS" in combined or ("DETALHE" in combined and not has_plan):
        return "detail"
    if "TABELA" in combined and not has_plan:
        return "schedule"
    if "LEGENDA" in combined and not has_plan:
        return "legend"
    return "plan" if has_plan or len(spans) > 20 else "unknown"


def make_exclusions(spans: list[TextSpan], width: float, height: float) -> tuple[list[dict[str, Any]], list[TextSpan]]:
    # Area selection happens after this broad local pass, using Muse's
    # content-based page layout. Do not suppress geometry here based on common
    # title-block/legend positions: those locations differ between projects.
    # Keep the signature for the existing inspection pipeline; the full-page
    # image and extracted text are passed to the later layout-analysis stage.
    _ = spans, width, height
    return [], []


def point_in_exclusion(x: float, y: float, exclusions: list[dict[str, Any]]) -> bool:
    return any(
        region["x"] <= x <= region["x"] + region["width"]
        and region["y"] <= y <= region["y"] + region["height"]
        for region in exclusions
    )


def load_catalog(filename: str) -> list[dict[str, Any]]:
    with open(filename, "r", encoding="utf-8") as stream:
        payload = json.load(stream)
    return payload["items"]


def item_terms(item: dict[str, Any]) -> list[str]:
    return [normalize(item["name"]), *(normalize(alias) for alias in item.get("aliases", []))]


def match_item(text: str, items: list[dict[str, Any]]) -> dict[str, Any] | None:
    normalized = normalize(text)
    if not normalized:
        return None
    exact: list[tuple[int, dict[str, Any]]] = []
    for item in items:
        # A generic project-sign alias must not turn a section header such as
        # "SINALIZAÇÃO DE EMERGÊNCIA" into a countable item. Explicit codes
        # (E5, S1, P1, ...) remain valid anchors for that catalog row.
        if item.get("id") == "sinalizacao_outro" and not re.search(r"\b[ESP]\d+\b", normalized):
            continue
        for term in item_terms(item):
            # Short CAD labels such as QDL are meaningful only as complete
            # tokens; longer legend names may be matched as a phrase.
            if (len(term) >= 5 and term in normalized) or re.search(rf"(?<![A-Z0-9]){re.escape(term)}(?![A-Z0-9])", normalized):
                exact.append((len(term), item))
    if exact:
        exact.sort(key=lambda pair: pair[0], reverse=True)
        return exact[0][1]
    return None


def render_page(input_filename: str, page_number: int, destination: Path, dpi: int) -> Path | None:
    destination.parent.mkdir(parents=True, exist_ok=True)
    prefix = destination.with_suffix("")
    try:
        run(["pdftoppm", "-png", "-r", str(dpi), "-f", str(page_number), "-l", str(page_number), "-singlefile", input_filename, str(prefix)])
    except (FileNotFoundError, subprocess.CalledProcessError):
        return None
    rendered = prefix.with_suffix(".png")
    return rendered if rendered.exists() else None


def make_vision_tiles(image_path: Path, destination: Path, page_number: int, columns: int = 2, rows: int = 2) -> list[dict[str, Any]]:
    """Create overlapping crops so small CAD symbols occupy more pixels for vision."""
    if not image_path.exists():
        return []
    image = cv2.imread(str(image_path), cv2.IMREAD_COLOR) if cv2 is not None else None
    if image is not None:
        image_height, image_width = image.shape[:2]
    elif Image is not None:
        try:
            with Image.open(image_path) as opened:
                image_width, image_height = opened.size
        except Exception:
            return []
    else:
        return []

    destination.mkdir(parents=True, exist_ok=True)
    overlap = 0.10
    tiles: list[dict[str, Any]] = []
    for row in range(rows):
        for column in range(columns):
            left = max(0.0, column / columns - overlap / 2)
            top = max(0.0, row / rows - overlap / 2)
            right = min(1.0, (column + 1) / columns + overlap / 2)
            bottom = min(1.0, (row + 1) / rows + overlap / 2)
            pixel_left = max(0, int(round(left * image_width)))
            pixel_top = max(0, int(round(top * image_height)))
            pixel_right = min(image_width, int(round(right * image_width)))
            pixel_bottom = min(image_height, int(round(bottom * image_height)))
            if pixel_right <= pixel_left or pixel_bottom <= pixel_top:
                continue
            tile_id = f"p{page_number:03d}-r{row + 1}c{column + 1}"
            tile_path = destination / f"{tile_id}.png"
            if image is not None:
                crop = image[pixel_top:pixel_bottom, pixel_left:pixel_right]
                if not cv2.imwrite(str(tile_path), crop):
                    continue
            else:
                try:
                    with Image.open(image_path) as opened:
                        opened.crop((pixel_left, pixel_top, pixel_right, pixel_bottom)).save(tile_path, format="PNG")
                except Exception:
                    continue
            tiles.append({
                "id": tile_id,
                "path": str(tile_path),
                "x": left,
                "y": top,
                "width": right - left,
                "height": bottom - top,
            })
    return tiles


def make_focus_tiles(
    image_path: Path,
    destination: Path,
    page_number: int,
    page: dict[str, Any],
    spans: list[TextSpan],
    exclusions: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Crop around red CAD labels so a small symbol is not lost in an A0 page."""
    if not image_path.exists():
        return []
    image = cv2.imread(str(image_path), cv2.IMREAD_COLOR) if cv2 is not None else None
    if image is not None:
        image_height, image_width = image.shape[:2]
    elif Image is not None:
        try:
            with Image.open(image_path) as opened:
                image_width, image_height = opened.size
        except Exception:
            return []
    else:
        return []

    width = float(page["width"])
    height = float(page["height"])
    anchors: list[tuple[float, float, str]] = []
    for span in spans:
        normalized_text = normalize(span.text)
        is_code = bool(re.fullmatch(r"(?:HID ?\d+|[ES] ?\d+)", normalized_text))
        # OCR has no reliable CAD colour metadata. Keep OCR codes as possible
        # anchors and let the visual crop plus the IT4 reference decide; for
        # vector text, retain the red-layer clue as a useful filter.
        if not is_code or (span.color not in ("", "ocr") and not red_text_color(span.color)):
            continue
        center_x = (span.left + max(span.width, 8.0) / 2) / width
        center_y = (span.top + max(span.height, 8.0) / 2) / height
        if point_in_exclusion(center_x, center_y, exclusions):
            continue
        family = "HID" if normalized_text.startswith("HID ") else normalized_text[:1]
        anchors.append((span.left, span.top, family))
    if not anchors:
        return []

    # Merge nearby labels into one context crop, but keep every crop small
    # enough that the symbol remains readable to a vision model.
    groups: list[dict[str, Any]] = []
    margin_x = 260.0
    margin_y = 260.0
    max_width = 980.0
    max_height = 980.0
    for left, top, family in sorted(anchors, key=lambda value: (value[1], value[0])):
        placed = False
        for group in groups:
            next_left = min(group["left"], left)
            next_top = min(group["top"], top)
            next_right = max(group["right"], left)
            next_bottom = max(group["bottom"], top)
            if family in group["families"] and next_right - next_left <= max_width and next_bottom - next_top <= max_height and math.hypot(left - group["center_x"], top - group["center_y"]) <= 600:
                group["left"] = next_left
                group["top"] = next_top
                group["right"] = next_right
                group["bottom"] = next_bottom
                group["center_x"] = (next_left + next_right) / 2
                group["center_y"] = (next_top + next_bottom) / 2
                group["families"].add(family)
                placed = True
                break
        if not placed:
            groups.append({"left": left, "top": top, "right": left, "bottom": top, "center_x": left, "center_y": top, "families": {family}})

    destination.mkdir(parents=True, exist_ok=True)
    tiles: list[dict[str, Any]] = []
    for index, group in enumerate(groups, start=1):
        left = max(0.0, (group["left"] - margin_x) / width)
        top = max(0.0, (group["top"] - margin_y) / height)
        right = min(1.0, (group["right"] + margin_x) / width)
        bottom = min(1.0, (group["bottom"] + margin_y) / height)
        pixel_left = max(0, int(round(left * image_width)))
        pixel_top = max(0, int(round(top * image_height)))
        pixel_right = min(image_width, int(round(right * image_width)))
        pixel_bottom = min(image_height, int(round(bottom * image_height)))
        if pixel_right <= pixel_left or pixel_bottom <= pixel_top:
            continue
        tile_id = f"p{page_number:03d}-f{index:02d}"
        tile_path = destination / f"{tile_id}.png"
        if image is not None:
            if not cv2.imwrite(str(tile_path), image[pixel_top:pixel_bottom, pixel_left:pixel_right]):
                continue
        else:
            try:
                with Image.open(image_path) as opened:
                    opened.crop((pixel_left, pixel_top, pixel_right, pixel_bottom)).save(tile_path, format="PNG")
            except Exception:
                continue
        reference_pages: set[int] = set()
        if "HID" in group["families"]:
            reference_pages.add(5)
        if "E" in group["families"]:
            reference_pages.add(4)
        if "S" in group["families"]:
            # S labels in the sample represent the visible signalling/alarm
            # family. Include the adjacent emergency-lighting and exit-route
            # pages as well: the project may use the same S code family for
            # those rows, and omitting pages 12/14 makes balizamento and exit
            # symbols impossible to distinguish from the alarm symbols.
            reference_pages.update({7, 11, 12, 13, 14})
        tiles.append({
            "id": tile_id,
            "path": str(tile_path),
            "x": left,
            "y": top,
            "width": right - left,
            "height": bottom - top,
            "referencePages": sorted(reference_pages),
        })
    return tiles


def code_family(text: str) -> str | None:
    normalized = normalize(text)
    if normalized.startswith("HID "):
        return "HID"
    if normalized.startswith("E"):
        return "E"
    if normalized.startswith("S"):
        return "S"
    return None


def code_anchor(span: TextSpan) -> bool:
    normalized = normalize(span.text)
    # A bare E/S is usually a fragment of a CAD label or a legend glyph, not
    # an occurrence code. Requiring the number prevents those fragments from
    # becoming anchors that steal neighbouring red components.
    return bool(re.fullmatch(r"(?:HID ?\d+|[ES] ?\d+)", normalized))


def nearest_code_anchor(
    center_x: float,
    center_y: float,
    spans: list[TextSpan],
    scale_x: float,
    scale_y: float,
    max_distance: float = 118.0,
) -> TextSpan | None:
    anchors = [span for span in spans if code_anchor(span)]
    if not anchors:
        return None
    nearest: tuple[float, TextSpan] | None = None
    for span in anchors:
        span_center_x = (span.left + max(span.width, 8.0) / 2) * scale_x
        span_center_y = (span.top + max(span.height, 8.0) / 2) * scale_y
        distance = math.hypot(center_x - span_center_x, center_y - span_center_y)
        if distance <= max_distance and (nearest is None or distance < nearest[0]):
            nearest = (distance, span)
    return nearest[1] if nearest else None


def nearby_code_families(
    center_x: float,
    center_y: float,
    spans: list[TextSpan],
    scale_x: float,
    scale_y: float,
    max_distance: float = 92.0,
) -> set[str]:
    """Keep nearby code families when two project symbols share a tight area."""
    families: set[str] = set()
    for span in spans:
        if not code_anchor(span):
            continue
        span_center_x = (span.left + max(span.width, 8.0) / 2) * scale_x
        span_center_y = (span.top + max(span.height, 8.0) / 2) * scale_y
        if math.hypot(center_x - span_center_x, center_y - span_center_y) <= max_distance:
            family = code_family(span.text)
            if family:
                families.add(family)
    return families


def nearby_code_texts(
    center_x: float,
    center_y: float,
    spans: list[TextSpan],
    scale_x: float,
    scale_y: float,
    max_distance: float = 105.0,
) -> list[str]:
    """Return every nearby code instead of forcing one possibly-wrong anchor."""
    matches: list[tuple[float, str]] = []
    for span in spans:
        if not code_anchor(span):
            continue
        span_center_x = (span.left + max(span.width, 8.0) / 2) * scale_x
        span_center_y = (span.top + max(span.height, 8.0) / 2) * scale_y
        distance = math.hypot(center_x - span_center_x, center_y - span_center_y)
        if distance <= max_distance:
            matches.append((distance, span.text))
    return list(dict.fromkeys(text for _, text in sorted(matches, key=lambda value: value[0])))


def describe_candidate_shape(
    red_mask: Any,
    center_x: float,
    center_y: float,
    scale: float,
    color_signal: str | None,
) -> tuple[str | None, tuple[float, float] | None, float | None]:
    """Describe only simple geometry that local pixel checks can confirm.

    In particular, a code label can sit inside a ring with a horizontal divider.
    Detecting those shapes lets the text handoff preserve the layout without
    sending the crop itself to Jev.
    """
    if cv2 is None or np is None or red_mask is None or red_mask.size == 0:
        return None, None, None
    image_height, image_width = red_mask.shape[:2]
    roi_radius = max(24, min(72, int(round(38 * max(0.7, scale)))))
    left = max(0, int(round(center_x)) - roi_radius)
    top = max(0, int(round(center_y)) - roi_radius)
    right = min(image_width, int(round(center_x)) + roi_radius + 1)
    bottom = min(image_height, int(round(center_y)) + roi_radius + 1)
    roi = red_mask[top:bottom, left:right]
    if roi.size == 0:
        return None, None, None

    min_radius = max(5, int(round(5 * max(0.7, scale))))
    max_radius = max(min_radius + 2, int(round(24 * max(0.7, scale))))
    circles = cv2.HoughCircles(
        roi,
        cv2.HOUGH_GRADIENT,
        dp=1,
        minDist=max(8, int(round(10 * max(0.7, scale)))),
        param1=60,
        param2=18,
        minRadius=min_radius,
        maxRadius=max_radius,
    )
    if circles is None:
        return None, None, None

    local_center_x = center_x - left
    local_center_y = center_y - top
    nearby_circles = []
    for circle_x, circle_y, radius in np.asarray(circles).reshape(-1, 3):
        distance = math.hypot(float(circle_x) - local_center_x, float(circle_y) - local_center_y)
        if distance <= max(10.0, float(radius) * 0.8):
            nearby_circles.append((distance, float(circle_x), float(circle_y), float(radius)))
    if not nearby_circles:
        return None, None, None

    _, circle_x, circle_y, circle_radius = min(nearby_circles)
    line_threshold = max(8, int(round(15 * max(0.7, scale))))
    min_line_length = max(8, int(round(circle_radius * 1.25)))
    lines = cv2.HoughLinesP(
        roi,
        1,
        np.pi / 180,
        threshold=line_threshold,
        minLineLength=min_line_length,
        maxLineGap=max(2, int(round(3 * max(0.7, scale)))),
    )
    horizontal_center_divider = False
    vertical_center_divider = False
    if lines is not None:
        for x1, y1, x2, y2 in np.asarray(lines).reshape(-1, 4):
            dx = float(x2 - x1)
            dy = float(y2 - y1)
            length = math.hypot(dx, dy)
            angle = abs(math.degrees(math.atan2(dy, dx)))
            midpoint_x = (float(x1) + float(x2)) / 2
            midpoint_y = (float(y1) + float(y2)) / 2
            distance = math.hypot(midpoint_x - circle_x, midpoint_y - circle_y)
            if distance > circle_radius * 0.35:
                continue
            if min(angle, 180 - angle) <= 12 and length >= circle_radius * 1.25:
                horizontal_center_divider = True
            if abs(angle - 90) <= 12 and length >= circle_radius * 1.25:
                vertical_center_divider = True

    color = {
        "red": "vermelho",
        "green": "verde",
        "red+green": "vermelho e verde",
    }.get(color_signal or "", "")
    parts = [f"círculo {color}".strip()]
    if horizontal_center_divider:
        parts.append("traço horizontal no centro")
    elif vertical_center_divider:
        parts.append("traço vertical no centro")
    return "; ".join(parts), (circle_x + left, circle_y + top), circle_radius


def nearby_text_relations(
    center_x: float,
    center_y: float,
    spans: list[TextSpan],
    scale_x: float,
    scale_y: float,
    max_distance: float,
) -> list[dict[str, str]]:
    """Return short, spatially related labels instead of an unordered text bag."""
    matches: dict[str, list[tuple[float, str, str]]] = {
        "above": [], "below": [], "left": [], "right": []
    }
    for span in spans:
        text = re.sub(r"\s+", " ", span.text).strip()
        normalized = normalize(text)
        if not normalized or len(normalized) > 18 or not re.fullmatch(r"[A-Z0-9][A-Z0-9 .+/_-]*", text.upper()):
            continue
        if span.color == "rapidocr":
            continue
        text_center_x = (span.left + max(span.width, 1.0) / 2) * scale_x
        text_center_y = (span.top + max(span.height, 1.0) / 2) * scale_y
        dx = text_center_x - center_x
        dy = text_center_y - center_y
        distance = math.hypot(dx, dy)
        if distance > max_distance:
            continue
        if abs(dx) > max(abs(dy), max(3.0, span.height * scale_y * 0.9)):
            relation = "right" if dx > 0 else "left"
        else:
            relation = "below" if dy > 0 else "above"
        source = "ocr" if span.color in ("ocr", "rapidocr") else "vector"
        matches[relation].append((distance, text[:48], source))

    relations: list[dict[str, str]] = []
    seen: set[tuple[str, str]] = set()
    for relation in ("above", "below", "left", "right"):
        for _, text, source in sorted(matches[relation], key=lambda value: value[0]):
            key = (relation, normalize(text))
            if key in seen:
                continue
            seen.add(key)
            relations.append({"text": text, "position": relation, "source": source})
            break
    return relations


def retry_text_relations(
    center_x: float,
    center_y: float,
    spans: list[TextSpan],
    scale_x: float,
    scale_y: float,
    anchor: TextSpan | None,
    max_distance: float,
) -> list[dict[str, str]]:
    """Collect only text aligned with the candidate for a single retry pass."""
    anchor_text = normalize(anchor.text) if anchor else ""
    matches: dict[str, list[tuple[float, str, str]]] = {"above": [], "below": [], "left": [], "right": []}
    for span in spans:
        text = re.sub(r"\s+", " ", span.text).strip()
        normalized = normalize(text)
        if not normalized or normalized == anchor_text or len(normalized) > 24:
            continue
        # A neighbouring E/S/HID code is a separate candidate, not a label
        # that should describe this symbol during the retry.
        if code_anchor(span):
            continue
        if not re.fullmatch(r"[A-Z0-9][A-Z0-9 .+/_-]*", text.upper()):
            continue
        text_center_x = (span.left + max(span.width, 1.0) / 2) * scale_x
        text_center_y = (span.top + max(span.height, 1.0) / 2) * scale_y
        dx = text_center_x - center_x
        dy = text_center_y - center_y
        distance = math.hypot(dx, dy)
        if distance > max_distance:
            continue
        vertical_alignment = max(12.0 * scale_x, span.width * scale_x * 0.75)
        horizontal_alignment = max(10.0 * scale_y, span.height * scale_y * 0.75)
        if abs(dx) <= vertical_alignment and abs(dy) > max(4.0, 2.0 * scale_y):
            relation = "below" if dy > 0 else "above"
        elif abs(dy) <= horizontal_alignment and abs(dx) > max(4.0, 2.0 * scale_x):
            relation = "right" if dx > 0 else "left"
        else:
            continue
        source = "ocr" if span.color in ("ocr", "rapidocr") else "vector"
        matches[relation].append((distance, text[:48], source))

    relations: list[dict[str, str]] = []
    for relation in ("above", "below", "left", "right"):
        for _, text, source in sorted(matches[relation], key=lambda value: value[0])[:2]:
            relations.append({"text": text, "position": relation, "source": source})
    return relations


def describe_expanded_geometry(
    red_mask: Any,
    center_x: float,
    center_y: float,
    scale: float,
    spans: list[TextSpan],
    scale_x: float,
    scale_y: float,
) -> str:
    """Extract secondary red contours around the candidate without reading pixels semantically."""
    if cv2 is None or np is None or red_mask is None or red_mask.size == 0:
        return "A leitura geométrica ampliada não ficou disponível."
    image_height, image_width = red_mask.shape[:2]
    radius = max(34, min(68, int(round(18 * max(0.7, scale)))))
    left = max(0, int(round(center_x)) - radius)
    top = max(0, int(round(center_y)) - radius)
    right = min(image_width, int(round(center_x)) + radius + 1)
    bottom = min(image_height, int(round(center_y)) + radius + 1)
    roi = red_mask[top:bottom, left:right]
    if roi.size == 0:
        return "A leitura geométrica ampliada não encontrou uma área útil."

    contours, _ = cv2.findContours(roi, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    shapes: list[tuple[float, str, str]] = []
    text_boxes = [
        (
            span.left * scale_x - 3,
            span.top * scale_y - 3,
            span.right * scale_x + 3,
            span.bottom * scale_y + 3,
        )
        for span in spans
    ]
    for contour in contours:
        area = float(cv2.contourArea(contour))
        if area < max(20.0, 3.5 * scale):
            continue
        x, y, width, height = cv2.boundingRect(contour)
        if min(width, height) < 5 or max(width, height) > radius:
            continue
        absolute_center_x = left + x + width / 2
        absolute_center_y = top + y + height / 2
        # Suppress vector text glyphs; their bounding boxes are available from
        # PDF extraction and are not useful as geometry evidence.
        if any(x1 <= absolute_center_x <= x2 and y1 <= absolute_center_y <= y2 for x1, y1, x2, y2 in text_boxes):
            continue
        dx = absolute_center_x - center_x
        dy = absolute_center_y - center_y
        distance = math.hypot(dx, dy)
        if distance < max(8.0, 4.0 * scale) or distance > radius:
            continue
        perimeter = float(cv2.arcLength(contour, True))
        if perimeter <= 0:
            continue
        polygon = cv2.approxPolyDP(contour, 0.045 * perimeter, True)
        vertices = len(polygon)
        aspect = max(width, height) / max(1, min(width, height))
        circularity = (4 * math.pi * area) / max(1.0, perimeter * perimeter)
        if vertices == 3:
            shape = "triangular"
        elif vertices == 4:
            shape = "quadrilateral"
        elif vertices >= 5 and circularity >= 0.58:
            shape = "circular"
        elif 5 <= vertices <= 8:
            shape = "polygonal"
        else:
            shape = "irregular"
        if shape == "quadrilateral" and aspect >= 1.45:
            shape = "rectangular"
        position = "below" if abs(dy) >= abs(dx) and dy > 0 else "above" if abs(dy) >= abs(dx) else "right" if dx > 0 else "left"
        shapes.append((distance, shape, position))

    if not shapes:
        return "Nenhuma forma secundária foi confirmada no recorte ampliado."
    shapes.sort(key=lambda value: value[0])
    grouped: dict[tuple[str, str], int] = {}
    for _, shape, position in shapes:
        grouped[(shape, position)] = grouped.get((shape, position), 0) + 1
    shape_labels = {
        "triangular": ("contorno triangular", "contornos triangulares"),
        "quadrilateral": ("contorno quadrangular", "contornos quadrangulares"),
        "rectangular": ("contorno retangular", "contornos retangulares"),
        "circular": ("contorno circular", "contornos circulares"),
        "polygonal": ("contorno poligonal", "contornos poligonais"),
        "irregular": ("contorno irregular", "contornos irregulares"),
    }
    position_labels = {"above": "acima", "below": "abaixo", "left": "à esquerda", "right": "à direita"}
    descriptions = []
    for (shape, position), count in sorted(grouped.items(), key=lambda entry: min(item[0] for item in shapes if item[1] == entry[0][0] and item[2] == entry[0][1]))[:4]:
        label = shape_labels[shape][1 if count > 1 else 0]
        descriptions.append(f"{count} {label} {position_labels[position]} do centro")
    return "Contornos vermelhos adicionais: " + "; ".join(descriptions) + "."


def compact_anchor_size(
    anchor: TextSpan,
    anchors: list[TextSpan],
    scale_x: float,
    scale_y: float,
) -> tuple[int, int, float, float]:
    """Return a small review box centred on a project code.

    The text extractor gives us the position of the code, while its visual
    circle can be wider than the distance to the next code in a dense group
    (E1/E2 and E9/E1/E2 are common examples).  A fixed padding therefore
    creates overlapping boxes and makes one candidate look like a quadrant.
    Keep the evidence crop generous, but make the page marker obey a local
    separation limit so adjacent codes remain independent.
    """
    center_x = (anchor.left + max(anchor.width, 8.0) / 2.0) * scale_x
    center_y = (anchor.top + max(anchor.height, 8.0) / 2.0) * scale_y
    family = code_family(anchor.text)
    if family == "HID":
        # HID-17 style labels sit immediately below the hydrant symbol. The
        # code is still the reliable anchor, but the review point belongs to
        # the coloured symbol just above it.
        center_y -= 20.0 * scale_y

    natural_width = max(24, min(52, int(round(max(anchor.width, 8.0) * scale_x + 14))))
    natural_height = max(24, min(52, int(round(max(anchor.height, 8.0) * scale_y + 14))))
    separation: float | None = None
    for other in anchors:
        if other is anchor:
            continue
        other_x = (other.left + max(other.width, 8.0) / 2.0) * scale_x
        other_y = (other.top + max(other.height, 8.0) / 2.0) * scale_y
        distance = math.hypot(center_x - other_x, center_y - other_y)
        if distance <= 0:
            continue
        separation = distance if separation is None else min(separation, distance)
    if separation is not None:
        # Leave a visible gap between adjacent markers. The crop still shows
        # the complete neighbouring symbols to the model.
        max_dimension = max(18, int(round(separation * 0.76)))
        natural_width = min(natural_width, max_dimension)
        natural_height = min(natural_height, max_dimension)
    return natural_width, natural_height, center_x, center_y


def upscale_crop(crop: Any, target_longest: int = 640, max_scale: float = 3.0) -> tuple[Any, float]:
    """Enlarge small evidence crops without changing their page coordinates."""
    if cv2 is None or crop is None or getattr(crop, "size", 0) == 0:
        return crop, 1.0
    longest = max(crop.shape[0], crop.shape[1])
    scale = min(max_scale, max(1.0, target_longest / max(1, longest)))
    if scale <= 1.0:
        return crop, 1.0
    resized = cv2.resize(crop, (int(round(crop.shape[1] * scale)), int(round(crop.shape[0] * scale))), interpolation=cv2.INTER_CUBIC)
    return resized, scale


def merge_nearby_unanchored_components(
    components: list[tuple[int, int, int, int, int, TextSpan | None]],
    max_gap: int = 34,
    max_width: int = 360,
    max_height: int = 360,
) -> list[tuple[int, int, int, int, int, TextSpan | None]]:
    """Join disconnected pieces of one unlabelled coloured symbol.

    Direction arrows and emergency-lighting markers are commonly drawn as a
    row/column of small coloured blocks. They have no text anchor, so a plain
    connected-component pass would count every block as a separate candidate.
    Labelled symbols are grouped separately by their own code and never enter
    this helper.
    """
    groups: list[dict[str, Any]] = []
    for component in sorted(components, key=lambda value: (value[1], value[0])):
        left, top, width, height, area, _ = component
        right = left + width
        bottom = top + height
        selected: dict[str, Any] | None = None
        for group in groups:
            horizontal_gap = max(0, max(group["left"], left) - min(group["right"], right))
            vertical_gap = max(0, max(group["top"], top) - min(group["bottom"], bottom))
            horizontal_overlap = min(group["right"], right) - max(group["left"], left)
            vertical_overlap = min(group["bottom"], bottom) - max(group["top"], top)
            aligned = (
                horizontal_gap <= max_gap and vertical_overlap >= -max_gap
            ) or (
                vertical_gap <= max_gap and horizontal_overlap >= -max_gap
            )
            union_width = max(group["right"], right) - min(group["left"], left)
            union_height = max(group["bottom"], bottom) - min(group["top"], top)
            if aligned and union_width <= max_width and union_height <= max_height:
                selected = group
                break
        if selected is None:
            groups.append({"left": left, "top": top, "right": right, "bottom": bottom, "area": area, "components": [component]})
            continue
        selected["left"] = min(selected["left"], left)
        selected["top"] = min(selected["top"], top)
        selected["right"] = max(selected["right"], right)
        selected["bottom"] = max(selected["bottom"], bottom)
        selected["area"] += area
        selected["components"].append(component)

    return [
        (group["left"], group["top"], group["right"] - group["left"], group["bottom"] - group["top"], group["area"], None)
        for group in groups
    ]


def pdf_vector_symbol_candidates(
    pdf_page: Any | None,
    image_width: int,
    image_height: int,
    page: dict[str, Any],
    spans: list[TextSpan],
    exclusions: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Find compact vector shapes without using their color or nearby labels.

    This is an additional discovery lane, not a classifier. It intentionally
    starts with bounded, inspectable primitives (closed curves and compact
    quadrilaterals) so ordinary room walls and dimensions do not become a
    page-wide flood of candidates. Text/code association happens afterwards.
    """
    if pdf_vector is None or pdf_page is None or image_width < 1 or image_height < 1:
        return []
    try:
        drawings = pdf_page.get_drawings()
        rotation = pdf_page.rotation_matrix
        page_rect = pdf_page.rect
    except Exception:
        return []

    page_width = max(1.0, float(page.get("width", 1)))
    page_height = max(1.0, float(page.get("height", 1)))
    vector_width = max(1.0, float(page_rect.width))
    vector_height = max(1.0, float(page_rect.height))
    scale_x = image_width / vector_width
    scale_y = image_height / vector_height
    code_centres: list[tuple[float, float]] = []
    for span in spans:
        if not code_anchor(span):
            continue
        code_centres.append((
            (span.left + max(span.width, 8.0) / 2.0) / page_width * vector_width,
            (span.top + max(span.height, 8.0) / 2.0) / page_height * vector_height,
        ))

    line_segments: list[tuple[float, float, float, float]] = []
    primitives: list[dict[str, Any]] = []
    for drawing in drawings:
        items = drawing.get("items") or []
        try:
            rect = pdf_vector.Rect(drawing["rect"]) * rotation
        except Exception:
            continue
        width = max(0.0, float(rect.width))
        height = max(0.0, float(rect.height))
        longest = max(width, height)
        shortest = min(width, height)

        for item in items:
            if not item or item[0] != "l":
                continue
            try:
                start = item[1] * rotation
                end = item[2] * rotation
            except Exception:
                continue
            length = math.hypot(end.x - start.x, end.y - start.y)
            if 2.5 <= length <= 64.0:
                line_segments.append((float(start.x), float(start.y), float(end.x), float(end.y)))

        if shortest < 2.0 or longest > 42.0:
            continue
        aspect = longest / max(shortest, 0.01)
        curve_count = sum(1 for item in items if item and item[0] == "c")
        quad_count = sum(1 for item in items if item and item[0] in {"qu", "re"})
        line_items = [item for item in items if item and item[0] == "l"]
        closed_polygon = False
        if len(line_items) >= 4:
            try:
                first_point = line_items[0][1] * rotation
                last_point = line_items[-1][2] * rotation
                closed_polygon = math.hypot(first_point.x - last_point.x, first_point.y - last_point.y) <= 0.3
            except Exception:
                closed_polygon = False
        if curve_count >= 4 and aspect <= 1.5:
            description = f"contorno vetorial quase circular, aproximadamente {width:.1f} × {height:.1f} pt, com {curve_count} segmentos curvos"
            score = 100 + curve_count
        elif quad_count >= 1 and aspect <= 2.1 and longest >= 3.0:
            description = f"contorno vetorial quadrilateral compacto, aproximadamente {width:.1f} × {height:.1f} pt"
            score = 50 + quad_count
        elif closed_polygon and shortest >= 1.5 and longest <= 14.0 and aspect <= 2.1:
            description = f"contorno vetorial poligonal compacto, aproximadamente {width:.1f} × {height:.1f} pt, com {len(line_items)} segmentos lineares"
            score = 60 + len(line_items)
        else:
            continue

        fill = drawing.get("fill")
        description += "; preenchido" if fill is not None else "; sem preenchimento confirmado"
        center_x = (float(rect.x0) + float(rect.x1)) / 2.0
        center_y = (float(rect.y0) + float(rect.y1)) / 2.0
        if not (0.015 < center_x / vector_width < 0.985 and 0.015 < center_y / vector_height < 0.985):
            continue
        if point_in_exclusion(center_x / vector_width, center_y / vector_height, exclusions):
            continue
        # Project codes already create their own candidate. Suppress only the
        # small vector geometry immediately attached to that text, not other
        # unlabelled symbols elsewhere on the sheet.
        if any(math.hypot(center_x - anchor_x, center_y - anchor_y) <= 20.0 for anchor_x, anchor_y in code_centres):
            continue

        line_facts: set[str] = set()
        tolerance = max(1.25, min(4.5, shortest * 0.18))
        for x0, y0, x1, y1 in line_segments:
            dx = x1 - x0
            dy = y1 - y0
            length = math.hypot(dx, dy)
            if length < max(3.0, shortest * 0.35) or length > max(12.0, longest * 1.8):
                continue
            middle_x = (x0 + x1) / 2.0
            middle_y = (y0 + y1) / 2.0
            if not (rect.x0 - tolerance <= middle_x <= rect.x1 + tolerance and rect.y0 - tolerance <= middle_y <= rect.y1 + tolerance):
                continue
            horizontal = abs(dy) <= max(0.4, length * 0.06)
            vertical = abs(dx) <= max(0.4, length * 0.06)
            horizontal_overlap = max(0.0, min(rect.x1, max(x0, x1)) - max(rect.x0, min(x0, x1)))
            vertical_overlap = max(0.0, min(rect.y1, max(y0, y1)) - max(rect.y0, min(y0, y1)))
            if horizontal and horizontal_overlap >= width * 0.45 and abs(middle_y - center_y) <= height * 0.25:
                line_facts.add("traço horizontal vetorial próximo ao centro")
            if vertical and vertical_overlap >= height * 0.45 and abs(middle_x - center_x) <= width * 0.25:
                line_facts.add("traço vertical vetorial próximo ao centro")

        left = max(0, int(round(float(rect.x0) * scale_x)))
        top = max(0, int(round(float(rect.y0) * scale_y)))
        right = min(image_width, int(round(float(rect.x1) * scale_x)))
        bottom = min(image_height, int(round(float(rect.y1) * scale_y)))
        if right <= left or bottom <= top:
            continue
        expansion = max(3, int(round(2.0 * (scale_x + scale_y) / 2.0)))
        component = (
            max(0, left - expansion),
            max(0, top - expansion),
            min(image_width, right + expansion) - max(0, left - expansion),
            min(image_height, bottom + expansion) - max(0, top - expansion),
            score,
            None,
        )
        expanded_description = "; ".join(sorted(line_facts)) or "Nenhum traço interno adicional foi confirmado pela geometria vetorial local."
        primitives.append({
            "component": component,
            "shapeDescription": description,
            "expandedShapeDescription": expanded_description,
            "shapeKind": "circular" if curve_count >= 4 and aspect <= 1.5 else "quadrilateral" if quad_count >= 1 else "polygonal",
            "score": score,
        })

    # Keep one representative for coincident PDF paths and rank explicit
    # compact shapes before smaller fragments.
    primitives.sort(key=lambda candidate: (-candidate["score"], -candidate["component"][4], candidate["component"][1], candidate["component"][0]))
    unique: list[dict[str, Any]] = []
    for candidate in primitives:
        left, top, width, height, _, _ = candidate["component"]
        duplicate = False
        for previous in unique:
            if candidate["shapeKind"] != previous["shapeKind"]:
                continue
            other_left, other_top, other_width, other_height, _, _ = previous["component"]
            intersection_width = max(0, min(left + width, other_left + other_width) - max(left, other_left))
            intersection_height = max(0, min(top + height, other_top + other_height) - max(top, other_top))
            intersection = intersection_width * intersection_height
            smaller_area = max(1, min(width * height, other_width * other_height))
            if intersection / smaller_area >= 0.55:
                duplicate = True
                break
        if not duplicate:
            unique.append(candidate)

    # A symbol can be drawn as a sequence of disconnected colored or gray
    # quadrilaterals. Keep the whole sequence as one physical candidate (for
    # example, a stack of direction blocks), instead of making every block a
    # separate occurrence.
    circular = [candidate for candidate in unique if candidate["shapeKind"] == "circular"]
    quadrilateral = [candidate for candidate in unique if candidate["shapeKind"] != "circular"]
    groups: list[dict[str, Any]] = []
    for candidate in sorted(quadrilateral, key=lambda item: (item["component"][1], item["component"][0])):
        left, top, width, height, _, _ = candidate["component"]
        right = left + width
        bottom = top + height
        placed: dict[str, Any] | None = None
        for group in groups:
            horizontal_gap = max(0, max(group["left"], left) - min(group["right"], right))
            vertical_gap = max(0, max(group["top"], top) - min(group["bottom"], bottom))
            horizontal_overlap = min(group["right"], right) - max(group["left"], left)
            vertical_overlap = min(group["bottom"], bottom) - max(group["top"], top)
            aligned = (horizontal_gap <= 12 and vertical_overlap >= -12) or (vertical_gap <= 12 and horizontal_overlap >= -12)
            union_width = max(group["right"], right) - min(group["left"], left)
            union_height = max(group["bottom"], bottom) - min(group["top"], top)
            if aligned and union_width <= 260 and union_height <= 260:
                placed = group
                break
        if placed is None:
            groups.append({"left": left, "top": top, "right": right, "bottom": bottom, "members": [candidate]})
        else:
            placed["left"] = min(placed["left"], left)
            placed["top"] = min(placed["top"], top)
            placed["right"] = max(placed["right"], right)
            placed["bottom"] = max(placed["bottom"], bottom)
            placed["members"].append(candidate)

    grouped_quadrilaterals: list[dict[str, Any]] = []
    for group in groups:
        members = group["members"]
        left, top, right, bottom = group["left"], group["top"], group["right"], group["bottom"]
        width = right - left
        height = bottom - top
        count = len(members)
        if count == 1:
            grouped_quadrilaterals.append(members[0])
            continue
        arrangement = "vertical" if height >= width * 1.35 else "horizontal" if width >= height * 1.35 else "compacta"
        point_width = width / max(0.01, scale_x)
        point_height = height / max(0.01, scale_y)
        line_facts = sorted({
            fact
            for member in members
            for fact in member["expandedShapeDescription"].split("; ")
            if fact and "Nenhum traço" not in fact
        })
        quadrilateral_count = sum(member["shapeKind"] == "quadrilateral" for member in members)
        polygon_count = sum(member["shapeKind"] == "polygonal" for member in members)
        parts = []
        if quadrilateral_count:
            noun = "contorno quadrilateral" if quadrilateral_count == 1 else "contornos quadrilaterais"
            parts.append(f"{quadrilateral_count} {noun}")
        if polygon_count:
            noun = "contorno poligonal" if polygon_count == 1 else "contornos poligonais"
            parts.append(f"{polygon_count} {noun}")
        description = (
            f"agrupamento vetorial de {' e '.join(parts)}, disposição {arrangement}, "
            f"extensão aproximada {point_width:.1f} × {point_height:.1f} pt"
        )
        grouped_quadrilaterals.append({
            "component": (left, top, width, height, 50 + count * 2, None),
            "shapeDescription": description,
            "expandedShapeDescription": "; ".join(line_facts) or "Partes vetoriais próximas agrupadas em um único candidato físico.",
            "shapeKind": "vector_group",
            "score": 150 + count,
        })
    grouped = circular + grouped_quadrilaterals
    grouped.sort(key=lambda candidate: (-candidate["score"], candidate["component"][1], candidate["component"][0]))
    deduplicated: list[dict[str, Any]] = []
    for candidate in grouped:
        left, top, width, height, _, _ = candidate["component"]
        duplicate = False
        for previous in deduplicated:
            if candidate["shapeKind"] == "circular" or previous["shapeKind"] == "circular":
                continue
            other_left, other_top, other_width, other_height, _, _ = previous["component"]
            intersection_width = max(0, min(left + width, other_left + other_width) - max(left, other_left))
            intersection_height = max(0, min(top + height, other_top + other_height) - max(top, other_top))
            intersection = intersection_width * intersection_height
            smaller_area = max(1, min(width * height, other_width * other_height))
            if intersection / smaller_area >= 0.85:
                duplicate = True
                break
        if not duplicate:
            deduplicated.append(candidate)
    return deduplicated


def make_candidate_tiles(
    image: Any,
    red_mask: Any,
    destination: Path,
    page_number: int,
    page: dict[str, Any],
    spans: list[TextSpan],
    exclusions: list[dict[str, Any]],
    signal_mask: Any | None = None,
    pdf_page: Any | None = None,
) -> list[dict[str, Any]]:
    """Create visual candidates from codes, color components, and PDF paths.

    Compact vector geometry is an independent discovery lane for symbols that
    have no safety color and no nearby project code.

    The model is good at comparing a small symbol with references, but it is
    much less reliable when it must enumerate several tiny symbols and draw
    their boxes in one large A0 crop.  This detector therefore owns the
    candidate position.  Muse only answers whether a candidate is an active
    catalog item and, if so, which one.
    """
    if cv2 is None or np is None or image is None or red_mask is None:
        return []
    image_height, image_width = image.shape[:2]
    if image_width < 1 or image_height < 1:
        return []
    mask = (signal_mask if signal_mask is not None else red_mask).copy()
    green_mask = cv2.bitwise_and(mask, cv2.bitwise_not(red_mask)) if signal_mask is not None else np.zeros_like(red_mask)
    for region in exclusions:
        left = max(0, int(round(region["x"] * image_width)))
        top = max(0, int(round(region["y"] * image_height)))
        right = min(image_width, int(round((region["x"] + region["width"]) * image_width)))
        bottom = min(image_height, int(round((region["y"] + region["height"]) * image_height)))
        if right > left and bottom > top:
            mask[top:bottom, left:right] = 0

    page_width = float(page["width"])
    page_height = float(page["height"])
    scale_x = image_width / max(1.0, page_width)
    scale_y = image_height / max(1.0, page_height)
    components: list[tuple[int, int, int, int, int, TextSpan | None]] = []
    count, _, stats, _ = cv2.connectedComponentsWithStats(mask, 8)
    for index in range(1, count):
        left, top, width, height, area = (int(value) for value in stats[index])
        minimum = min(width, height)
        maximum = max(width, height)
        center_x = left + width / 2
        center_y = top + height / 2
        anchor = nearest_code_anchor(center_x, center_y, spans, scale_x=scale_x, scale_y=scale_y)
        # Small symbols are the most common source of false negatives. Keep
        # them when a nearby CAD code gives us context, while still refusing
        # isolated one-pixel noise. Long components are useful for arrows and
        # route indicators, so they are no longer discarded by a narrow
        # point-only aspect-ratio rule.
        if area < 45 or minimum < 6 or maximum > 220:
            continue
        if maximum / max(1, minimum) > 24.0:
            continue
        normalized_x = center_x / image_width
        normalized_y = center_y / image_height
        if not 0.015 < normalized_x < 0.985 or not 0.015 < normalized_y < 0.985:
            continue
        if point_in_exclusion(normalized_x, normalized_y, exclusions):
            continue
        density = area / max(1, width * height)
        if density < (0.018 if anchor else 0.028):
            continue
        components.append((left, top, width, height, area, anchor))

    # A single project symbol is often split into several red connected
    # components. Older versions consolidated components by their nearest
    # code. That fails in dense clusters: if E1 and E2 share one connected
    # region, whichever code happens to be nearest owns the region and the
    # other code disappears. Keep anchored components only as context data;
    # below, every code span gets its own deterministic candidate.
    unanchored_components: list[tuple[int, int, int, int, int, TextSpan | None]] = []
    for component in components:
        anchor = component[5]
        if anchor is None:
            unanchored_components.append(component)
    unanchored_components = merge_nearby_unanchored_components(unanchored_components)
    components = unanchored_components

    # Every visible project code gets its own ficha, even when another code is
    # close enough to share a connected red component. The exact bbox is kept
    # deliberately compact around the code; the crop around it is larger and
    # carries the symbol body as context. This is what lets the classifier
    # distinguish E1/E2 and S1/S2 instead of receiving one giant quadrant.
    code_anchors = [span for span in spans if code_anchor(span)]
    for anchor in code_anchors:
        marker_width, marker_height, center_x, center_y = compact_anchor_size(anchor, code_anchors, scale_x, scale_y)
        normalized_x = center_x / image_width
        normalized_y = center_y / image_height
        if point_in_exclusion(normalized_x, normalized_y, exclusions):
            continue
        # Keep the marker close to the code circle while making it large
        # enough to remain clickable in the review UI. The detail crop below
        # is where the complete symbol is shown to Muse.
        left = max(0, int(round(center_x - marker_width / 2)))
        top = max(0, int(round(center_y - marker_height / 2)))
        right = min(image_width, left + marker_width)
        bottom = min(image_height, top + marker_height)
        if right > left and bottom > top:
            components.append((left, top, right - left, bottom - top, max(1, marker_width * marker_height // 3), anchor))

    # Explicit E/S/HID codes keep priority, followed by the color-independent
    # PDF-vector lane below. Color components remain an auxiliary signal.
    anchored_components = [component for component in components if component[5] is not None]
    free_components = [component for component in components if component[5] is None]
    anchored_components.sort(key=lambda value: (value[1], value[0]))
    free_components.sort(key=lambda value: value[4], reverse=True)
    components = anchored_components[:120] + free_components[: max(0, 120 - len(anchored_components))]
    vector_candidates = pdf_vector_symbol_candidates(pdf_page, image_width, image_height, page, spans, exclusions)
    selected_vector_candidates: list[dict[str, Any]] = []
    for vector_candidate in vector_candidates:
        if len(components) + len(selected_vector_candidates) >= 120:
            break
        left, top, width, height, _, _ = vector_candidate["component"]
        duplicate = False
        for existing in components:
            other_left, other_top, other_width, other_height, _, _ = existing
            intersection_width = max(0, min(left + width, other_left + other_width) - max(left, other_left))
            intersection_height = max(0, min(top + height, other_top + other_height) - max(top, other_top))
            intersection = intersection_width * intersection_height
            smaller_area = max(1, min(width * height, other_width * other_height))
            if intersection / smaller_area >= 0.35:
                duplicate = True
                break
        if not duplicate:
            selected_vector_candidates.append(vector_candidate)
    component_specs: list[tuple[tuple[int, int, int, int, int, TextSpan | None], dict[str, Any] | None]] = [
        (component, None) for component in components
    ]
    component_specs.extend((candidate["component"], candidate) for candidate in selected_vector_candidates)
    component_specs.sort(key=lambda spec: (spec[0][1], spec[0][0]))
    destination.mkdir(parents=True, exist_ok=True)
    tiles: list[dict[str, Any]] = []
    for index, (component_data, vector_evidence) in enumerate(component_specs, start=1):
        component_left, component_top, component_width, component_height, area, anchor = component_data
        center_x = component_left + component_width / 2
        center_y = component_top + component_height / 2
        family = code_family(anchor.text) if anchor else None
        nearby_families = nearby_code_families(center_x, center_y, spans, scale_x, scale_y)
        nearby_texts = nearby_code_texts(center_x, center_y, spans, scale_x, scale_y)
        # A few pixels make the detector's box useful in the review UI without
        # allowing it to grow into a neighbouring symbol.
        # Anchored codes already have a separation-aware marker. A second
        # seven-pixel expansion would put E1/E2 back on top of each other;
        # unlabelled components keep the larger padding for clickability.
        expansion = 2 if anchor is not None else (7 if max(component_width, component_height) <= 70 else 5)
        target_left = max(0, component_left - expansion)
        target_top = max(0, component_top - expansion)
        target_right = min(image_width, component_left + component_width + expansion)
        target_bottom = min(image_height, component_top + component_height + expansion)
        target = bbox(
            target_left / image_width,
            target_top / image_height,
            (target_right - target_left) / image_width,
            (target_bottom - target_top) / image_height,
        )
        padding = 105 if max(component_width, component_height) <= 70 else 75
        crop_left = max(0, component_left - padding)
        crop_top = max(0, component_top - padding)
        crop_right = min(image_width, component_left + component_width + padding)
        crop_bottom = min(image_height, component_top + component_height + padding)
        if crop_right <= crop_left or crop_bottom <= crop_top:
            continue
        tile_id = f"p{page_number:03d}-c{index:03d}"
        tile_path = destination / f"{tile_id}.png"
        crop = image[crop_top:crop_bottom, crop_left:crop_right].copy()
        # A cyan outline tells the multimodal model which coloured component this
        # ficha represents.  It is intentionally not red, so it cannot be
        # mistaken for another project symbol; the stored bbox remains based
        # only on the untouched signal mask above.
        marker_left = max(0, component_left - crop_left - expansion)
        marker_top = max(0, component_top - crop_top - expansion)
        marker_right = min(crop.shape[1] - 1, component_left - crop_left + component_width + expansion)
        marker_bottom = min(crop.shape[0] - 1, component_top - crop_top + component_height + expansion)
        cv2.rectangle(crop, (marker_left, marker_top), (marker_right, marker_bottom), (255, 220, 0), 2)
        # A symbol can be only a few dozen pixels wide in an A0 rendering.
        # Upscale the individual evidence tile before sending it to a visual
        # model. Coordinates remain in the original page space, so this has
        # no effect on marker alignment or deduplication.
        crop, crop_scale = upscale_crop(crop)
        if not cv2.imwrite(str(tile_path), crop):
            continue
        # Labelled symbols can sit below/above the code circle (the sample
        # contains exactly this layout). Keep a wider detail window for an
        # anchored candidate so the model sees the complete symbol, while
        # leaving unlabelled noise crops tight.
        detail_floor = 78 if anchor is not None else 18
        detail_limit = 112 if anchor is not None else 48
        detail_padding = max(detail_floor, min(detail_limit, 50 + int(max(component_width, component_height) * 0.65)))
        detail_left = max(0, component_left - detail_padding)
        detail_top = max(0, component_top - detail_padding)
        detail_right = min(image_width, component_left + component_width + detail_padding)
        detail_bottom = min(image_height, component_top + component_height + detail_padding)
        detail_crop = image[detail_top:detail_bottom, detail_left:detail_right].copy()
        detail_marker_left = max(0, component_left - detail_left - expansion)
        detail_marker_top = max(0, component_top - detail_top - expansion)
        detail_marker_right = min(detail_crop.shape[1] - 1, component_left - detail_left + component_width + expansion)
        detail_marker_bottom = min(detail_crop.shape[0] - 1, component_top - detail_top + component_height + expansion)
        cv2.rectangle(detail_crop, (detail_marker_left, detail_marker_top), (detail_marker_right, detail_marker_bottom), (255, 220, 0), 2)
        detail_crop, detail_scale = upscale_crop(detail_crop, target_longest=720, max_scale=4.0)
        detail_path = destination / f"{tile_id}-detail.png"
        if not cv2.imwrite(str(detail_path), detail_crop):
            detail_path = None
        reference_pages: set[int] = set()
        if "HID" in nearby_families or family == "HID":
            reference_pages.add(5)
        if "E" in nearby_families or family == "E":
            reference_pages.add(4)
        if "S" in nearby_families or family == "S":
            reference_pages.update({7, 11, 12, 13, 14})
        red_fraction = float(cv2.countNonZero(red_mask[component_top:component_top + component_height, component_left:component_left + component_width])) / max(1, component_width * component_height)
        green_fraction = float(cv2.countNonZero(green_mask[component_top:component_top + component_height, component_left:component_left + component_width])) / max(1, component_width * component_height)
        color_signal = "red+green" if red_fraction > 0 and green_fraction > 0 else "red" if red_fraction > 0 else "green" if green_fraction > 0 else None
        shape_description, detected_shape_center, detected_shape_radius = describe_candidate_shape(
            red_mask,
            center_x,
            center_y,
            (scale_x + scale_y) / 2,
            color_signal,
        )
        relation_center_x, relation_center_y = detected_shape_center or (center_x, center_y)
        text_relations = nearby_text_relations(
            relation_center_x,
            relation_center_y,
            spans,
            scale_x,
            scale_y,
            max_distance=max(24.0, (detected_shape_radius or max(component_width, component_height) / 2) * 3.2),
        )
        expanded_shape_description = describe_expanded_geometry(
            red_mask,
            center_x,
            center_y,
            (scale_x + scale_y) / 2,
            spans,
            scale_x,
            scale_y,
        )
        if vector_evidence is not None:
            shape_description = vector_evidence["shapeDescription"]
            expanded_shape_description = vector_evidence["expandedShapeDescription"]
        retry_relations = retry_text_relations(
            center_x,
            center_y,
            spans,
            scale_x,
            scale_y,
            anchor,
            max_distance=max(65.0, ((scale_x + scale_y) / 2) * 40.0),
        )
        # A code-anchored group can be taller than a single component because
        # it includes the code circle and the symbol body. Keep it as a point
        # unless an unlabelled region is genuinely large/linear.
        kind = "line_area" if anchor is None and (component_width >= 70 or component_height >= 70) else "point"
        tiles.append({
            "id": tile_id,
            "path": str(tile_path),
            "x": crop_left / image_width,
            "y": crop_top / image_height,
            "width": (crop_right - crop_left) / image_width,
            "height": (crop_bottom - crop_top) / image_height,
            "referencePages": sorted(reference_pages),
            "candidateBbox": target,
            "candidateKind": kind,
            "detectionMethod": "pdf_vector_geometry" if vector_evidence is not None else "project_code" if anchor is not None else "safety_color",
            "candidateFamily": family,
            "anchorText": anchor.text if anchor else None,
            "nearbyCodeTexts": nearby_texts,
            "shapeDescription": shape_description or "geometria não confirmada pelo detector local",
            "spatialTextRelations": text_relations,
            "expandedShapeDescription": expanded_shape_description,
            "retrySpatialTextRelations": retry_relations,
            "colorSignal": color_signal,
            "redRatio": round(red_fraction, 4),
            "greenRatio": round(green_fraction, 4),
            "cropScale": round(crop_scale, 3),
            "detailPath": str(detail_path) if detail_path else None,
            "detailScale": round(detail_scale, 3),
        })
    return tiles


def make_project_legend_crop(
    image_path: Path,
    destination: Path,
    page: dict[str, Any],
    legend_spans: list[TextSpan],
    image: Any | None = None,
) -> Path | None:
    """Save the project's own visual legend for exact symbol correspondence."""
    if not image_path.exists() or not legend_spans:
        return None
    image = image if image is not None else (cv2.imread(str(image_path), cv2.IMREAD_COLOR) if cv2 is not None else None)
    if image is not None:
        image_height, image_width = image.shape[:2]
    elif Image is not None:
        try:
            with Image.open(image_path) as opened:
                image_width, image_height = opened.size
        except Exception:
            return None
    else:
        return None

    page_width = float(page["width"])
    page_height = float(page["height"])
    # The symbol is immediately to the left of the item's legend text. These
    # margins retain the complete row while avoiding most of the drawing.
    margin_x = 300.0
    margin_y = 150.0
    left = max(0.0, (min(span.left for span in legend_spans) - margin_x) / page_width)
    top = max(0.0, (min(span.top for span in legend_spans) - margin_y) / page_height)
    right = min(1.0, (max(span.right for span in legend_spans) + 100.0) / page_width)
    bottom = min(1.0, (max(span.bottom for span in legend_spans) + margin_y) / page_height)
    pixel_left = max(0, int(round(left * image_width)))
    pixel_top = max(0, int(round(top * image_height)))
    pixel_right = min(image_width, int(round(right * image_width)))
    pixel_bottom = min(image_height, int(round(bottom * image_height)))
    if pixel_right <= pixel_left or pixel_bottom <= pixel_top:
        return None
    destination.parent.mkdir(parents=True, exist_ok=True)
    if image is not None:
        legend_crop = image[pixel_top:pixel_bottom, pixel_left:pixel_right].copy()
        legend_crop, _ = upscale_crop(legend_crop, target_longest=1600, max_scale=3.0)
        if not cv2.imwrite(str(destination), legend_crop):
            return None
    else:
        try:
            with Image.open(image_path) as opened:
                legend_crop = opened.crop((pixel_left, pixel_top, pixel_right, pixel_bottom))
                legend_crop = legend_crop.resize((min(2400, max(1, legend_crop.width * 3)), min(1200, max(1, legend_crop.height * 3))))
                legend_crop.save(destination, format="PNG")
        except Exception:
            return None
    return destination


def make_project_legend_item_crops(
    image_path: Path,
    destination: Path,
    page: dict[str, Any],
    anchors: list[tuple[dict[str, Any], TextSpan]],
    image: Any | None = None,
) -> list[dict[str, str]]:
    """Save one symbol-plus-name row per active project legend item.

    Fixed vertical margins are unsafe here: CAD legends commonly place rows
    only a few drawing units apart.  A crop for the ABC extinguisher could
    therefore contain the CO2 row as well, making the visual reference
    ambiguous.  Use the midpoint between neighbouring active rows as the
    boundary and only use a small safety margin around the current row.
    """
    if not image_path.exists() or not anchors:
        return []
    image = image if image is not None else (cv2.imread(str(image_path), cv2.IMREAD_COLOR) if cv2 is not None else None)
    if image is not None:
        image_height, image_width = image.shape[:2]
    elif Image is not None:
        try:
            with Image.open(image_path) as opened:
                image_width, image_height = opened.size
        except Exception:
            return []
    else:
        return []

    page_width = float(page["width"])
    page_height = float(page["height"])
    destination.mkdir(parents=True, exist_ok=True)
    results: list[dict[str, str]] = []
    used_ids: set[str] = set()
    ordered_anchors = sorted(anchors, key=lambda value: (value[1].top, value[1].left))
    for anchor_index, (item, span) in enumerate(ordered_anchors):
        item_id = str(item.get("id", "")).strip()
        if not item_id or item_id in used_ids:
            continue
        used_ids.add(item_id)
        # The project symbol sits immediately to the left of the row text.
        # Keep enough horizontal context for compound symbols such as a
        # hydrant with an arrow, but do not include the neighbouring rows.
        left = max(0.0, (span.left - 220.0) / page_width)
        right = min(1.0, (span.right + 125.0) / page_width)
        row_center = span.top + span.height / 2.0
        previous_center = (
            ordered_anchors[anchor_index - 1][1].top
            + ordered_anchors[anchor_index - 1][1].height / 2.0
            if anchor_index > 0 else None
        )
        next_center = (
            ordered_anchors[anchor_index + 1][1].top
            + ordered_anchors[anchor_index + 1][1].height / 2.0
            if anchor_index + 1 < len(ordered_anchors) else None
        )
        # The legend icons are usually aligned with the item text.  A
        # 12-unit safety margin keeps the icon while the midpoint fences off
        # the neighbouring row even when the legend's line spacing is tight.
        top_boundary = row_center - 12.0
        bottom_boundary = row_center + 12.0
        if previous_center is not None:
            top_boundary = max(top_boundary, (previous_center + row_center) / 2.0)
        if next_center is not None:
            bottom_boundary = min(bottom_boundary, (row_center + next_center) / 2.0)
        top = max(0.0, top_boundary / page_height)
        bottom = min(1.0, bottom_boundary / page_height)
        pixel_left = max(0, int(round(left * image_width)))
        pixel_top = max(0, int(round(top * image_height)))
        pixel_right = min(image_width, int(round(right * image_width)))
        pixel_bottom = min(image_height, int(round(bottom * image_height)))
        if pixel_right <= pixel_left or pixel_bottom <= pixel_top:
            continue
        filename = re.sub(r"[^A-Za-z0-9_-]+", "-", item_id).strip("-") or "item"
        destination_path = destination / f"{filename}.png"
        if image is not None:
            legend_row = image[pixel_top:pixel_bottom, pixel_left:pixel_right].copy()
            legend_row, _ = upscale_crop(legend_row, target_longest=1000, max_scale=5.0)
            if not cv2.imwrite(str(destination_path), legend_row):
                continue
        else:
            try:
                with Image.open(image_path) as opened:
                    legend_row = opened.crop((pixel_left, pixel_top, pixel_right, pixel_bottom))
                    longest = max(legend_row.width, legend_row.height)
                    scale = min(5.0, max(1.0, 1000 / max(1, longest)))
                    legend_row = legend_row.resize((max(1, int(legend_row.width * scale)), max(1, int(legend_row.height * scale))))
                    legend_row.save(destination_path, format="PNG")
            except Exception:
                continue
        results.append({"itemId": item_id, "path": str(destination_path), "labelText": str(span.text).strip()})
    return results


def png_dimensions(filename: Path) -> tuple[int, int] | None:
    try:
        with open(filename, "rb") as stream:
            header = stream.read(24)
        if header[:8] != b"\x89PNG\r\n\x1a\n":
            return None
        return struct.unpack(">II", header[16:24])
    except (OSError, struct.error):
        return None


def deduplicate_spans(spans: list[TextSpan]) -> list[TextSpan]:
    """Keep vector text first and add only OCR text that brings new evidence."""
    result: list[TextSpan] = []
    for span in spans:
        normalized = normalize(span.text)
        if not normalized:
            continue
        duplicate = any(
            normalize(existing.text) == normalized
            and abs(existing.left - span.left) <= max(8.0, span.width * 1.5)
            and abs(existing.top - span.top) <= max(8.0, span.height * 1.5)
            for existing in result
        )
        if not duplicate:
            result.append(span)
    return result


def should_use_ocr(spans: list[TextSpan]) -> bool:
    """OCR is a fallback for scanned/raster plans or incomplete CAD text."""
    combined = normalize(text_for(spans))
    has_legend = "LEGENDA" in combined
    has_coded_labels = bool(re.search(r"\b(?:HID|E|S) ?\d+\b", combined))
    return not spans or not has_legend or not has_coded_labels


def rapidocr_engine() -> Any | None:
    global _RAPIDOCR_ENGINE
    if RapidOCR is None:
        return None
    if _RAPIDOCR_ENGINE is None:
        try:
            _RAPIDOCR_ENGINE = RapidOCR()
        except Exception:
            return None
    return _RAPIDOCR_ENGINE


def rapidocr_spans(preview: Path, page: dict[str, Any]) -> list[TextSpan]:
    """Recover a CAD legend when text objects were exported as outlines.

    RapidOCR is deliberately restricted to the usual right-side legend band.
    Running OCR over the entire A0 drawing is slower and mixes room/detail
    labels with the catalog scope. The returned spans use a distinct color so
    legend exclusion and catalog anchoring can keep them separate from native
    vector text.
    """
    if cv2 is None or np is None or rapidocr_engine() is None:
        return []
    image = cv2.imread(str(preview), cv2.IMREAD_COLOR)
    if image is None:
        return []
    image_height, image_width = image.shape[:2]
    # Industrial CAD sheets in this dataset put the project/IT4 legend in the
    # upper-right band. Keep a small margin on the left for wide table rows.
    crop_left = int(round(image_width * 0.70))
    crop_top = int(round(image_height * 0.20))
    crop_bottom = int(round(image_height * 0.72))
    crop = image[crop_top:crop_bottom, crop_left:image_width]
    if crop.size == 0:
        return []
    try:
        result, _ = _RAPIDOCR_ENGINE(crop)
    except Exception:
        return []

    entries: list[tuple[float, float, float, float, str, float]] = []
    for entry in result or []:
        if not isinstance(entry, (list, tuple)) or len(entry) < 3:
            continue
        points, raw_text, raw_score = entry[:3]
        text = str(raw_text or "").strip()
        if not text:
            continue
        try:
            score = float(raw_score)
            coordinates = [(float(point[0]), float(point[1])) for point in points]
        except (TypeError, ValueError, IndexError):
            continue
        if score < 0.35 or len(coordinates) < 4:
            continue
        local_left = min(point[0] for point in coordinates)
        local_top = min(point[1] for point in coordinates)
        local_right = max(point[0] for point in coordinates)
        local_bottom = max(point[1] for point in coordinates)
        if local_right <= local_left or local_bottom <= local_top:
            continue
        entries.append((
            local_left + crop_left,
            local_top + crop_top,
            local_right + crop_left,
            local_bottom + crop_top,
            text,
            score,
        ))

    # Do not use arbitrary right-side words as scope. Require OCR to see a
    # legend header, then retain the table rows below it. A single crop can
    # contain several sections (alert/prohibition/emergency), all of which
    # are part of the project's own symbol dictionary.
    header_entries = [entry for entry in entries if "LEGENDA" in normalize(entry[4]) or "SIMBOLOS GRAFICOS" in normalize(entry[4])]
    if not header_entries:
        return []
    header_top = min(entry[1] for entry in header_entries)
    legend_top = max(crop_top, header_top - 36.0)
    legend_bottom = min(crop_bottom, header_top + max(900.0, image_height * 0.34))
    image_scale_x = float(page["width"]) / image_width
    image_scale_y = float(page["height"]) / image_height
    spans: list[TextSpan] = []
    for left, top, right, bottom, text, score in entries:
        if top < legend_top or top > legend_bottom:
            continue
        spans.append(TextSpan(
            text=text,
            left=left * image_scale_x,
            top=top * image_scale_y,
            width=(right - left) * image_scale_x,
            height=(bottom - top) * image_scale_y,
            color="rapidocr",
        ))
    return spans


def ocr_spans(preview: Path, page: dict[str, Any], warnings: list[str]) -> list[TextSpan]:
    """Read labels from the page and, when possible, from its red layer.

    The second pass helps with tiny CAD codes such as E5, S2 and HID-19. OCR
    remains evidence for association only; it never becomes an item classifier
    by itself.
    """
    tesseract = shutil.which("tesseract")
    if not tesseract:
        return rapidocr_spans(preview, page)
    spans: list[TextSpan] = []
    sources: list[tuple[Path, bool]] = [(preview, False)]
    temporary_directory: tempfile.TemporaryDirectory[str] | None = None
    try:
        # Red-only OCR makes the small safety labels stand out from walls,
        # dimensions and room names. The temporary image is removed as soon
        # as this page finishes.
        if cv2 is not None and np is not None:
            image = cv2.imread(str(preview), cv2.IMREAD_COLOR)
            if image is not None:
                red = red_color_mask(image)
                if cv2.countNonZero(red) > 0:
                    red = cv2.bitwise_not(red)
                    red = cv2.resize(red, None, fx=2.0, fy=2.0, interpolation=cv2.INTER_CUBIC)
                    temporary_directory = tempfile.TemporaryDirectory(prefix="planvision-ocr-", dir=str(preview.parent))
                    red_path = Path(temporary_directory.name) / "red-layer.png"
                    if cv2.imwrite(str(red_path), red):
                        sources.append((red_path, True))
    except Exception:
        # OCR is optional. A failure in its enhancement pass must not remove
        # the vector/text or visual analysis paths.
        pass

    try:
        for source, red_layer in sources:
            try:
                completed = run([tesseract, str(source), "stdout", "--psm", "11", "tsv"])
            except (FileNotFoundError, subprocess.CalledProcessError):
                continue
            dimensions = png_dimensions(source) or (int(page["width"]), int(page["height"]))
            image_width, image_height = dimensions
            if image_width < 1 or image_height < 1:
                continue
            scale_x = page["width"] / image_width
            scale_y = page["height"] / image_height
            rows = csv.DictReader(completed.stdout.splitlines(), delimiter="\t")
            for row in rows:
                text = (row.get("text") or "").strip()
                try:
                    confidence = float(row.get("conf") or "-1")
                    left = float(row.get("left") or "0")
                    top = float(row.get("top") or "0")
                    width = float(row.get("width") or "0")
                    height = float(row.get("height") or "0")
                except ValueError:
                    continue
                minimum_confidence = 25 if red_layer else 32
                if not text or confidence < minimum_confidence or width <= 0 or height <= 0:
                    continue
                spans.append(TextSpan(text=text, left=left * scale_x, top=top * scale_y, width=width * scale_x, height=height * scale_y, color="ocr"))
    finally:
        if temporary_directory is not None:
            temporary_directory.cleanup()
    return spans


def red_color_mask(image: Any) -> Any:
    hsv = cv2.cvtColor(image, cv2.COLOR_BGR2HSV)
    red_a = cv2.inRange(hsv, np.array([0, 70, 80]), np.array([12, 255, 255]))
    red_b = cv2.inRange(hsv, np.array([165, 70, 80]), np.array([180, 255, 255]))
    return cv2.bitwise_or(red_a, red_b)


def safety_color_mask(image: Any) -> Any:
    """Return saturated red/green drawing pixels used as location clues."""
    hsv = cv2.cvtColor(image, cv2.COLOR_BGR2HSV)
    red = red_color_mask(image)
    # Green fills appear in some emergency-lighting/signalling symbols. Keep
    # this range deliberately saturated so grey walls and dimensions stay out.
    green = cv2.inRange(hsv, np.array([30, 55, 50]), np.array([100, 255, 255]))
    return cv2.bitwise_or(red, green)


def looks_like_visual_plan(image: Any, page: dict[str, Any]) -> bool:
    """Recognize engineering plans whose labels were exported as outlines.

    Some AutoCAD PDFs contain a useful drawing but almost no extractable text:
    the project legend and the E/S labels are paths rather than text objects.
    Text-only sheet classification then returns ``unknown`` and skips the
    detector entirely.  A large page with a meaningful saturated safety-color
    layer is a conservative visual signal for promoting that page to a plan.
    """
    if cv2 is None or np is None or image is None:
        return False
    page_width = float(page.get("width", 0))
    page_height = float(page.get("height", 0))
    if max(page_width, page_height) < 2000:
        return False
    try:
        signal = safety_color_mask(image)
        return int(cv2.countNonZero(signal)) >= 500
    except Exception:
        return False


def red_text_color(color: str) -> bool:
    value = color.strip().lower().replace("#", "")
    match = re.fullmatch(r"([0-9a-f]{6})", value)
    if not match:
        return False
    red, green, blue = (int(value[index:index + 2], 16) for index in (0, 2, 4))
    return red >= 150 and red > green * 1.35 and red > blue * 1.35


def vector_label_findings(
    spans: list[TextSpan],
    page: dict[str, Any],
    exclusions: list[dict[str, Any]],
    active_items: list[dict[str, Any]],
    warnings: list[str],
) -> list[dict[str, Any]]:
    """Use explicit CAD labels only when their meaning is unambiguous.

    HID-17/HID-18 style labels are a reliable vector signal for a hydrant. E/S
    labels are deliberately not guessed here because the same project can use
    different codebooks for extinguisher and signage types.
    """
    hydrant = next((item for item in active_items if item.get("id") == "hidrante_simples"), None)
    if hydrant is None:
        return []
    findings: list[dict[str, Any]] = []
    coded_families: set[str] = set()
    for span in spans:
        text = normalize(span.text)
        source = "ocr" if span.color == "ocr" else "vector"
        confidence = "baixa" if source == "ocr" else "media"
        red_signal = red_text_color(span.color)
        center_x = (span.left + span.width / 2) / page["width"]
        center_y = (span.top + span.height / 2) / page["height"]
        if point_in_exclusion(center_x, center_y, exclusions):
            continue
        if re.fullmatch(r"HID ?\d+", text):
            # The HID label is printed below the hydrant symbol. Keep this
            # baseline finding on the symbol and use a compact point box; the
            # detailed crop already carries the surrounding context.
            marker_width = max(18.0, min(28.0, max(span.width, 8.0) + 6.0))
            marker_height = max(20.0, min(28.0, max(span.height, 8.0) + 14.0))
            marker_center_x = span.left + max(span.width, 8.0) / 2.0
            marker_center_y = span.top + max(span.height, 8.0) / 2.0 - 20.0
            findings.append({
                "pageNumber": page["pageNumber"],
                "itemId": hydrant["id"],
                "bbox": bbox((marker_center_x - marker_width / 2.0) / page["width"], (marker_center_y - marker_height / 2.0) / page["height"], marker_width / page["width"], marker_height / page["height"]),
                "source": source,
                "confidence": confidence,
                "evidence": {
                    "reason": f"Rótulo {'OCR' if source == 'ocr' else 'vetorial'} HID associado a hidrante simples" + ("; texto em vermelho" if red_signal else ""),
                    # Display tiers for this legacy vector/OCR path; these are
                    # operational evidence scores, not calibrated accuracy.
                    "confidenceScore": 0.4 if source == "ocr" else 0.65,
                    "text": span.text,
                    "colorSignal": "red" if red_signal else None,
                    "candidateId": f"p{int(page['pageNumber']):03d}-label-{normalize(span.text).replace(' ', '-')}",
                    "candidateFamily": "HID",
                    "anchorText": span.text,
                },
            })
        if re.fullmatch(r"[ES] ?\d+", text):
            coded_families.add(text[:1])
    if coded_families:
        families = ", ".join(sorted(coded_families))
        warnings.append(f"Rótulos codificados ({families}) foram encontrados; códigos sem correspondência explícita no catálogo de sinalizações ficaram para conferência manual.")
    return findings


def process_page(
    page: dict[str, Any],
    input_filename: str,
    preview_dir: Path,
    items: list[dict[str, Any]],
    warnings: list[str],
    preview_dpi: int,
    vision_dpi: int,
    pdf_page: Any | None = None,
    layout_only: bool = False,
    force_plan: bool = False,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    spans: list[TextSpan] = page["spans"]
    width = page["width"]
    height = page["height"]
    page_number = page["pageNumber"]
    initial_sheet_type = "plan" if force_plan else classify_sheet(spans)
    # Plan symbols and labels are often tiny even in a vector PDF.  When the
    # high-resolution source is needed, use it as the review preview too. The
    # old path rendered the same page twice before any CV work started.
    needs_high_resolution = not layout_only and (initial_sheet_type == "plan" or should_use_ocr(spans))
    analysis_preview = render_page(
        input_filename,
        page_number,
        preview_dir.parent / "analysis" / f"page-{page_number:03d}.png",
        vision_dpi,
    ) if needs_high_resolution else None
    preview = analysis_preview or render_page(input_filename, page_number, preview_dir / f"page-{page_number:03d}.png", preview_dpi)
    ocr_source = analysis_preview or preview
    ocr = ocr_spans(ocr_source, page, warnings) if not layout_only and ocr_source and (initial_sheet_type == "plan" or should_use_ocr(spans)) else []
    analysis_spans = deduplicate_spans([*spans, *ocr])
    sheet_type = "plan" if force_plan else classify_sheet(analysis_spans)
    exclusions, legend_spans = make_exclusions(analysis_spans, width, height)
    text = text_for(analysis_spans)
    name = next((span.text for span in analysis_spans if "PAV" in normalize(span.text) or "BLOCO" in normalize(span.text)), f"Prancha {page['pageNumber']}")

    # A number of industrial AutoCAD exports outline their legend and safety
    # labels instead of preserving them as text. Load the analysis image once
    # and use its color layer to avoid dropping those pages as ``unknown``.
    image = None
    image_path = analysis_preview or preview
    if not layout_only and sheet_type in {"unknown", "legend"} and image_path and cv2 is not None and np is not None:
        image = cv2.imread(str(image_path), cv2.IMREAD_COLOR)
        if looks_like_visual_plan(image, page):
            sheet_type = "plan"
            warnings.append(f"Prancha {page['pageNumber']}: planta identificada pela camada visual de segurança; o texto vetorial exportado estava incompleto")

    layout_preview = render_page(
        input_filename,
        page_number,
        preview_dir.parent / "layout" / f"page-{page_number:03d}.png",
        96,
    )

    page_output = {
        "pageNumber": page["pageNumber"],
        "widthPt": width * 72 / 108,
        "heightPt": height * 72 / 108,
        "rotation": 0,
        "sheetType": sheet_type,
        "name": name,
        "text": text,
        # Serve the sharp source for plan review. Pages that do not need the
        # visual path retain the lightweight preview.
        "previewPath": str(analysis_preview if sheet_type == "plan" and analysis_preview else preview) if preview else None,
        "layoutPreviewPath": str(layout_preview) if layout_preview else None,
        "ocrUsed": bool(ocr),
        "countRegion": bbox(0.02, 0.02, 0.96, 0.96) if sheet_type == "plan" else None,
        "excludedRegions": exclusions,
    }

    # First pass: inspect page structure and create a lightweight whole-page
    # image. Candidate detection runs only after Muse has separated the plan
    # from legends, details and other information on the sheet.
    if layout_only:
        page_output["activeItemIds"] = []
        return page_output, []

    # Scope discovery uses vector text first and OCR only as a fallback, so a
    # scanned plan can still be associated with the IT4 catalog.
    legend_candidates = [span for span in analysis_spans if span in legend_spans]
    anchors: list[tuple[dict[str, Any], TextSpan]] = []
    for span in legend_candidates:
        item = match_item(span.text, items)
        if item is not None and item not in [candidate[0] for candidate in anchors]:
            anchors.append((item, span))
    active_items = [item for item, _ in anchors]
    page_output["activeItemIds"] = [item["id"] for item in active_items]
    label_findings = vector_label_findings(analysis_spans, page, exclusions, active_items, warnings) if sheet_type == "plan" else []

    if sheet_type != "plan" or preview is None:
        if preview is None:
            warnings.append(f"Prancha {page['pageNumber']}: não foi possível gerar a prévia visual")
        if sheet_type == "plan" and (cv2 is None or np is None):
            warnings.append("OpenCV não disponível; a comparação vetorial do Jev ficou indisponível e a análise visual automática foi reduzida")
        return page_output, label_findings

    if analysis_preview is None:
        analysis_preview = render_page(
            input_filename,
            page_number,
            preview_dir.parent / "analysis" / f"page-{page_number:03d}.png",
            vision_dpi,
        )
        if image is None and analysis_preview and cv2 is not None and np is not None:
            image = cv2.imread(str(analysis_preview), cv2.IMREAD_COLOR)
    vision_root = preview_dir.parent / "vision" / f"page-{page_number:03d}"
    project_legend_path = make_project_legend_crop(
        analysis_preview,
        vision_root / "project-legend.png",
        page,
        [span for _, span in anchors],
        image=image,
    ) if analysis_preview else None
    if project_legend_path:
        page_output["projectLegendPath"] = str(project_legend_path)
    project_legend_items = make_project_legend_item_crops(
        analysis_preview,
        vision_root / "project-legend-items",
        page,
        anchors,
        image=image,
    ) if analysis_preview else []
    if project_legend_items:
        page_output["projectLegendItems"] = project_legend_items
    if cv2 is None or np is None:
        if analysis_preview is None:
            warnings.append(f"Prancha {page['pageNumber']}: não foi possível gerar a fonte de análise em alta resolução")
        else:
            warnings.append("OpenCV não disponível; a análise por recortes ficará disponível somente para o Muse")
        focus_tiles = make_focus_tiles(analysis_preview, vision_root / "focus", page_number, page, analysis_spans, exclusions) if analysis_preview else []
        vision_tiles = focus_tiles or (make_vision_tiles(analysis_preview, vision_root / "grid", page_number) if analysis_preview else [])
        if vision_tiles:
            page_output["visionTiles"] = vision_tiles
        return page_output, label_findings

    image_path = analysis_preview or preview
    image = image if image is not None else cv2.imread(str(image_path), cv2.IMREAD_COLOR)
    if image is None:
        warnings.append(f"Prancha {page['pageNumber']}: prévia ilegível")
        return page_output, []
    red_mask = red_color_mask(image)
    signal_mask = safety_color_mask(image)
    candidate_tiles = make_candidate_tiles(
        image,
        red_mask,
        vision_root / "candidates",
        page_number,
        page,
        analysis_spans,
        exclusions,
        signal_mask=signal_mask,
        pdf_page=pdf_page,
    )
    if attach_visual_matches is None and anchors and candidate_tiles:
        warnings.append(f"Prancha {page_number}: módulo de comparação vetorial local indisponível")
    elif attach_visual_matches is not None:
        try:
            attach_visual_matches(image, signal_mask, page, anchors, candidate_tiles)
        except Exception as error:
            warnings.append(f"Prancha {page_number}: comparação vetorial de símbolos indisponível ({error})")
    # Focus tiles are only a fallback. Generating them unconditionally used to
    # reread the A0 image and write crops that were discarded whenever the
    # connected-component detector had candidates.
    focus_tiles = make_focus_tiles(analysis_preview, vision_root / "focus", page_number, page, analysis_spans, exclusions) if analysis_preview and not candidate_tiles else []
    # Candidate crops are the primary multimodal input. The older focused
    # crops remain a safe fallback for plans whose colour layer is too faint or
    # fragmented for connected-component discovery.
    vision_tiles = candidate_tiles or focus_tiles or (make_vision_tiles(analysis_preview, vision_root / "grid", page_number) if analysis_preview else [])
    if vision_tiles:
        page_output["visionTiles"] = vision_tiles
    # Candidate tiles are the visual handoff to Muse. The old full-page
    # template scan was too expensive and could associate a symbol from a
    # different room with the current location, so it is intentionally not in
    # the production path.
    return page_output, label_findings


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--preview-dir", required=True)
    parser.add_argument("--catalog", required=True)
    parser.add_argument("--max-pages", type=int, default=100)
    parser.add_argument("--preview-dpi", type=int, default=108)
    parser.add_argument("--vision-dpi", type=int, default=180)
    parser.add_argument("--layout-only", action="store_true", help="Gera somente metadados e prévias para segmentação da página")
    parser.add_argument("--only-pages", default="", help="Lista de números de páginas separados por vírgula")
    parser.add_argument("--force-plan-pages", default="", help="Força a detecção visual nas páginas indicadas pelo Muse")
    args = parser.parse_args()

    only_pages = {int(value) for value in args.only_pages.split(",") if value.strip().isdigit()}
    force_plan_pages = {int(value) for value in args.force_plan_pages.split(",") if value.strip().isdigit()}

    input_filename = os.path.abspath(args.input)
    output_filename = os.path.abspath(args.output)
    preview_dir = Path(args.preview_dir).resolve()
    warnings: list[str] = []
    info = parse_pdfinfo(input_filename)
    if info["encrypted"]:
        raise ValueError("PDF protegido por senha não é suportado")
    if info["pages"] > args.max_pages:
        raise ValueError(f"PDF excede o limite de {args.max_pages} páginas")

    items = load_catalog(args.catalog)
    with tempfile.TemporaryDirectory(prefix="planvision-pdf-") as temporary:
        xml_filename = Path(temporary) / "document.xml"
        run(["pdftohtml", "-xml", "-hidden", "-i", "-nodrm", input_filename, str(xml_filename)])
        parsed_pages = parse_xml(xml_filename)
        pages: list[dict[str, Any]] = []
        findings: list[dict[str, Any]] = []
        active_item_ids: set[str] = set()
        vector_document = None
        if pdf_vector is not None:
            try:
                vector_document = pdf_vector.open(input_filename)
            except Exception as error:
                warnings.append(f"Leitura da geometria vetorial indisponível; seguindo com a inspeção raster e textual ({error})")
        else:
            warnings.append("PyMuPDF indisponível; símbolos monocromáticos sem rótulo podem não virar candidatos")
        try:
            for page in parsed_pages:
                page_number = int(page["pageNumber"])
                if only_pages and page_number not in only_pages:
                    continue
                pdf_page = None
                if vector_document is not None:
                    try:
                        pdf_page = vector_document.load_page(int(page["pageNumber"]) - 1)
                    except Exception as error:
                        warnings.append(f"Prancha {page['pageNumber']}: não foi possível ler os caminhos vetoriais ({error})")
                page_output, page_findings = process_page(
                    page,
                    input_filename,
                    preview_dir,
                    items,
                    warnings,
                    args.preview_dpi,
                    args.vision_dpi,
                    pdf_page,
                    layout_only=args.layout_only,
                    force_plan=page_number in force_plan_pages,
                )
                pages.append(page_output)
                findings.extend(page_findings)
                active_item_ids.update(page_output.get("activeItemIds", []))
                # Release native image buffers between pages. This matters for
                # multi-page A0 PDFs where OpenCV/PIL can otherwise keep large
                # allocations alive until Python happens to collect them.
                del page_output, page_findings, pdf_page
                gc.collect()
        finally:
            if vector_document is not None:
                vector_document.close()

    if not args.layout_only and not any(page.get("sheetType") == "plan" for page in pages):
        warnings.append("Nenhuma prancha foi classificada como planta")
    if not cv2 or not np:
        warnings.append("Resultado visual incompleto: instale PyMuPDF/OpenCV para o baseline completo")
    payload = {
        "document": info,
        "pages": pages,
        "findings": findings,
        "activeItemIds": sorted(active_item_ids),
        "warnings": list(dict.fromkeys(warnings)),
        "provider": "baseline-vector-ocr-cv" if any(page.get("ocrUsed") for page in pages) else "baseline-vector-cv",
    }
    Path(output_filename).parent.mkdir(parents=True, exist_ok=True)
    with open(output_filename, "w", encoding="utf-8") as stream:
        json.dump(payload, stream, ensure_ascii=False, indent=2)
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except subprocess.CalledProcessError as exc:
        message = exc.stderr.strip() or str(exc)
        raise SystemExit(f"Falha no utilitário PDF: {message}")
    except Exception as exc:
        raise SystemExit(str(exc))
