#!/usr/bin/env python3
"""Small, deterministic PDF inspection and visual-candidate worker.

The worker intentionally returns occurrences instead of totals. Node owns the
business rules, review state and report generation. Optional computer-vision
dependencies improve the baseline but are not required to inspect a PDF.
"""

from __future__ import annotations

import argparse
import csv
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
    normalized_text = [(span, normalize(span.text)) for span in spans]
    legend_spans = [span for span, text in normalized_text if text == "LEGENDA" or (span.left / width > 0.78 and span.top / height < 0.28 and len(text) > 8)]
    exclusions: list[dict[str, Any]] = []
    if legend_spans:
        left = max(0.0, min(span.left for span in legend_spans) / width - 0.035)
        top = max(0.0, min(span.top for span in legend_spans) / height - 0.025)
        right = 1.0
        bottom = min(0.34, max(span.bottom for span in legend_spans) / height + 0.035)
        exclusions.append(bbox(left, top, right - left, bottom - top))

    title_spans = [span for span, text in normalized_text if text in {"FOLHA", "PROJETO", "PROPRIETARIO", "RESPONSAVEL TECNICO"} or (span.top / height > 0.87 and span.left / width > 0.70)]
    if title_spans:
        left = max(0.0, min(0.70, min(span.left for span in title_spans) / width - 0.03))
        top = max(0.78, min(span.top for span in title_spans) / height - 0.04)
        exclusions.append(bbox(left, top, 1.0 - left, 1.0 - top))

    detail_spans = [span for span, text in normalized_text if any(token in text for token in ["DETALHE", "NOTAS", "VISTA", "SINALIZACAO"]) and span.left / width > 0.60]
    for span in detail_spans:
        left = max(0.0, span.left / width - 0.16)
        top = max(0.0, span.top / height - 0.12)
        right = min(1.0, span.right / width + 0.16)
        bottom = min(1.0, span.bottom / height + 0.12)
        exclusions.append(bbox(left, top, right - left, bottom - top))
    return exclusions, legend_spans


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


def make_candidate_tiles(
    image: Any,
    red_mask: Any,
    destination: Path,
    page_number: int,
    page: dict[str, Any],
    spans: list[TextSpan],
    exclusions: list[dict[str, Any]],
    signal_mask: Any | None = None,
) -> list[dict[str, Any]]:
    """Create one high-resolution visual candidate per labelled occurrence.

    Unlabelled coloured components are retained as conservative fallback
    candidates.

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

    # Prefer the largest components when a drawing contains raster noise or a
    # very dense red annotation layer.  The limit is deliberately generous so
    # recall remains more important than speed; the Node adapter batches them.
    # A single project symbol is often split into several red connected
    # components: a circle, its code and a small filled body. Consolidate all
    # components whose nearest code is the same before applying the candidate
    # limit. This keeps one ficha per labelled occurrence instead of one ficha
    # per disconnected stroke.
    anchored_groups: dict[int, list[tuple[int, int, int, int, int, TextSpan | None]]] = {}
    unanchored_components: list[tuple[int, int, int, int, int, TextSpan | None]] = []
    for component in components:
        anchor = component[5]
        if anchor is None:
            unanchored_components.append(component)
        else:
            anchored_groups.setdefault(id(anchor), []).append(component)
    grouped_components: list[tuple[int, int, int, int, int, TextSpan | None]] = []
    for group in anchored_groups.values():
        left = min(component[0] for component in group)
        top = min(component[1] for component in group)
        right = max(component[0] + component[2] for component in group)
        bottom = max(component[1] + component[3] for component in group)
        grouped_components.append((left, top, right - left, bottom - top, sum(component[4] for component in group), group[0][5]))
    unanchored_components = merge_nearby_unanchored_components(unanchored_components)
    components = [*grouped_components, *unanchored_components]

    # If a code is legible but its red strokes are too faint/thin for the
    # colour mask, still create a conservative visual ficha around that code.
    # Muse may reject a text-only crop; omitting it here would make the item
    # impossible to recover later. Exclusions keep legend, title and detail
    # labels out of this fallback.
    represented_anchors = {id(component[5]) for component in components if component[5] is not None}
    for anchor in (span for span in spans if code_anchor(span)):
        if id(anchor) in represented_anchors:
            continue
        center_x = (anchor.left + max(anchor.width, 8.0) / 2.0) * scale_x
        center_y = (anchor.top + max(anchor.height, 8.0) / 2.0) * scale_y
        normalized_x = center_x / image_width
        normalized_y = center_y / image_height
        if point_in_exclusion(normalized_x, normalized_y, exclusions):
            continue
        fallback_width = max(12, int(round(max(anchor.width, 10.0) * scale_x)))
        fallback_height = max(12, int(round(max(anchor.height, 10.0) * scale_y)))
        left = max(0, int(round(center_x - fallback_width / 2)))
        top = max(0, int(round(center_y - fallback_height / 2)))
        right = min(image_width, left + fallback_width)
        bottom = min(image_height, top + fallback_height)
        if right > left and bottom > top:
            components.append((left, top, right - left, bottom - top, max(1, fallback_width * fallback_height // 3), anchor))

    components.sort(key=lambda value: value[4], reverse=True)
    components = components[:120]
    components.sort(key=lambda value: (value[1], value[0]))
    destination.mkdir(parents=True, exist_ok=True)
    tiles: list[dict[str, Any]] = []
    for index, (component_left, component_top, component_width, component_height, area, anchor) in enumerate(components, start=1):
        center_x = component_left + component_width / 2
        center_y = component_top + component_height / 2
        family = code_family(anchor.text) if anchor else None
        nearby_families = nearby_code_families(center_x, center_y, spans, scale_x, scale_y)
        nearby_texts = nearby_code_texts(center_x, center_y, spans, scale_x, scale_y)
        # A few pixels make the detector's box useful in the review UI without
        # allowing it to grow into a neighbouring symbol.
        expansion = 7 if max(component_width, component_height) <= 70 else 5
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
            "candidateFamily": family,
            "anchorText": anchor.text if anchor else None,
            "nearbyCodeTexts": nearby_texts,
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
) -> Path | None:
    """Save the project's own visual legend for exact symbol correspondence."""
    if not image_path.exists() or not legend_spans:
        return None
    image = cv2.imread(str(image_path), cv2.IMREAD_COLOR) if cv2 is not None else None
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
        if not cv2.imwrite(str(destination), image[pixel_top:pixel_bottom, pixel_left:pixel_right]):
            return None
    else:
        try:
            with Image.open(image_path) as opened:
                opened.crop((pixel_left, pixel_top, pixel_right, pixel_bottom)).save(destination, format="PNG")
        except Exception:
            return None
    return destination


def make_project_legend_item_crops(
    image_path: Path,
    destination: Path,
    page: dict[str, Any],
    anchors: list[tuple[dict[str, Any], TextSpan]],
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
            if not cv2.imwrite(str(destination_path), image[pixel_top:pixel_bottom, pixel_left:pixel_right]):
                continue
        else:
            try:
                with Image.open(image_path) as opened:
                    opened.crop((pixel_left, pixel_top, pixel_right, pixel_bottom)).save(destination_path, format="PNG")
            except Exception:
                continue
        results.append({"itemId": item_id, "path": str(destination_path)})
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


def ocr_spans(preview: Path, page: dict[str, Any], warnings: list[str]) -> list[TextSpan]:
    """Read labels from the page and, when possible, from its red layer.

    The second pass helps with tiny CAD codes such as E5, S2 and HID-19. OCR
    remains evidence for association only; it never becomes an item classifier
    by itself.
    """
    tesseract = shutil.which("tesseract")
    if not tesseract:
        warnings.append("OCR não disponível neste ambiente; o texto vetorial e as evidências visuais foram priorizados")
        return []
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
    if spans:
        warnings.append("OCR foi usado como apoio para recuperar rótulos da planta; a posição do símbolo ainda precisa de conferência")
        if len(sources) > 1:
            warnings.append("OCR também examinou a camada vermelha para recuperar códigos pequenos")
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
            findings.append({
                "pageNumber": page["pageNumber"],
                "itemId": hydrant["id"],
                "bbox": bbox((span.left - 12) / page["width"], (span.top - 12) / page["height"], (span.width + 24) / page["width"], (span.height + 24) / page["height"]),
                "source": source,
                "confidence": confidence,
                "evidence": {
                    "reason": f"Rótulo {'OCR' if source == 'ocr' else 'vetorial'} HID associado a hidrante simples" + ("; texto em vermelho" if red_signal else ""),
                    "text": span.text,
                    "colorSignal": "red" if red_signal else None,
                },
            })
        if re.fullmatch(r"[ES] ?\d+", text):
            coded_families.add(text[:1])
    if coded_families:
        families = ", ".join(sorted(coded_families))
        warnings.append(f"Rótulos codificados ({families}) foram encontrados, mas o baseline não inferiu seu item IT4; confira essas marcações manualmente.")
    return findings


def process_page(
    page: dict[str, Any],
    input_filename: str,
    preview_dir: Path,
    items: list[dict[str, Any]],
    warnings: list[str],
    preview_dpi: int,
    vision_dpi: int,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    spans: list[TextSpan] = page["spans"]
    width = page["width"]
    height = page["height"]
    page_number = page["pageNumber"]
    preview = render_page(input_filename, page_number, preview_dir / f"page-{page_number:03d}.png", preview_dpi)
    initial_sheet_type = classify_sheet(spans)
    # Plan symbols and labels are often tiny even in a vector PDF.  Render a
    # separate high-resolution source for OCR/CV/Muse while keeping the UI
    # preview at a reasonable size.
    needs_high_resolution = initial_sheet_type == "plan" or should_use_ocr(spans)
    analysis_preview = render_page(
        input_filename,
        page_number,
        preview_dir.parent / "analysis" / f"page-{page_number:03d}.png",
        vision_dpi,
    ) if needs_high_resolution else None
    ocr_source = analysis_preview or preview
    ocr = ocr_spans(ocr_source, page, warnings) if ocr_source and (initial_sheet_type == "plan" or should_use_ocr(spans)) else []
    analysis_spans = deduplicate_spans([*spans, *ocr])
    sheet_type = classify_sheet(analysis_spans)
    exclusions, legend_spans = make_exclusions(analysis_spans, width, height)
    text = text_for(analysis_spans)
    name = next((span.text for span in analysis_spans if "PAV" in normalize(span.text) or "BLOCO" in normalize(span.text)), f"Prancha {page['pageNumber']}")

    page_output = {
        "pageNumber": page["pageNumber"],
        "widthPt": width * 72 / 108,
        "heightPt": height * 72 / 108,
        "rotation": 0,
        "sheetType": sheet_type,
        "name": name,
        "text": text,
        # Serve the sharper source for plan review. The small preview remains
        # the fallback for sheets that do not need visual inspection.
        "previewPath": str(analysis_preview if sheet_type == "plan" and analysis_preview else preview) if preview else None,
        "ocrUsed": bool(ocr),
        "countRegion": bbox(0.02, 0.02, 0.96, 0.96) if sheet_type == "plan" else None,
        "excludedRegions": exclusions,
    }

    # Scope discovery uses vector text first and OCR only as a fallback, so a
    # scanned plan can still be associated with the IT4 catalog.
    legend_candidates = [span for span in analysis_spans if span in legend_spans or (span.left / width > 0.82 and span.top / height < 0.34 and len(normalize(span.text)) > 5)]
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
            warnings.append("OpenCV não disponível; a análise visual automática foi reduzida")
        return page_output, label_findings

    if analysis_preview is None:
        analysis_preview = render_page(
            input_filename,
            page_number,
            preview_dir.parent / "analysis" / f"page-{page_number:03d}.png",
            vision_dpi,
        )
    vision_root = preview_dir.parent / "vision" / f"page-{page_number:03d}"
    project_legend_path = make_project_legend_crop(
        analysis_preview,
        vision_root / "project-legend.png",
        page,
        [span for _, span in anchors],
    ) if analysis_preview else None
    if project_legend_path:
        page_output["projectLegendPath"] = str(project_legend_path)
    project_legend_items = make_project_legend_item_crops(
        analysis_preview,
        vision_root / "project-legend-items",
        page,
        anchors,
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
    image = cv2.imread(str(image_path), cv2.IMREAD_COLOR)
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
    )
    focus_tiles = make_focus_tiles(analysis_preview, vision_root / "focus", page_number, page, analysis_spans, exclusions) if analysis_preview else []
    # Candidate crops are the primary multimodal input. The older focused
    # crops remain a safe fallback for plans whose colour layer is too faint or
    # fragmented for connected-component discovery.
    vision_tiles = candidate_tiles or focus_tiles or (make_vision_tiles(analysis_preview, vision_root / "grid", page_number) if analysis_preview else [])
    if vision_tiles:
        page_output["visionTiles"] = vision_tiles
    if not anchors:
        warnings.append(f"Prancha {page['pageNumber']}: legenda não associada ao catálogo IT4")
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
    args = parser.parse_args()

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
        for page in parsed_pages:
            page_output, page_findings = process_page(page, input_filename, preview_dir, items, warnings, args.preview_dpi, args.vision_dpi)
            pages.append(page_output)
            findings.extend(page_findings)
            active_item_ids.update(page_output.get("activeItemIds", []))

    if not any(page.get("sheetType") == "plan" for page in pages):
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
