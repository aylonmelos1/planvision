"""Fast local visual vectors for comparing plan symbols to their own legend.

This is a deterministic HOG descriptor, not a learned CLIP-style embedding.
It keeps the first comparison local and light; the returned cosine values are
ranking signals for a later Jev decision, never calibrated probabilities.
"""

from __future__ import annotations

from typing import Any

try:
    import cv2  # type: ignore
    import numpy as np  # type: ignore
except Exception:  # pragma: no cover - optional runtime dependency
    cv2 = None
    np = None


METHOD = "numpy-hog-cosine-v1"
_VECTOR_SIZE = 64


def _hog_vector(image: Any) -> Any | None:
    """Build an unsigned HOG descriptor without relying on OpenCV contrib APIs."""
    if np is None or image is None or getattr(image, "size", 0) == 0:
        return None

    values = image.astype(np.float32) / 255.0
    gradient_y, gradient_x = np.gradient(values)
    magnitude = np.hypot(gradient_x, gradient_y)
    bins = 9
    bin_position = np.mod(np.arctan2(gradient_y, gradient_x), np.pi) * (bins / np.pi)
    lower = np.floor(bin_position).astype(np.int32) % bins
    upper = (lower + 1) % bins
    upper_weight = bin_position - np.floor(bin_position)
    cell_size = 8
    cell_count = _VECTOR_SIZE // cell_size
    cell_histograms = np.zeros((cell_count, cell_count, bins), dtype=np.float32)
    rows, columns = np.indices(values.shape)
    cell_rows = rows // cell_size
    cell_columns = columns // cell_size
    np.add.at(cell_histograms, (cell_rows, cell_columns, lower), magnitude * (1.0 - upper_weight))
    np.add.at(cell_histograms, (cell_rows, cell_columns, upper), magnitude * upper_weight)

    # L2-Hys normalization over 2x2 cell blocks, with an 8-pixel stride.
    descriptors = []
    for row in range(cell_count - 1):
        for column in range(cell_count - 1):
            block = cell_histograms[row:row + 2, column:column + 2].reshape(-1).copy()
            block /= np.sqrt(float(np.dot(block, block)) + 1e-6)
            block = np.minimum(block, 0.2)
            block /= np.sqrt(float(np.dot(block, block)) + 1e-6)
            descriptors.append(block)
    return np.concatenate(descriptors).astype(np.float32) if descriptors else None


def _vector(mask: Any) -> Any | None:
    if cv2 is None or np is None or mask is None or getattr(mask, "size", 0) == 0:
        return None
    binary = np.where(mask > 0, 255, 0).astype(np.uint8)
    points = cv2.findNonZero(binary)
    if points is None:
        return None
    x, y, width, height = cv2.boundingRect(points)
    if width < 2 or height < 2:
        return None
    binary = binary[y:y + height, x:x + width]

    # Preserve the icon's proportions and center it on a fixed white canvas.
    # This makes the descriptor less sensitive to raster DPI and crop size.
    inset = 7
    available = _VECTOR_SIZE - inset * 2
    scale = min(available / width, available / height)
    resized_width = max(1, min(available, int(round(width * scale))))
    resized_height = max(1, min(available, int(round(height * scale))))
    resized = cv2.resize(binary, (resized_width, resized_height), interpolation=cv2.INTER_NEAREST)
    canvas = np.zeros((_VECTOR_SIZE, _VECTOR_SIZE), dtype=np.uint8)
    left = (_VECTOR_SIZE - resized_width) // 2
    top = (_VECTOR_SIZE - resized_height) // 2
    canvas[top:top + resized_height, left:left + resized_width] = resized

    vector = _hog_vector(canvas)
    if vector is None:
        return None
    length = float(np.linalg.norm(vector))
    return vector / length if length > 0 else None


def _legend_vector(mask: Any, image_width: int, image_height: int, page: dict[str, Any], span: Any) -> Any | None:
    """Take only the icon area immediately left of its matched legend text."""
    page_width = max(1.0, float(page.get("width", 1)))
    page_height = max(1.0, float(page.get("height", 1)))
    scale_x = image_width / page_width
    scale_y = image_height / page_height
    text_height = max(5.0, float(span.height))

    # The IT4 crosswalk has already matched this text row to a catalog item.
    # A narrow strip to its left captures the project's icon while excluding
    # the descriptive legend text from the image vector.
    right_pt = max(0.0, float(span.left) - max(4.0, text_height * 0.35))
    left_pt = max(0.0, right_pt - max(75.0, text_height * 6.0))
    top_pt = max(0.0, float(span.top) - text_height * 0.75)
    bottom_pt = min(page_height, float(span.bottom) + text_height * 0.75)
    left = max(0, min(image_width, int(round(left_pt * scale_x))))
    right = max(0, min(image_width, int(round(right_pt * scale_x))))
    top = max(0, min(image_height, int(round(top_pt * scale_y))))
    bottom = max(0, min(image_height, int(round(bottom_pt * scale_y))))
    if right <= left or bottom <= top:
        return None
    return _vector(mask[top:bottom, left:right])


def _candidate_vectors(mask: Any, image_width: int, image_height: int, tile: dict[str, Any]) -> list[Any]:
    if tile.get("candidateKind") == "line_area":
        return []
    box = tile.get("candidateBbox") or {}
    x = float(box.get("x", tile.get("x", 0)))
    y = float(box.get("y", tile.get("y", 0)))
    width = float(box.get("width", tile.get("width", 0)))
    height = float(box.get("height", tile.get("height", 0)))
    center_x = (x + width / 2.0) * image_width
    center_y = (y + height / 2.0) * image_height
    box_size = max(width * image_width, height * image_height, 1.0)
    radius = max(28.0, min(110.0, box_size * 2.1))
    left = max(0, int(round(center_x - radius)))
    right = min(image_width, int(round(center_x + radius)))
    top = max(0, int(round(center_y - radius)))
    bottom = min(image_height, int(round(center_y + radius)))
    if right <= left or bottom <= top:
        return []
    patch = mask[top:bottom, left:right]
    return [vector for turns in range(4) if (vector := _vector(np.rot90(patch, turns).copy())) is not None]


def _cosine(left: Any, right: Any) -> float:
    return float(np.clip(np.dot(left, right), -1.0, 1.0))


def attach_visual_matches(
    image: Any,
    signal_mask: Any,
    page: dict[str, Any],
    anchors: list[tuple[dict[str, Any], Any]],
    tiles: list[dict[str, Any]],
    top_k: int = 3,
) -> None:
    """Attach ranked image-vector matches to candidates; never auto-classify."""
    if cv2 is None or np is None or image is None or signal_mask is None or not anchors or not tiles:
        return
    image_height, image_width = image.shape[:2]
    reference_vectors: dict[str, tuple[Any, str]] = {}
    for item, span in anchors:
        item_id = str(item.get("id", "")).strip()
        if not item_id or item_id in reference_vectors:
            continue
        vector = _legend_vector(signal_mask, image_width, image_height, page, span)
        if vector is not None:
            reference_vectors[item_id] = (vector, str(getattr(span, "text", "")).strip())
    if not reference_vectors:
        return

    for tile in tiles:
        candidate_vectors = _candidate_vectors(signal_mask, image_width, image_height, tile)
        if not candidate_vectors:
            continue
        ranked = []
        for item_id, (reference, legend_text) in reference_vectors.items():
            similarity = max(_cosine(candidate, reference) for candidate in candidate_vectors)
            ranked.append({"itemId": item_id, "similarity": round(similarity, 5), "legendText": legend_text})
        ranked.sort(key=lambda match: (-match["similarity"], match["itemId"]))
        tile["visualEmbeddingMethod"] = METHOD
        tile["visualScoreType"] = "cosine_similarity_uncalibrated"
        tile["visualMatches"] = ranked[:max(1, top_k)]
        if len(ranked) > 1:
            tile["visualMatchMargin"] = round(ranked[0]["similarity"] - ranked[1]["similarity"], 5)
