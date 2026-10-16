"""Trilha vetorial guiada pela legenda (detector determinístico do PlanVision).

Em vez de olhar cada desenho isolado com heurísticas genéricas, esta trilha usa
a legenda da própria prancha como catálogo de símbolos e procura cada símbolo
na área contável usando a geometria vetorial do PDF (PyMuPDF). Não usa rede
nem LLM; o resultado depende só do PDF.

Etapas (todas no sistema de coordenadas *exibido*, rotação aplicada, em pt):

1. Leitura: cada caminho vira uma primitiva com polilinhas (Béziers
   achatadas), preenchimento/traço, cor, camada (OCG) e bbox; um rasterizador
   próprio (OpenCV) desenha qualquer conjunto de primitivas sob qualquer afim.
2. Regiões: a folha é rasterizada em baixa resolução, dilatada e dividida em
   blocos (componentes conexos) classificados por palavras-chave: legenda,
   carimbo, tabela, detalhe, notas; a faixa fora da moldura também é excluída.
3. Tipo de folha: carimbo ("ISOMÉTRICO", "DETALHES", "CORTE/FACHADA") e
   geometria (traço a 30°/150°) separam plantas de isométricos/detalhes.
4. Legenda: linhas de texto da legenda + símbolo vetorial à esquerda de cada
   uma; linhas só com traço horizontal viram "linetype" (tubulação).
5. Casamento: âncoras distintivas de cada símbolo, escala pela âncora,
   verificação por chamfer em 8 variantes diedrais (rotação de 90° + espelho),
   com canal de preenchimento e teste por peça.
6. Códigos vermelhos (E5, S1, HID-19...) com balão; rótulos soltos são
   anexados ao símbolo/cluster vizinho (sem dupla contagem), e o prefixo do
   rótulo desempata símbolos quase idênticos.
7. Clusters repetidos em camadas de segurança sem par na legenda saem como
   "layer-cluster" (nada some em silêncio).

Ponto de entrada: ``prepare_page`` (barato: regiões, legenda, tipo de folha)
seguido de ``run_matching`` (caro). ``analysis_json`` converte para o
contrato ``planvision.vector-detections.v0`` (caixas normalizadas 0–1).
"""

from __future__ import annotations

import re
import time
import unicodedata
from collections import Counter
from dataclasses import dataclass, field
from typing import Any, Callable

import cv2
import numpy as np

try:
    import pymupdf  # type: ignore
except Exception:  # pragma: no cover - PyMuPDF antigo expunha `fitz`
    import fitz as pymupdf  # type: ignore

SCHEMA = "planvision.vector-detections.v0"
BEZIER_STEPS = 8


# =============================================================================
# Geometria: primitivas, texto, índice espacial, rasterização
# =============================================================================

@dataclass
class Prim:
    idx: int
    polys: list[np.ndarray]          # cada uma Nx2 (pontos exibidos)
    closed: list[bool]
    fill: bool
    stroke: bool
    color: tuple | None              # cor do traço (rgb 0..1)
    fill_color: tuple | None
    layer: str
    bbox: np.ndarray                 # x0,y0,x1,y1
    n_line: int = 0
    n_curve: int = 0
    n_quad: int = 0
    _length: float | None = None

    @property
    def w(self) -> float:
        return float(self.bbox[2] - self.bbox[0])

    @property
    def h(self) -> float:
        return float(self.bbox[3] - self.bbox[1])

    @property
    def cx(self) -> float:
        return float(self.bbox[0] + self.bbox[2]) / 2

    @property
    def cy(self) -> float:
        return float(self.bbox[1] + self.bbox[3]) / 2

    @property
    def main_color(self) -> tuple | None:
        return self.fill_color if self.fill and self.fill_color else self.color

    @property
    def length(self) -> float:
        """Comprimento total do traço (pt); para áreas cheias, inclui o contorno."""
        if self._length is None:
            total = 0.0
            for poly, closed in zip(self.polys, self.closed):
                points = np.vstack([poly, poly[:1]]) if closed else poly
                total += float(np.hypot(*np.diff(points, axis=0).T).sum())
            self._length = max(total, 1e-3)
        return self._length

    @property
    def is_single_line(self) -> bool:
        return self.n_curve == 0 and self.n_quad == 0 and self.n_line <= 1


@dataclass
class TextLine:
    text: str
    bbox: np.ndarray       # exibido
    color: int             # sRGB int do primeiro span não vazio
    size: float
    horizontal: bool       # horizontal na página exibida
    spans: list = field(default_factory=list)  # (text, bbox, color)


def _bezier(p0, p1, p2, p3, n=BEZIER_STEPS):
    t = np.linspace(0.0, 1.0, n + 1)[:, None]
    return ((1 - t) ** 3) * p0 + 3 * ((1 - t) ** 2) * t * p1 + 3 * (1 - t) * t * t * p2 + t ** 3 * p3


def _pt(point, m) -> np.ndarray:
    x, y = point.x, point.y
    return np.array([m.a * x + m.c * y + m.e, m.b * x + m.d * y + m.f], dtype=np.float64)


def load_prims(page: Any) -> tuple[list[Prim], int]:
    """Primitivas vetoriais da página (coordenadas exibidas) e nº bruto de caminhos."""
    m = page.rotation_matrix
    prims: list[Prim] = []
    drawings = page.get_drawings()
    for drawing in drawings:
        polys: list[np.ndarray] = []
        closed: list[bool] = []
        current: list[np.ndarray] = []
        n_line = n_curve = n_quad = 0

        def flush(close: bool = False) -> None:
            nonlocal current
            if len(current) >= 2:
                polys.append(np.vstack(current))
                closed.append(close)
            current = []

        for item in drawing["items"]:
            kind = item[0]
            if kind == "l":
                n_line += 1
                start, end = _pt(item[1], m), _pt(item[2], m)
                if current and np.abs(current[-1][-1] - start).max() < 1e-3:
                    current.append(end[None])
                else:
                    flush()
                    current = [start[None], end[None]]
            elif kind == "c":
                n_curve += 1
                segment = _bezier(*[_pt(item[index], m) for index in range(1, 5)])
                if current and np.abs(current[-1][-1] - segment[0]).max() < 1e-3:
                    current.append(segment[1:])
                else:
                    flush()
                    current = [segment]
            elif kind in ("re", "qu"):
                n_quad += 1
                flush()
                if kind == "re":
                    rect = item[1]
                    corners = [rect.tl, rect.tr, rect.br, rect.bl]
                else:
                    quad = item[1]
                    corners = [quad.ul, quad.ur, quad.lr, quad.ll]
                polys.append(np.vstack([_pt(point, m) for point in corners]))
                closed.append(True)
        flush(bool(drawing.get("closePath")))
        if not polys:
            continue
        points = np.vstack(polys)
        box = np.array([points[:, 0].min(), points[:, 1].min(), points[:, 0].max(), points[:, 1].max()])
        kind = drawing.get("type") or "s"
        prims.append(Prim(
            idx=len(prims), polys=polys, closed=closed,
            fill="f" in kind and drawing.get("fill") is not None,
            stroke="s" in kind and drawing.get("color") is not None,
            color=tuple(drawing["color"]) if drawing.get("color") else None,
            fill_color=tuple(drawing["fill"]) if drawing.get("fill") else None,
            layer=drawing.get("layer") or "",
            bbox=box, n_line=n_line, n_curve=n_curve, n_quad=n_quad,
        ))
    return prims, len(drawings)


def load_text_lines(page: Any) -> list[TextLine]:
    m = page.rotation_matrix
    out: list[TextLine] = []
    for block in page.get_text("dict")["blocks"]:
        for line in block.get("lines", []):
            spans = [span for span in line["spans"] if span["text"].strip()]
            if not spans:
                continue
            rect = pymupdf.Rect()
            span_data = []
            for span in spans:
                span_rect = pymupdf.Rect(span["bbox"]) * m
                rect |= span_rect
                span_data.append((span["text"], np.array([span_rect.x0, span_rect.y0, span_rect.x1, span_rect.y1]), span["color"]))
            dx, dy = line["dir"]
            # direção exibida = dir × parte linear da matriz de rotação
            shown_dx = dx * m.a + dy * m.c
            shown_dy = dx * m.b + dy * m.d
            out.append(TextLine(
                text="".join(span["text"] for span in spans).strip(),
                bbox=np.array([rect.x0, rect.y0, rect.x1, rect.y1]),
                color=spans[0]["color"],
                size=float(np.median([span["size"] for span in spans])),
                horizontal=abs(shown_dx) > 0.9 and abs(shown_dy) < 0.3,
                spans=span_data,
            ))
    return out


def is_reddish(color: tuple | None) -> bool:
    if not color:
        return False
    red, green, blue = color[:3]
    return red > 0.55 and green < 0.45 and blue < 0.45


def is_chromatic(color: tuple | None) -> bool:
    if not color:
        return False
    return max(color[:3]) - min(color[:3]) > 0.25


def saturated(color: tuple | None) -> bool:
    if not color:
        return False
    return max(color[:3]) - min(color[:3]) >= 0.35 and min(color[:3]) <= 0.5


class GridIndex:
    """Índice espacial simples (grade) para bboxes de primitivas."""

    def __init__(self, prims: list[Prim], cell: float = 40.0):
        self.cell = cell
        self.prims = prims
        self.grid: dict[tuple, list[int]] = {}
        for prim in prims:
            x0, y0, x1, y1 = (prim.bbox / cell).astype(int)
            if (x1 - x0 + 1) * (y1 - y0 + 1) > 400:   # linhas enormes ficam à parte
                self.grid.setdefault(("big", 0), []).append(prim.idx)
                continue
            for gx in range(x0, x1 + 1):
                for gy in range(y0, y1 + 1):
                    self.grid.setdefault((gx, gy), []).append(prim.idx)

    def query(self, box) -> list[int]:
        x0, y0, x1, y1 = box
        cell = self.cell
        found: set[int] = set()
        for gx in range(int(x0 // cell), int(x1 // cell) + 1):
            for gy in range(int(y0 // cell), int(y1 // cell) + 1):
                found.update(self.grid.get((gx, gy), ()))
        found.update(self.grid.get(("big", 0), ()))
        result = []
        for index in sorted(found):
            box_i = self.prims[index].bbox
            if box_i[0] <= x1 and box_i[2] >= x0 and box_i[1] <= y1 and box_i[3] >= y0:
                result.append(index)
        return result


def mode(values):
    """Valor mais frequente com desempate determinístico (independe de hash)."""
    if not values:
        return None
    counts: dict = {}
    for value in values:
        counts[value] = counts.get(value, 0) + 1
    return sorted(counts.items(), key=lambda pair: (-pair[1], str(pair[0])))[0][0]


def box_union(boxes) -> np.ndarray:
    array = np.asarray(boxes, dtype=float).reshape(-1, 4)
    return np.array([array[:, 0].min(), array[:, 1].min(), array[:, 2].max(), array[:, 3].max()])


def box_inside(inner, outer, tol: float = 0.0) -> bool:
    return (inner[0] >= outer[0] - tol and inner[1] >= outer[1] - tol
            and inner[2] <= outer[2] + tol and inner[3] <= outer[3] + tol)


def box_overlap_frac(a, b) -> float:
    """Fração da área de ``a`` coberta por ``b``."""
    ix = max(0.0, min(a[2], b[2]) - max(a[0], b[0]))
    iy = max(0.0, min(a[3], b[3]) - max(a[1], b[1]))
    return ix * iy / max(1e-9, (a[2] - a[0]) * (a[3] - a[1]))


def box_overlap_min(a, b) -> float:
    """Interseção dividida pela área da MENOR caixa (uma contida na outra → 1)."""
    ix = max(0.0, min(a[2], b[2]) - max(a[0], b[0]))
    iy = max(0.0, min(a[3], b[3]) - max(a[1], b[1]))
    smaller = min((a[2] - a[0]) * (a[3] - a[1]), (b[2] - b[0]) * (b[3] - b[1]))
    return ix * iy / max(smaller, 1e-9)


def box_iou(a, b) -> float:
    ix = max(0.0, min(a[2], b[2]) - max(a[0], b[0]))
    iy = max(0.0, min(a[3], b[3]) - max(a[1], b[1]))
    inter = ix * iy
    union = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / max(union, 1e-9)


def box_distance(box, x: float, y: float) -> float:
    """Distância (Chebyshev) de um ponto à caixa; 0 dentro dela."""
    return max(box[0] - x, x - box[2], box[1] - y, y - box[3], 0.0)


def rasterize(prims: list[Prim], affine: np.ndarray, size: tuple[int, int],
              thickness: int = 1, fill_only: bool = False) -> np.ndarray:
    """Rasteriza primitivas num canvas uint8 (255 = tinta); ``affine`` 2×3 pt→px."""
    height, width = size
    image = np.zeros((height, width), np.uint8)
    shift = 4
    factor = float(1 << shift)
    linear = affine[:, :2]
    offset = affine[:, 2]
    for prim in prims:
        points = [((poly @ linear.T + offset) * factor).round().astype(np.int32) for poly in prim.polys]
        if prim.fill:
            cv2.fillPoly(image, points, 255, lineType=cv2.LINE_8, shift=shift)
        if not fill_only and (prim.stroke or not prim.fill):
            for poly, closed in zip(points, prim.closed):
                cv2.polylines(image, [poly], closed, 255, thickness, lineType=cv2.LINE_8, shift=shift)
    return image


def norm(value: str) -> str:
    value = unicodedata.normalize("NFKD", value)
    value = "".join(char for char in value if not unicodedata.combining(char))
    return re.sub(r"\s+", " ", value.upper()).strip()


# =============================================================================
# Regiões da folha: legenda, carimbo, detalhes, tabelas, notas, moldura
# =============================================================================

REGION_SCALE = 0.5   # px por ponto na máscara de ocupação
DILATE_PT = 7.0      # distância (pt) que ainda conecta elementos do mesmo bloco

DETAIL_PREFIX = ("DETALHE", "ISOMETRIC", "ISOMETRIA", "ESQUEMA", "VISTA", "CORTE",
                 "ELEVACAO", "FACHADA", "PERSPECTIVA", "PLANTA DE SITUACAO", "SITUACAO",
                 "LOCALIZACAO", "QUADRO")
TITLE_KEYS = ("ESCALA", "FOLHA", "PRANCHA", "PROPRIETARIO", "RESPONSAVEL", "ENDERECO",
              "PROJETO", "DATA", "CREA", "CAU", "AUTOR", "DESENHO", "CONTEUDO", "REVISAO",
              "ASSINATURA", "OBRA")
TABLE_HEADERS = ("CODIGO", "DESCRICAO", "SIMBOLO", "QUANTIDADE", "QUANT", "ITEM", "TIPO")
ROOM_WORDS = ("QUARTO", "SALA", "WC", "BANHEIRO", "COZINHA", "KITCHEN", "VARANDA", "HALL",
              "CIRCULACAO", "ESTAR", "DORMITORIO", "SUITE", "GARAGEM", "RECEPCAO", "DEPOSITO",
              "LAVANDERIA", "JARDIM", "ESTACIONAMENTO", "CORREDOR", "LOJA", "ESCRITORIO")


@dataclass
class Block:
    bid: int
    bbox: np.ndarray
    n_prims: int = 0
    n_text: int = 0
    kind: str = "plan"          # plan | legend | title | detail | table | notes
    reason: str = ""
    texts: list[TextLine] = field(default_factory=list)


@dataclass
class Regions:
    page_w: float
    page_h: float
    blocks: list[Block]
    legend: np.ndarray | None
    legend_blocks: list[Block]
    excluded: list[np.ndarray]
    frame: np.ndarray | None = None

    def is_excluded(self, box, frac: float = 0.5) -> bool:
        return any(box_overlap_frac(box, region) >= frac for region in self.excluded)

    def point_excluded(self, x: float, y: float) -> bool:
        return any(region[0] <= x <= region[2] and region[1] <= y <= region[3] for region in self.excluded)


def _frame_like(prim: Prim, page_w: float, page_h: float) -> bool:
    # moldura, grade da folha e linhas muito longas não definem blocos
    if prim.w > 0.6 * page_w and prim.h > 0.6 * page_h:
        return True
    return prim.n_curve == 0 and len(prim.polys) == 1 and len(prim.polys[0]) == 2 and max(prim.w, prim.h) > 900


def find_blocks(prims: list[Prim], lines: list[TextLine], page_w: float, page_h: float) -> list[Block]:
    width, height = int(page_w * REGION_SCALE) + 2, int(page_h * REGION_SCALE) + 2
    affine = np.array([[REGION_SCALE, 0, 0], [0, REGION_SCALE, 0]], float)
    keep = [prim for prim in prims if not _frame_like(prim, page_w, page_h)]
    mask = rasterize(keep, affine, (height, width))
    for line in lines:
        x0, y0, x1, y1 = (line.bbox * REGION_SCALE).astype(int)
        cv2.rectangle(mask, (x0, y0), (x1, y1), 255, -1)
    radius = int(round(DILATE_PT * REGION_SCALE))
    kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (2 * radius + 1, 2 * radius + 1))
    count, labels, stats, _ = cv2.connectedComponentsWithStats(cv2.dilate(mask, kernel), connectivity=8)
    blocks = []
    for index in range(1, count):
        x, y, w, h, _ = stats[index]
        box = np.array([x + radius, y + radius, x + w - radius, y + h - radius], float) / REGION_SCALE
        blocks.append(Block(bid=len(blocks), bbox=box))

    def owner(cx: float, cy: float) -> int:
        xi, yi = int(cx * REGION_SCALE), int(cy * REGION_SCALE)
        if 0 <= yi < height and 0 <= xi < width:
            return int(labels[yi, xi]) - 1
        return -1

    for prim in keep:
        index = owner(prim.cx, prim.cy)
        if index >= 0:
            blocks[index].n_prims += 1
    for line in lines:
        index = owner((line.bbox[0] + line.bbox[2]) / 2, (line.bbox[1] + line.bbox[3]) / 2)
        if index >= 0:
            blocks[index].n_text += 1
            blocks[index].texts.append(line)
    return blocks


def _detail_sheet(normalized: list[str]) -> bool:
    titles = sum(text.startswith(DETAIL_PREFIX) for text in normalized)
    rooms = sum(any(re.match(rf"{word}\b", text) for word in ROOM_WORDS) for text in normalized)
    return titles >= 3 and rooms <= titles // 3


def classify_blocks(blocks: list[Block], lines: list[TextLine], page_w: float, page_h: float) -> Regions:
    page_area = page_w * page_h
    legend_line = None
    for line in lines:
        if re.fullmatch(r"LEGENDAS?:?", norm(line.text)):
            if legend_line is None or line.size > legend_line.size:
                legend_line = line

    def area(block: Block) -> float:
        return float((block.bbox[2] - block.bbox[0]) * (block.bbox[3] - block.bbox[1]))

    for block in blocks:
        normalized = [norm(line.text) for line in block.texts]
        small = area(block) < 0.2 * page_area
        title_hits = {key for key in TITLE_KEYS for text in normalized if re.search(rf"\b{key}\b", text)}
        headers = {key for key in TABLE_HEADERS for text in normalized if text.rstrip(":") == key}
        if legend_line is not None and box_inside(legend_line.bbox, block.bbox, 2):
            block.kind, block.reason = "legend", "contém LEGENDA"
        elif len(title_hits) >= 3 and small:
            block.kind, block.reason = "title", "carimbo: " + ",".join(sorted(title_hits))
        elif len(headers) >= 2 and small:
            block.kind, block.reason = "table", "cabeçalho: " + ",".join(sorted(headers))
        elif small and any(text.startswith(DETAIL_PREFIX) for text in normalized):
            block.kind, block.reason = "detail", "título de detalhe"
        elif not small and _detail_sheet(normalized):
            block.kind, block.reason = "detail", "bloco grande só de detalhes (vários títulos, sem ambientes)"
        elif small and any(re.match(r"(NOTAS?|OBS|OBSERVAC)", text) for text in normalized):
            block.kind, block.reason = "notes", "notas"
        elif block.n_text >= 6 and block.n_prims < 1.5 * block.n_text and small:
            block.kind, block.reason = "notes", "bloco dominado por texto"
        elif area(block) < 0.05 * page_area and sum(len(text) >= 40 for text in normalized) >= 3:
            block.kind, block.reason = "notes", "frases longas (texto corrido)"

    # título de detalhe isolado (bloco só de texto): marca o bloco vizinho
    for block in blocks:
        if block.kind != "detail" or block.n_prims > 3 * max(1, block.n_text):
            continue
        for other in blocks:
            if other is block or other.kind != "plan" or area(other) > 0.2 * page_area:
                continue
            overlap = min(other.bbox[2], block.bbox[2]) - max(other.bbox[0], block.bbox[0])
            gap = max(block.bbox[1] - other.bbox[3], other.bbox[1] - block.bbox[3])
            if overlap > 0.3 * (block.bbox[2] - block.bbox[0]) and -1 < gap < 40:
                other.kind, other.reason = "detail", f"vizinho do título #{block.bid}"

    # legenda: cresce agregando blocos pequenos vizinhos
    legend_blocks = [block for block in blocks if block.kind == "legend"]
    legend = None
    if legend_blocks:
        legend = legend_blocks[0].bbox.copy()
        changed = True
        while changed:
            changed = False
            for block in blocks:
                if block.kind != "plan" or area(block) > 0.05 * page_area:
                    continue
                gx = max(block.bbox[0] - legend[2], legend[0] - block.bbox[2], 0)
                gy = max(block.bbox[1] - legend[3], legend[1] - block.bbox[3], 0)
                if gx < 25 and gy < 25 and (block.bbox[2] - block.bbox[0]) < 1.5 * (legend[2] - legend[0]) + 50:
                    block.kind, block.reason = "legend", "agregado à legenda"
                    legend_blocks.append(block)
                    legend = np.array([min(legend[0], block.bbox[0]), min(legend[1], block.bbox[1]),
                                       max(legend[2], block.bbox[2]), max(legend[3], block.bbox[3])])
                    changed = True
    excluded = [block.bbox.copy() for block in blocks if block.kind != "plan"]
    if legend is not None:
        excluded.append(legend.copy())
    return Regions(page_w, page_h, blocks, legend, legend_blocks, excluded)


def inner_frame(prims: list[Prim], page_w: float, page_h: float) -> np.ndarray | None:
    """Moldura interna: retângulo grande ou as linhas longas mais internas."""
    best = None
    for prim in prims:
        if prim.w > 0.6 * page_w and prim.h > 0.6 * page_h:
            if best is None or prim.w * prim.h < (best[2] - best[0]) * (best[3] - best[1]):
                best = prim.bbox.copy()
    xs_left, xs_right, ys_top, ys_bottom = [], [], [], []
    for prim in prims:
        if prim.n_curve or prim.n_quad:
            continue
        if prim.w < 0.5 and prim.h > 0.6 * page_h:
            if prim.cx < 0.2 * page_w:
                xs_left.append(prim.cx)
            elif prim.cx > 0.8 * page_w:
                xs_right.append(prim.cx)
        elif prim.h < 0.5 and prim.w > 0.6 * page_w:
            if prim.cy < 0.2 * page_h:
                ys_top.append(prim.cy)
            elif prim.cy > 0.8 * page_h:
                ys_bottom.append(prim.cy)
    frame = best.copy() if best is not None else np.array([0.0, 0.0, page_w, page_h])
    if xs_left:
        frame[0] = max(frame[0], max(xs_left))
    if xs_right:
        frame[2] = min(frame[2], min(xs_right))
    if ys_top:
        frame[1] = max(frame[1], max(ys_top))
    if ys_bottom:
        frame[3] = min(frame[3], min(ys_bottom))
    if (frame[2] - frame[0]) * (frame[3] - frame[1]) >= 0.999 * page_w * page_h:
        return None
    return frame


def detect_regions(prims: list[Prim], lines: list[TextLine], page_w: float, page_h: float) -> Regions:
    regions = classify_blocks(find_blocks(prims, lines, page_w, page_h), lines, page_w, page_h)
    frame = inner_frame(prims, page_w, page_h)
    if frame is not None:
        margin = 3.0   # marcas de zona encostam na moldura por dentro
        x0, y0, x1, y1 = frame[0] + margin, frame[1] + margin, frame[2] - margin, frame[3] - margin
        regions.excluded += [np.array([0, 0, page_w, y0]), np.array([0, y1, page_w, page_h]),
                             np.array([0, 0, x0, page_h]), np.array([x1, 0, page_w, page_h])]
        regions.frame = frame
    return regions


# =============================================================================
# Tipo de folha (isométrico / detalhe / planta)
# =============================================================================

ISOMETRIC_TITLE_RE = re.compile(r"ISOMETRIC|ISOMETRIA|PERSPECTIVA|ESQUEMA VERTICAL")
DETAIL_TITLE_RE = re.compile(r"\b(DETALHES?|VISTAS?|FACHADAS?|CORTES?|ELEVAC\w*)\b")
PLAN_TITLE_RE = re.compile(
    r"\b(PL\.? ?BAIXA|PLANTAS?|PAVIMENTOS?|PAV\.?|TERREO|IMPLANTACAO|COBERTURA|SITUACAO|"
    r"LOCALIZACAO|LAYOUT|SUBSOLO|MEZANINO|ANDAR)\b")
ISOMETRIC_SHARE_MIN = 0.08


def isometric_share(prims: list[Prim], regions: Regions | None = None) -> float:
    """Fração do comprimento de traço reto a 30°/150° (eixos isométricos) na
    área contável (fora das regiões excluídas)."""
    total = 0.0
    isometric = 0.0
    for prim in prims:
        if regions is not None and regions.point_excluded(prim.cx, prim.cy):
            continue
        for poly in prim.polys:
            deltas = np.diff(poly, axis=0)
            lengths = np.hypot(deltas[:, 0], deltas[:, 1])
            mask = lengths > 1.0
            if not mask.any():
                continue
            angles = np.degrees(np.arctan2(deltas[mask, 1], deltas[mask, 0])) % 180
            segment_lengths = lengths[mask]
            total += float(segment_lengths.sum())
            isometric += float(segment_lengths[(np.abs(angles - 30) < 2.5) | (np.abs(angles - 150) < 2.5)].sum())
    return isometric / total if total > 0 else 0.0


def classify_vector_sheet(prims: list[Prim], regions: Regions) -> tuple[str, str]:
    """``plan`` | ``isometric`` | ``detail``, com o motivo (em português).

    O carimbo descreve o conteúdo da folha ("PPCI - ISOMÉTRICO HIDRANTES",
    "DETALHES / LEGENDAS", "CORTE/FACHADA"); a geometria isométrica (traço a
    30°/150°) cobre isométricos sem carimbo legível. Um detalhe isométrico
    dentro de uma planta fica numa região excluída e não conta para a fração.
    """
    title_text = " | ".join(norm(line.text) for block in regions.blocks if block.kind == "title" for line in block.texts)
    if ISOMETRIC_TITLE_RE.search(title_text):
        return "isometric", "carimbo indica isométrico/perspectiva"
    share = isometric_share(prims, regions)
    if share >= ISOMETRIC_SHARE_MIN:
        return "isometric", f"{share:.0%} do traço da área útil está a 30°/150° (eixos isométricos)"
    countable_text = [norm(line.text) for block in regions.blocks if block.kind == "plan" for line in block.texts]
    has_rooms = any(re.match(rf"{word}\b", text) for text in countable_text for word in ROOM_WORDS)
    if title_text and DETAIL_TITLE_RE.search(title_text) and not PLAN_TITLE_RE.search(title_text) and not has_rooms:
        return "detail", "carimbo indica detalhes/vistas/cortes, sem planta nem ambientes"
    countable = [block for block in regions.blocks if block.kind == "plan" and block.n_prims >= 50]
    countable_area = sum(float((block.bbox[2] - block.bbox[0]) * (block.bbox[3] - block.bbox[1])) for block in countable)
    if any(block.kind == "detail" for block in regions.blocks) and countable_area < 0.02 * regions.page_w * regions.page_h:
        return "detail", "sem área contável fora de detalhes"
    return "plan", "planta"


# =============================================================================
# Legenda: linhas (símbolo + texto) e códigos de tabela
# =============================================================================

CODE_RE = re.compile(r"^(?:[A-Z]{1,3}-\d{1,3}|[A-Z]{1,3}\d{1,3}[A-Z]?)$")
DASH_CHARS = "-–—"
SYMBOL_WINDOW = 70.0     # pt à esquerda do texto onde procuramos o símbolo
MAX_BAND_HALF = 9.0      # meia-altura máxima da faixa de uma linha
MAX_SYMBOL_DIM = 60.0


@dataclass
class LegendRow:
    legend_id: str
    text: str
    text_bbox: np.ndarray
    prims: list[Prim] = field(default_factory=list)
    bbox: np.ndarray | None = None      # símbolo + texto
    sym_bbox: np.ndarray | None = None  # só o símbolo
    layer: str | None = None
    code: str | None = None             # linhas vindas de tabela de códigos
    kind: str = "symbol"                # symbol | code | linetype (tubulação, não contável)
    description: str | None = None      # linhas de código: texto lido na tabela


@dataclass
class _TextRow:
    text: str
    bbox: np.ndarray
    starts_with_dash: bool


def _group_text_rows(lines: list[TextLine]) -> list[_TextRow]:
    """Junta linhas de texto na mesma altura (o "-" costuma vir separado)."""
    lines = sorted(lines, key=lambda line: (round((line.bbox[1] + line.bbox[3]) / 2), line.bbox[0]))
    used = [False] * len(lines)
    rows: list[_TextRow] = []
    for index, line in enumerate(lines):
        if used[index]:
            continue
        used[index] = True
        group = [line]
        changed = True
        while changed:
            changed = False
            group_box = box_union([member.bbox for member in group])
            group_height = group_box[3] - group_box[1]
            for other_index, other in enumerate(lines):
                if used[other_index]:
                    continue
                other_center = (other.bbox[1] + other.bbox[3]) / 2
                group_center = (group_box[1] + group_box[3]) / 2
                gap = max(other.bbox[0] - group_box[2], group_box[0] - other.bbox[2])
                if abs(other_center - group_center) < 0.45 * max(group_height, other.bbox[3] - other.bbox[1]) and gap < 14:
                    group.append(other)
                    used[other_index] = True
                    changed = True
        group.sort(key=lambda member: member.bbox[0])
        text = " ".join(member.text for member in group).strip()
        rows.append(_TextRow(text=text, bbox=box_union([member.bbox for member in group]), starts_with_dash=text[:1] in DASH_CHARS))
    return rows


def _clean_text(text: str) -> str:
    return text.lstrip(DASH_CHARS + " .:").strip()


def _touch(a, b, gap: float) -> bool:
    return not (a[0] > b[2] + gap or b[0] > a[2] + gap or a[1] > b[3] + gap or b[1] > a[3] + gap)


def contact_groups(prims: list[Prim], gap: float) -> list[list[Prim]]:
    count = len(prims)
    parent = list(range(count))

    def find(index: int) -> int:
        while parent[index] != index:
            parent[index] = parent[parent[index]]
            index = parent[index]
        return index

    order = sorted(range(count), key=lambda index: prims[index].bbox[0])
    for position in range(count):
        first = order[position]
        for next_position in range(position + 1, count):
            second = order[next_position]
            if prims[second].bbox[0] > prims[first].bbox[2] + gap:
                break
            if _touch(prims[first].bbox, prims[second].bbox, gap):
                parent[find(first)] = find(second)
    groups: dict[int, list[Prim]] = {}
    for index in range(count):
        groups.setdefault(find(index), []).append(prims[index])
    return list(groups.values())


def _main_group(prims: list[Prim]) -> list[Prim]:
    """Grupo encostado ao texto (mais à direita) + grupos a até 6 pt dele."""
    groups = contact_groups(prims, 4.0)
    groups.sort(key=lambda group: -box_union([prim.bbox for prim in group])[2])
    keep = list(groups[0])
    keep_box = box_union([prim.bbox for prim in keep])
    for group in groups[1:]:
        group_box = box_union([prim.bbox for prim in group])
        if keep_box[0] - group_box[2] < 6:
            keep += group
            keep_box = box_union([keep_box, group_box])
    return keep


def extract_legend(prims: list[Prim], lines: list[TextLine], regions: Regions) -> list[LegendRow]:
    if regions.legend is None:
        return []
    legend_box = regions.legend
    rows = _group_text_rows([line for line in lines if line.horizontal and box_inside(line.bbox, legend_box, 2)])
    descriptions = []
    for row in rows:
        clean = _clean_text(row.text)
        if sum(char.isalpha() for char in clean) < 2 or re.fullmatch(r"LEGENDAS?:?", norm(clean)):
            continue
        descriptions.append(row)
    legend_prims = [prim for prim in prims if box_inside(prim.bbox, legend_box, 2)
                    and prim.w < MAX_SYMBOL_DIM and prim.h < MAX_SYMBOL_DIM]
    # grupos por contato (um símbolo ou uma letra de título SHX); cada grupo
    # vai para a linha da mesma coluna com centro vertical mais próximo
    groups = contact_groups(legend_prims, 0.8)
    descriptions.sort(key=lambda row: (row.bbox[1], row.bbox[0]))
    assigned: dict[int, list[list[Prim]]] = {index: [] for index in range(len(descriptions))}
    half_bands = []
    for row in descriptions:
        center = (row.bbox[1] + row.bbox[3]) / 2
        half = MAX_BAND_HALF
        for other in descriptions:
            other_center = (other.bbox[1] + other.bbox[3]) / 2
            if other is not row and abs(other.bbox[0] - row.bbox[0]) <= 40 and abs(other_center - center) > 1e-3:
                half = min(half, abs(other_center - center) / 2)
        half_bands.append(half)
    for group in groups:
        group_box = box_union([prim.bbox for prim in group])
        group_cx, group_cy = (group_box[0] + group_box[2]) / 2, (group_box[1] + group_box[3]) / 2
        best, best_distance = None, None
        for index, row in enumerate(descriptions):
            text_x = row.bbox[0]
            row_center = (row.bbox[1] + row.bbox[3]) / 2
            window_left = text_x - SYMBOL_WINDOW
            for other in descriptions:   # não invadir o texto de outra coluna
                if other.bbox[2] < text_x - 1 and abs((other.bbox[1] + other.bbox[3]) / 2 - row_center) < 8:
                    window_left = max(window_left, other.bbox[2] + 1)
            if not (window_left <= group_cx and group_box[2] < text_x + 0.5):
                continue
            # traço vetorial ("-") imediatamente antes do texto não é símbolo
            if (not row.starts_with_dash and len(group) == 1 and group[0].is_single_line
                    and group[0].h < 0.5 and group[0].w < 8 and text_x - group_box[2] < 10):
                continue
            half = half_bands[index]
            if group_box[3] < row_center - half or group_box[1] > row_center + half:
                continue
            distance = abs(group_cy - row_center)
            if distance <= MAX_BAND_HALF + 3 and (best_distance is None or distance < best_distance):
                best, best_distance = index, distance
        if best is not None:
            assigned[best].append(group)

    out: list[LegendRow] = []
    for index, row in enumerate(descriptions):
        if not assigned[index]:
            continue
        symbol = _main_group([prim for group in assigned[index] for prim in group])
        symbol_box = box_union([prim.bbox for prim in symbol])
        width, height = symbol_box[2] - symbol_box[0], symbol_box[3] - symbol_box[1]
        if width < 1.0:
            continue   # traço vertical solto (borda de tabela) não é símbolo
        linetype = (all(prim.n_curve == 0 and not prim.fill for prim in symbol)
                    and max(width, height) >= 5 * max(min(width, height), 0.3) and min(width, height) < 2.0)
        out.append(LegendRow(
            legend_id="", text=_clean_text(row.text), text_bbox=row.bbox, prims=symbol,
            sym_bbox=symbol_box, bbox=box_union([symbol_box, row.bbox]),
            layer=mode([prim.layer for prim in symbol if prim.layer]),
            kind="linetype" if linetype else "symbol",
        ))
    # ordena por coluna (x do texto agrupado com tolerância) e depois por y
    xs = sorted(row.text_bbox[0] for row in out)
    column_starts = [x for index, x in enumerate(xs) if index == 0 or x - xs[index - 1] > 40]

    def column(row: LegendRow) -> int:
        return max(index for index, x in enumerate(column_starts) if x <= row.text_bbox[0] + 1e-6)

    out.sort(key=lambda row: (column(row), row.text_bbox[1]))
    for index, row in enumerate(out, 1):
        row.legend_id = f"L{index}"
    return out


def red_int(color: int) -> bool:
    red, green, blue = (color >> 16) & 255, (color >> 8) & 255, color & 255
    return red > 140 and green < 115 and blue < 115


def extract_code_rows(lines: list[TextLine], regions: Regions, start_index: int) -> list[LegendRow]:
    """Códigos vermelhos dentro de tabelas/legendas (S3, E5...) viram linhas
    ``kind="code"`` com a descrição que está à direita."""
    out: list[LegendRow] = []
    seen: set[str] = set()
    tables = [block.bbox for block in regions.blocks if block.kind in ("table", "legend")]
    if regions.legend is not None:
        tables.append(regions.legend)
    for line in lines:
        for text, span_box, color in line.spans:
            code = text.strip().upper()
            if not CODE_RE.match(code) or code in seen or not red_int(color):
                continue
            if not any(box_inside(span_box, table, 1) for table in tables):
                continue
            center_y = (span_box[1] + span_box[3]) / 2
            right = [other for other in lines if span_box[2] + 2 < other.bbox[0] < span_box[2] + 160
                     and other.bbox[1] - 6 <= center_y <= other.bbox[3] + 10 and sum(char.isalpha() for char in other.text) > 3]
            right.sort(key=lambda other: (other.bbox[1], other.bbox[0]))
            description = " / ".join(other.text for other in right[:2])
            seen.add(code)
            out.append(LegendRow(legend_id="", text=f"{code} — {description}" if description else code,
                                 text_bbox=span_box, bbox=span_box, code=code, kind="code",
                                 description=description or None))
    out.sort(key=lambda row: row.code or "")
    for index, row in enumerate(out, start_index):
        row.legend_id = f"L{index}"
    return out


# =============================================================================
# Casamento vetorial (âncora + verificação por chamfer)
# =============================================================================

TEMPLATE_PX = 48          # maior lado do símbolo no template, em pixels
TOL_PX = 2.0              # tolerância chamfer (pixels do template)
SCALE_MIN, SCALE_MAX = 0.4, 2.5
REC_MIN, PREC_MIN, SCORE_MIN = 0.82, 0.65, 0.82
PART_REC_MIN, PART_PREC_MIN = 0.5, 0.4
PART_TOL_PX = 2 * TOL_PX  # peças: só pega o que está claramente ausente/sobrando
MAX_CANDIDATES_PER_ANCHOR = 4000
MAX_ANCHORS = 3
# limiares relaxados, usados só para confirmar um desempate pedido por um rótulo
# (só a geometria de traço decide; um preenchimento pequeno presente só de um
# lado — ex.: ponta de seta cheia na planta e vazada na legenda — não pesa)
RELAXED = {"rec_min": 0.75, "prec_min": 0.4, "score_min": 0.55, "part_rec_min": 0.35, "part_prec_min": 0.25,
           "fill_lenient": 1.0}
TIE_BREAK_SCORE_CAP = 0.75   # confiança máxima de um desempate por rótulo

# 8 transformações diedrais (coordenadas exibidas, y para baixo)
_ROTATIONS = [np.array([[1, 0], [0, 1]]), np.array([[0, -1], [1, 0]]),
              np.array([[-1, 0], [0, -1]]), np.array([[0, 1], [-1, 0]])]
_MIRROR = np.array([[-1, 0], [0, 1]])
DIHEDRAL = [(turn * 90, False, _ROTATIONS[turn].astype(float)) for turn in range(4)] + \
           [(turn * 90, True, (_ROTATIONS[turn] @ _MIRROR).astype(float)) for turn in range(4)]
_FILL_KERNEL = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))


@dataclass
class Match:
    legend_id: str
    bbox: np.ndarray
    score: float
    recall: float
    precision: float
    rotation: int
    mirrored: bool
    scale: float
    layer: str | None
    anchor_idx: int
    explained: float = 0.0     # comprimento (pt) de traço da planta explicado


def _color_close(a, b) -> bool:
    if a is None or b is None:
        return True
    return float(np.abs(np.array(a[:3]) - np.array(b[:3])).max()) < 0.3


def _anchor_scales(anchor: Prim, prim: Prim, strict_color: bool) -> list[tuple[float, bool]]:
    """Escalas e orientação (False = mesma, True = eixos trocados) compatíveis."""
    if anchor.fill != prim.fill or (anchor.n_curve > 0) != (prim.n_curve > 0):
        return []
    if anchor.n_curve and abs(anchor.n_curve - prim.n_curve) > max(1, 0.3 * anchor.n_curve):
        return []
    anchor_edges = anchor.n_line + 4 * anchor.n_quad
    if anchor.n_curve == 0 and abs(anchor_edges - (prim.n_line + 4 * prim.n_quad)) > max(2, 0.5 * anchor_edges):
        return []
    if strict_color and is_chromatic(anchor.main_color) and not _color_close(anchor.main_color, prim.main_color):
        return []
    anchor_w, anchor_h = max(anchor.w, 0.0), max(anchor.h, 0.0)
    prim_w, prim_h = max(prim.w, 0.0), max(prim.h, 0.0)
    out = []
    for swap in (False, True):
        target_w, target_h = (anchor_h, anchor_w) if swap else (anchor_w, anchor_h)
        degenerate = 0.6
        if target_w > degenerate and target_h > degenerate:
            scale_w, scale_h = prim_w / target_w, prim_h / target_h
            if abs(scale_w - scale_h) / max(scale_w, scale_h, 1e-9) > 0.15:
                continue
            scale = float(np.sqrt(scale_w * scale_h))
        elif target_w > degenerate:
            if prim_h > degenerate + 0.3 * prim_w:
                continue
            scale = prim_w / target_w
        elif target_h > degenerate:
            if prim_w > degenerate + 0.3 * prim_h:
                continue
            scale = prim_h / target_h
        else:
            continue
        if SCALE_MIN <= scale <= SCALE_MAX:
            out.append((scale, swap))
        if abs(anchor_w - anchor_h) < 0.05 * max(anchor_w, anchor_h):   # âncora quadrada
            break
    return out


def _fill_agreement(template_fill: np.ndarray, plan_fill: np.ndarray) -> tuple[float, float]:
    """(recall, precisão) entre áreas cheias do template e da planta."""
    template_area, plan_area = int((template_fill > 0).sum()), int((plan_fill > 0).sum())
    if template_area < 6 and plan_area < 6:
        return 1.0, 1.0
    if template_area < 6 or plan_area < 6:
        return 0.5, 0.5
    template_dilated = cv2.dilate(template_fill, _FILL_KERNEL)
    plan_dilated = cv2.dilate(plan_fill, _FILL_KERNEL)
    recall = float((plan_dilated[template_fill > 0] > 0).mean())
    precision = float((template_dilated[plan_fill > 0] > 0).mean())
    return max(recall, 0.2), max(precision, 0.2)


class SymbolTemplate:
    def __init__(self, row: LegendRow):
        self.row = row
        self.prims = row.prims
        self.bbox = row.sym_bbox
        self.size = float(max(self.bbox[2] - self.bbox[0], self.bbox[3] - self.bbox[1], 1e-3))
        self.k = TEMPLATE_PX / self.size
        self.anchors = self._rank_anchor_pool()
        self.color = mode([prim.main_color for prim in self.prims if prim.main_color])
        self.chromatic = is_chromatic(self.color)
        self._variants: dict[int, tuple] = {}

    def _rank_anchor_pool(self) -> list[Prim]:
        pool = [prim for prim in self.prims if not prim.is_single_line and max(prim.w, prim.h) > 0.08 * self.size]
        if not pool:
            pool = sorted(self.prims, key=lambda prim: -max(prim.w, prim.h))[:2]
        # preferência: curvas, preenchimentos, tamanho
        pool.sort(key=lambda prim: -(3 * (prim.n_curve > 0) + 2 * prim.fill + max(prim.w, prim.h) / self.size
                                     + 0.1 * min(prim.n_line + prim.n_curve, 10)))
        return pool[:6]

    def variants(self, anchor: Prim):
        """Por variante diedral: imagem, DT, caixa em px, preenchimento, peças."""
        if anchor.idx in self._variants:
            return self._variants[anchor.idx]
        center = np.array([anchor.cx, anchor.cy])
        box = self.bbox
        half = max(abs(box[0] - center[0]), abs(box[2] - center[0]), abs(box[1] - center[1]), abs(box[3] - center[1]))
        half += 0.12 * self.size
        size = int(np.ceil(half * self.k)) * 2 + 1
        middle = (size - 1) / 2
        out = []
        for degrees, mirrored, transform in DIHEDRAL:
            affine = np.zeros((2, 3))
            affine[:, :2] = self.k * transform
            affine[:, 2] = middle - self.k * (transform @ center)
            image = rasterize(self.prims, affine, (size, size))
            distance = cv2.distanceTransform(255 - image, cv2.DIST_L2, 5)
            parts = []
            for prim in self.prims:
                part = rasterize([prim], affine, (size, size)) > 0
                if part.sum() >= 8:
                    parts.append(np.flatnonzero(part))
            fills = [prim for prim in self.prims if prim.fill]
            fill_image = rasterize(fills, affine, (size, size), fill_only=True) if fills else np.zeros((size, size), np.uint8)
            corners = np.array([[box[0], box[1]], [box[2], box[3]]]) @ affine[:, :2].T + affine[:, 2]
            pixel_box = np.array([corners[:, 0].min(), corners[:, 1].min(), corners[:, 0].max(), corners[:, 1].max()])
            out.append((degrees, mirrored, transform, image, distance, pixel_box, fill_image, parts))
        self._variants[anchor.idx] = (center, half, size, out)
        return self._variants[anchor.idx]


def _verify(template: SymbolTemplate, anchor: Prim, plan: list[Prim], index: GridIndex, prim: Prim,
            scale: float, swap: bool, thresholds: dict[str, float]) -> Match | None:
    """Compara o template com a vizinhança da primitiva candidata."""
    legend_center, half, size, variants = template.variants(anchor)
    middle = (size - 1) / 2
    plan_center = np.array([prim.cx, prim.cy])
    half_window = half * scale
    local = [plan[i] for i in index.query((plan_center[0] - half_window, plan_center[1] - half_window,
                                           plan_center[0] + half_window, plan_center[1] + half_window))]
    k = template.k / scale
    affine = np.array([[k, 0, middle - k * plan_center[0]], [0, k, middle - k * plan_center[1]]])
    plan_image = rasterize(local, affine, (size, size))
    distance = cv2.distanceTransform(255 - plan_image, cv2.DIST_L2, 5)
    flat_distance = distance.ravel()
    local_boxes = np.array([item.bbox for item in local]) if local else np.zeros((0, 4))
    pixel_boxes = local_boxes * k + np.array([affine[0, 2], affine[1, 2], affine[0, 2], affine[1, 2]])
    square_anchor = abs(anchor.w - anchor.h) < 0.05 * max(anchor.w, anchor.h)
    best = None
    for degrees, mirrored, transform, template_image, template_distance, template_box, template_fill, parts in variants:
        swapped = abs(transform[0, 0]) < 0.5
        if swapped != swap and not square_anchor:
            continue
        template_ink = template_image > 0
        if not template_ink.any():
            continue
        recall = float((distance[template_ink] <= TOL_PX).mean())
        if recall < thresholds["rec_min"]:
            continue
        # cada peça do template precisa existir (um círculo grande não pode
        # "carregar" um detalhe pequeno ausente)
        if parts and min(float((flat_distance[part] <= PART_TOL_PX).mean()) for part in parts) < thresholds["part_rec_min"]:
            continue
        margin = TOL_PX + 1.5
        region = (template_box[0] - margin, template_box[1] - margin, template_box[2] + margin, template_box[3] + margin)
        shrink = 0.15 * (template_box[2] - template_box[0] + template_box[3] - template_box[1]) / 2
        inner = np.zeros((size, size), bool)
        inner[max(0, int(region[1])):int(region[3]) + 1, max(0, int(region[0])):int(region[2]) + 1] = True
        ring = int(round(0.3 * TEMPLATE_PX))
        outer = np.zeros((size, size), bool)
        outer[max(0, int(region[1]) - ring):int(region[3]) + ring + 1, max(0, int(region[0]) - ring):int(region[2]) + ring + 1] = True
        inside, crossing = [], []
        for position, item in enumerate(local):
            box = pixel_boxes[position]
            if box[0] >= region[0] and box[1] >= region[1] and box[2] <= region[2] and box[3] <= region[3]:
                inside.append(item)
            elif not (box[0] > region[2] or box[2] < region[0] or box[1] > region[3] or box[3] < region[1]) \
                    and max(box[2] - box[0], box[3] - box[1]) <= 4 * size:
                crossing.append((item, box))
        plan_ink = rasterize(inside, affine, (size, size)) if inside else np.zeros((size, size), np.uint8)
        extension = 0
        crossing_masks = []
        for item, box in crossing:
            item_mask = rasterize([item], affine, (size, size)) > 0
            item_inside = item_mask & inner
            if not item_inside.any():
                continue
            crossing_masks.append((item, item_inside))
            # só conta se a maior parte da tinta dela estiver na caixa (um
            # balão vizinho que só "morde" a borda não penaliza)
            penetrates = not (box[0] > template_box[2] - shrink or box[2] < template_box[0] + shrink
                              or box[1] > template_box[3] - shrink or box[3] < template_box[1] + shrink)
            penetrates = penetrates and item_inside.sum() >= 0.6 * max(1.0, item.length * k)
            matched = float((template_distance[item_inside] <= TOL_PX).mean())
            if penetrates:
                plan_ink[item_inside] = 255
            same_color = (not template.chromatic) or _color_close(item.main_color, template.color)
            if matched >= 0.5 and same_color:
                # a parte casada continua para fora da caixa: pedaço de algo maior
                extension += int((item_mask & outer & ~inner).sum())
        plan_inside = (plan_ink > 0) & inner
        total = int(plan_inside.sum())
        if total == 0:
            continue
        precision = float((template_distance[plan_inside] <= TOL_PX).sum()) / (total + extension)
        # peças relevantes da planta também precisam ser explicadas pelo
        # template (ex.: a linha divisória de um balão)
        explained = 0.0
        bad_part = False
        for item in inside:
            item_mask = rasterize([item], affine, (size, size)) > 0
            if not item_mask.any():
                continue
            explained_fraction = float((template_distance[item_mask] <= TOL_PX).mean())
            if item_mask.sum() >= 12 and float((template_distance[item_mask] <= PART_TOL_PX).mean()) < thresholds["part_prec_min"]:
                bad_part = True
                break
            if explained_fraction >= 0.5:
                explained += item.length
        if bad_part:
            continue
        for item, item_inside in crossing_masks:
            if item_inside.sum() >= 0.6 * item.length * k and float((template_distance[item_inside] <= TOL_PX).mean()) >= 0.5:
                explained += item.length
        plan_fills = [item for item in inside if item.fill]
        plan_fill = rasterize(plan_fills, affine, (size, size), fill_only=True) if plan_fills else np.zeros((size, size), np.uint8)
        fill_recall, fill_precision = _fill_agreement(template_fill, plan_fill)
        if thresholds.get("fill_lenient") and min(int((template_fill > 0).sum()), int((plan_fill > 0).sum())) < 6:
            fill_recall = fill_precision = 1.0
        precision *= fill_precision
        effective_recall = recall * fill_recall
        score = 2 * effective_recall * precision / (effective_recall + precision + 1e-9)
        if precision >= thresholds["prec_min"] and score >= thresholds["score_min"] and (best is None or score > best[0]):
            best = (score, effective_recall, precision, degrees, mirrored, transform, explained)
    if best is None:
        return None
    score, recall, precision, degrees, mirrored, transform, explained = best
    corners = np.array([[template.bbox[0], template.bbox[1]], [template.bbox[2], template.bbox[3]]])
    mapped = (corners - legend_center) @ transform.T * scale + plan_center
    box = np.array([mapped[:, 0].min(), mapped[:, 1].min(), mapped[:, 0].max(), mapped[:, 1].max()])
    layer = mode([item.layer for item in local if item.layer and box_inside(item.bbox, box, 1.0)])
    return Match(legend_id=template.row.legend_id, bbox=box, score=score, recall=recall, precision=precision,
                 rotation=degrees, mirrored=mirrored, scale=scale, layer=layer, anchor_idx=prim.idx, explained=explained)


def _match_symbol(template: SymbolTemplate, plan: list[Prim], index: GridIndex, allowed: np.ndarray,
                  strict_color: bool, thresholds: dict[str, float], region=None) -> list[Match]:
    pool = []
    for anchor in template.anchors:
        candidates = []
        for prim in plan:
            if not allowed[prim.idx]:
                continue
            if region is not None and not (region[0] <= prim.cx <= region[2] and region[1] <= prim.cy <= region[3]):
                continue
            for scale, swap in _anchor_scales(anchor, prim, strict_color):
                candidates.append((prim, scale, swap))
        if candidates:
            pool.append((len(candidates), anchor, candidates))
    pool.sort(key=lambda entry: entry[0])
    matches: list[Match] = []
    for _, anchor, candidates in pool[:MAX_ANCHORS]:
        if len(candidates) > MAX_CANDIDATES_PER_ANCHOR:
            continue
        for prim, scale, swap in candidates:
            match = _verify(template, anchor, plan, index, prim, scale, swap, thresholds)
            if match is not None:
                matches.append(match)
    return _nms(matches, 0.3)


def match_symbol(template: SymbolTemplate, plan: list[Prim], index: GridIndex, allowed: np.ndarray,
                 thresholds: dict[str, float] | None = None, region=None) -> list[Match]:
    thresholds = thresholds or {"rec_min": REC_MIN, "prec_min": PREC_MIN, "score_min": SCORE_MIN,
                                "part_rec_min": PART_REC_MIN, "part_prec_min": PART_PREC_MIN}
    matches = _match_symbol(template, plan, index, allowed, True, thresholds, region)
    if not matches and template.chromatic:
        # a cor do bloco na planta pode diferir da legenda (ByLayer)
        matches = _match_symbol(template, plan, index, allowed, False, thresholds, region)
    return matches


def _nms(matches: list[Match], threshold: float) -> list[Match]:
    matches = sorted(matches, key=lambda match: (-match.score, match.bbox[0], match.bbox[1]))
    keep: list[Match] = []
    for match in matches:
        if all(box_iou(match.bbox, kept.bbox) < threshold for kept in keep):
            keep.append(match)
    return keep


def resolve_conflicts(matches: list[Match]) -> list[Match]:
    """Entre símbolos diferentes: um casamento contido num maior (luminária
    dentro de "luminária + seta") sai; em empate técnico fica quem explica
    mais traço da planta."""
    matches = sorted(matches, key=lambda match: (-match.score, match.bbox[0], match.bbox[1]))
    drop = set()
    for i, first in enumerate(matches):
        for j, second in enumerate(matches):
            if i == j or first.legend_id == second.legend_id:
                continue
            first_area = (first.bbox[2] - first.bbox[0]) * (first.bbox[3] - first.bbox[1])
            second_area = (second.bbox[2] - second.bbox[0]) * (second.bbox[3] - second.bbox[1])
            if first_area < 0.8 * second_area and box_overlap_frac(first.bbox, second.bbox) > 0.8 and second.score >= first.score - 0.08:
                drop.add(i)
    keep: list[Match] = []
    for index, match in enumerate(matches):
        if index in drop:
            continue
        clash = [kept for kept in keep if box_iou(match.bbox, kept.bbox) >= 0.3]
        if not clash:
            keep.append(match)
        elif len(clash) == 1 and match.score >= clash[0].score - 0.08 and match.explained > 1.15 * clash[0].explained:
            keep[keep.index(clash[0])] = match
    return keep


# =============================================================================
# Forma normalizada (agrupar repetições, sugerir linha de legenda)
# =============================================================================

SHAPE_N = 32


def canon(prims: list[Prim], isotropic: bool = True) -> np.ndarray:
    """Raster N×N do grupo, com o lado maior na horizontal."""
    box = box_union([prim.bbox for prim in prims])
    width, height = max(box[2] - box[0], 1e-3), max(box[3] - box[1], 1e-3)
    rotate = height > width
    if rotate:
        width, height = height, width
    usable = SHAPE_N - 4
    if isotropic:
        scale_x = scale_y = usable / width
    else:
        scale_x, scale_y = usable / width, usable / max(height, 0.15 * width)
    center_x, center_y = (box[0] + box[2]) / 2, (box[1] + box[3]) / 2
    middle = (SHAPE_N - 1) / 2
    if rotate:
        affine = np.array([[0, scale_x, middle - scale_x * center_y], [-scale_y, 0, middle + scale_y * center_x]])
    else:
        affine = np.array([[scale_x, 0, middle - scale_x * center_x], [0, scale_y, middle - scale_y * center_y]])
    return rasterize(prims, affine, (SHAPE_N, SHAPE_N))


def _shape_f(a: np.ndarray, b: np.ndarray) -> float:
    if not a.any() or not b.any():
        return 0.0
    distance_a = cv2.distanceTransform(255 - a, cv2.DIST_L2, 3)
    distance_b = cv2.distanceTransform(255 - b, cv2.DIST_L2, 3)
    recall = float((distance_b[a > 0] <= 1.5).mean())
    precision = float((distance_a[b > 0] <= 1.5).mean())
    return 2 * recall * precision / (recall + precision + 1e-9)


def shape_similarity(a: np.ndarray, b: np.ndarray) -> float:
    """Melhor F-score chamfer entre ``a`` e as 4 simetrias de ``b``."""
    return max(_shape_f(a, variant) for variant in (b, b[:, ::-1], b[::-1, :], b[::-1, ::-1]))


def shape_dims(prims: list[Prim]) -> tuple[float, float]:
    box = box_union([prim.bbox for prim in prims])
    width, height = box[2] - box[0], box[3] - box[1]
    return max(width, height), min(width, height)


# =============================================================================
# Códigos vermelhos, camadas de segurança e clusters
# =============================================================================

SAFETY_LAYER_RE = re.compile(
    r"(INC|SEG|BOMB|INCEND|ROTA|FUGA|(^|[^A-Z])EXT|HID|(^|[^A-Z])LO([^A-Z]|$)|PCI|SPK|SPRINK|ALARM|SINAL|"
    r"ILUM|EMERG|PANICO|DETEC|GLP|BRIG|ABANDONO)")
# prefixo do código -> palavra-chave do texto da linha de legenda
CODE_PREFIX_KEYWORDS = {
    "HID": ("HIDRANTE",), "H": ("HIDRANTE",), "EXT": ("EXTINTOR",),
    "AM": ("ACIONADOR MANUAL",), "AV": ("AVISADOR", "SIRENE"), "SIR": ("SIRENE", "AVISADOR"),
    "LE": ("ILUMINACAO",), "IE": ("ILUMINACAO",), "BI": ("BOMBA",),
}


@dataclass
class CodeHit:
    code: str
    text_bbox: np.ndarray
    bbox: np.ndarray       # balão (se achado) ou o próprio texto
    balloon: bool


def find_red_codes(lines: list[TextLine], prims: list[Prim], index: GridIndex, regions: Regions) -> list[CodeHit]:
    hits: list[CodeHit] = []
    for line in lines:
        for text, span_box, color in line.spans:
            code = text.strip().upper().replace(" ", "")
            if not CODE_RE.match(code) or not red_int(color):
                continue
            cx, cy = (span_box[0] + span_box[2]) / 2, (span_box[1] + span_box[3]) / 2
            if regions.point_excluded(cx, cy):
                continue
            balloon = None   # curva ~circular que contém o texto
            for prim_index in index.query((cx - 1, cy - 1, cx + 1, cy + 1)):
                prim = prims[prim_index]
                if prim.n_curve < 2 or not (3 < prim.w < 40) or abs(prim.w - prim.h) > 0.2 * prim.w:
                    continue
                if prim.bbox[0] <= cx <= prim.bbox[2] and prim.bbox[1] <= cy <= prim.bbox[3]:
                    if balloon is None or prim.w < balloon.w:
                        balloon = prim
            box = balloon.bbox.copy() if balloon is not None else span_box.copy()
            hits.append(CodeHit(code=code, text_bbox=span_box, bbox=box, balloon=balloon is not None))
    out: list[CodeHit] = []
    for hit in hits:   # o mesmo código pode vir duplicado (spans sobrepostos)
        if not any(other.code == hit.code and box_overlap_frac(hit.bbox, other.bbox) > 0.6 for other in out):
            out.append(hit)
    out.sort(key=lambda hit: (round(float(hit.text_bbox[1]), 1), round(float(hit.text_bbox[0]), 1), hit.code))
    return out


def link_code(code: str, rows: list[LegendRow]) -> tuple[LegendRow | None, str | None]:
    """Linha da legenda de um código: tabela (``table``), texto da linha
    (``text``) ou prefixo→palavra-chave (``prefix``)."""
    for row in rows:
        if row.kind == "code" and row.code == code:
            return row, "table"
    for row in rows:
        if row.kind == "symbol" and re.search(rf"(^|[^A-Z0-9]){re.escape(code)}([^A-Z0-9]|$)", norm(row.text)):
            return row, "text"
    prefix = re.match(r"[A-Z]+", code)
    for keyword in CODE_PREFIX_KEYWORDS.get(prefix.group(0) if prefix else "", ()):
        for row in rows:
            if row.kind == "symbol" and keyword in norm(row.text):
                return row, "prefix"
    return None, None


def safety_prims(prims: list[Prim], regions: Regions, max_dim: float = 60.0) -> tuple[list[Prim], list[str]]:
    layers = sorted({prim.layer for prim in prims if prim.layer and SAFETY_LAYER_RE.search(norm(prim.layer))})
    layer_set = set(layers)
    out = [prim for prim in prims
           if prim.w <= max_dim and prim.h <= max_dim and (prim.layer in layer_set or is_reddish(prim.main_color))
           and not regions.point_excluded(prim.cx, prim.cy)]
    return out, layers


def cluster_prims(prims: list[Prim], gap: float = 1.5) -> list[list[Prim]]:
    count = len(prims)
    parent = list(range(count))

    def find(index: int) -> int:
        while parent[index] != index:
            parent[index] = parent[parent[index]]
            index = parent[index]
        return index

    order = sorted(range(count), key=lambda index: prims[index].bbox[0])
    for position in range(count):
        first = order[position]
        first_box = prims[first].bbox
        for next_position in range(position + 1, count):
            second = order[next_position]
            second_box = prims[second].bbox
            if second_box[0] > first_box[2] + gap:
                break
            if not (second_box[1] > first_box[3] + gap or first_box[1] > second_box[3] + gap):
                parent[find(first)] = find(second)
    groups: dict[int, list[Prim]] = {}
    for index in range(count):
        groups.setdefault(find(index), []).append(prims[index])
    return list(groups.values())


def _is_hatch(group: list[Prim]) -> bool:
    """Só segmentos retos e todos paralelos: pedaço de hachura, não símbolo."""
    angles = []
    for prim in group:
        if prim.n_curve or prim.fill or prim.n_quad:
            return False
        for poly in prim.polys:
            for dx, dy in np.diff(poly, axis=0):
                if abs(dx) + abs(dy) > 1e-6:
                    angles.append(np.degrees(np.arctan2(dy, dx)) % 180)
    if len(angles) < 2:
        return False
    values = np.array(angles)
    return float(np.minimum(np.abs(values - values[0]), 180 - np.abs(values - values[0])).max()) < 3


def _pale_area_fill(group: list[Prim], box: np.ndarray) -> bool:
    fills = [prim for prim in group if prim.fill]
    if not fills or any(saturated(prim.fill_color) for prim in fills):
        return False
    area = max(float((box[2] - box[0]) * (box[3] - box[1])), 1e-6)
    return sum(prim.w * prim.h for prim in fills) >= 0.5 * area


def _group_clusters(clusters: list[tuple[np.ndarray, list[Prim]]]) -> list[dict]:
    """Agrupa clusters repetidos: dimensões parecidas (±15%) e forma parecida."""
    clusters = sorted(clusters, key=lambda entry: (round(float(entry[0][1]), 1), round(float(entry[0][0]), 1)))
    groups: list[dict] = []
    for box, prims in clusters:
        long_side, short_side = shape_dims(prims)
        image = canon(prims)
        for group in groups:
            group_long, group_short = group["dims"]
            if abs(long_side - group_long) > 0.15 * group_long + 0.5 or abs(short_side - group_short) > 0.15 * group_short + 0.8:
                continue
            if shape_similarity(group["img"], image) >= 0.85:
                group["members"].append((box, prims))
                break
        else:
            groups.append({"dims": (long_side, short_side), "img": image, "members": [(box, prims)]})
    groups.sort(key=lambda group: (-len(group["members"]), float(group["members"][0][0][1]), float(group["members"][0][0][0])))
    return groups


def _suggest(prims: list[Prim], rows: list[LegendRow]) -> list[dict[str, Any]]:
    """Até 2 linhas de legenda mais parecidas (forma grosseira); só sugestão."""
    long_side, short_side = shape_dims(prims)
    isotropic, anisotropic = canon(prims, True), canon(prims, False)
    parts = len(contact_groups(prims, 0.8))
    scored = []
    for row in rows:
        if row.kind != "symbol":
            continue
        row_long, row_short = shape_dims(row.prims)
        aspect = long_side / max(short_side, 0.15 * long_side)
        row_aspect = row_long / max(row_short, 0.15 * row_long)
        if max(aspect, row_aspect) / min(aspect, row_aspect) > 1.8 or not (0.33 <= long_side / row_long <= 3.0):
            continue
        score = (shape_similarity(canon(row.prims, True), isotropic) + shape_similarity(canon(row.prims, False), anisotropic)) / 2
        row_parts = len(contact_groups(row.prims, 0.8))
        if max(row_parts, parts) <= 3:   # tracejados têm contagem de peças instável
            score -= 0.05 * abs(row_parts - parts)
        if score >= 0.75:
            scored.append((round(score, 3), row.legend_id))
    scored.sort(key=lambda entry: (-entry[0], entry[1]))
    return [{"legendId": legend_id, "score": score} for score, legend_id in scored[:2]]


# =============================================================================
# Detecções e anexação de códigos
# =============================================================================

@dataclass
class Detection:
    method: str                       # vector-match | red-text-code | layer-cluster
    bbox: np.ndarray                  # pt exibidos
    legend_id: str | None = None
    code: str | None = None
    score: float = 0.0                # força do casamento geométrico (0–1)
    legend_score: float | None = None  # confiança da ligação com a linha (0–1)
    layer: str | None = None
    rotation: int = 0
    mirrored: bool = False
    scale: float | None = None
    recall: float | None = None
    precision: float | None = None
    balloon: bool | None = None
    linked_by: str | None = None      # table | text | prefix | label | geometry
    cluster_group: str | None = None
    singleton: bool = False
    suggestions: list[dict[str, Any]] = field(default_factory=list)
    tie_break: str | None = None
    conflict: dict[str, Any] | None = None
    code_bbox: np.ndarray | None = None
    code_description: str | None = None   # texto da tabela de sinalização para o código


def _detection_size(detection: Detection) -> float:
    return float(max(detection.bbox[2] - detection.bbox[0], detection.bbox[3] - detection.bbox[1], 1.0))


def _reach(detection: Detection) -> float:
    """Até onde um rótulo solto ainda pertence a esta detecção (pt)."""
    return min(30.0, max(8.0, 2.5 * _detection_size(detection)))


def is_tag(hit: CodeHit, rows: list[LegendRow]) -> bool:
    """Etiqueta de outro símbolo (e não um item próprio): rótulo solto, sem
    balão, ou código que nomeia o próprio equipamento (HID → HIDRANTE)."""
    row, _ = link_code(hit.code, rows)
    return (row is not None and row.kind == "symbol") or not hit.balloon


def code_description(code: str, rows: list[LegendRow]) -> str | None:
    """Descrição lida na tabela de sinalização para o código, se houver."""
    row, link = link_code(code, rows)
    return row.description if row is not None and link == "table" else None


def code_detection(hit: CodeHit, rows: list[LegendRow]) -> Detection:
    """Detecção própria de um código. Só recebe ``legend_id`` quando a linha é
    um símbolo da legenda (HID → HIDRANTE); códigos de tabela de sinalização
    ficam sem ``legend_id`` (o consumidor monta a pseudo-linha pelo código e
    pela descrição)."""
    row, link = link_code(hit.code, rows)
    symbol_row = row if row is not None and row.kind == "symbol" else None
    return Detection(method="red-text-code", bbox=hit.bbox, legend_id=symbol_row.legend_id if symbol_row else None,
                     code=hit.code, score=1.0 if hit.balloon else 0.8,
                     legend_score=(1.0 if link == "text" else 0.7) if symbol_row else None,
                     balloon=hit.balloon, linked_by=link, code_bbox=hit.text_bbox,
                     code_description=code_description(hit.code, rows))


def attach_codes(detections: list[Detection], codes: list[CodeHit], rows: list[LegendRow],
                 verify_row: Callable[[LegendRow, Detection], Match | None] | None = None,
                 hosts_methods: tuple[str, ...] = ("vector-match",)) -> list[CodeHit]:
    """Anexa códigos às detecções e devolve os que continuam independentes.

    - Código dentro de uma detecção geométrica (balão casado como símbolo)
      vira o ``code`` dela.
    - Código que nomeia o próprio equipamento (linha de símbolo, ex.: HID →
      HIDRANTE) ou rótulo solto sem balão é etiqueta: vai para a detecção
      vizinha (de preferência da mesma linha). Se a vizinha for de outra linha,
      ``verify_row`` reconfirma a linha do rótulo no mesmo lugar com limiares
      relaxados (desempate por prefixo); se não confirmar, a detecção fica com
      a linha original, com conflito anotado e confiança reduzida.
    - Balões de sinalização (tabela de códigos ou sem linha) são itens
      próprios: continuam independentes.
    """
    free: list[CodeHit] = []
    for hit in codes:
        cx, cy = (hit.text_bbox[0] + hit.text_bbox[2]) / 2, (hit.text_bbox[1] + hit.text_bbox[3]) / 2
        row, link = link_code(hit.code, rows)
        hosts = [detection for detection in detections if detection.method in hosts_methods and detection.code is None]
        inside = next((detection for detection in hosts if detection.method == "vector-match"
                       and box_distance(detection.bbox, cx, cy) <= 1.0), None)
        if inside is not None:
            inside.code = hit.code
            inside.code_bbox = hit.text_bbox
            inside.code_description = code_description(hit.code, rows)
            continue
        if not is_tag(hit, rows):
            free.append(hit)
            continue
        near = sorted(((box_distance(detection.bbox, cx, cy), detection) for detection in hosts
                       if box_distance(detection.bbox, cx, cy) <= _reach(detection)),
                      key=lambda pair: (pair[0], float(pair[1].bbox[1]), float(pair[1].bbox[0])))
        if not near:
            free.append(hit)
            continue
        same_row = [detection for _, detection in near if row is not None and detection.legend_id == row.legend_id]
        host = same_row[0] if same_row else near[0][1]
        if row is not None and row.kind == "symbol" and host.legend_id not in (None, row.legend_id) and host.method == "vector-match":
            confirmed = verify_row(row, host) if verify_row is not None else None
            if confirmed is not None:
                host.conflict = {"previousLegendId": host.legend_id, "previousScore": round(host.score, 3)}
                host.legend_id = row.legend_id
                host.bbox = confirmed.bbox
                host.score = confirmed.score
                host.recall, host.precision = confirmed.recall, confirmed.precision
                host.rotation, host.mirrored, host.scale = confirmed.rotation, confirmed.mirrored, confirmed.scale
                host.legend_score = round(min(confirmed.score, TIE_BREAK_SCORE_CAP), 3)
                host.tie_break = "code-prefix"
            else:
                host.conflict = {"labelLegendId": row.legend_id, "label": hit.code}
                host.legend_score = round(min(host.score, 0.5), 3)
        elif row is not None and row.kind == "symbol" and host.legend_id is None:
            # rótulo de um cluster sem par na legenda: o rótulo dá a linha
            host.legend_id = row.legend_id
            host.legend_score = 0.6
            host.linked_by = "label"
        host.code = hit.code
        host.code_bbox = hit.text_bbox
        host.code_description = code_description(hit.code, rows)
    return free


# =============================================================================
# Orquestração por página
# =============================================================================

@dataclass
class PageAnalysis:
    page_w: float
    page_h: float
    content: dict[str, Any]
    prims: list[Prim]
    lines: list[TextLine]
    regions: Regions | None = None
    rows: list[LegendRow] = field(default_factory=list)
    sheet_kind: str = "unknown"
    sheet_reason: str = ""
    eligible: bool = False
    reason: str | None = None
    matched: bool = False
    detections: list[Detection] = field(default_factory=list)
    safety_layers: list[str] = field(default_factory=list)
    unmatched_groups: list[dict[str, Any]] = field(default_factory=list)
    singletons: int = 0
    timings: dict[str, float] = field(default_factory=dict)


def vector_content(page: Any, drawings: int) -> dict[str, Any]:
    """Quanto da página é vetorial: caminhos, palavras e cobertura de imagens."""
    try:
        words = len(page.get_text("words"))
    except Exception:
        words = 0
    page_area = max(1.0, float(page.rect.width * page.rect.height))
    covered = 0.0
    try:
        for info in page.get_image_info():
            rect = pymupdf.Rect(info.get("bbox")) & pymupdf.Rect(page.mediabox)
            if not rect.is_empty:
                covered += float(rect.width * rect.height)
    except Exception:
        covered = 0.0
    image_fraction = min(1.0, covered / page_area)
    if image_fraction >= 0.6 and drawings < 1000:
        kind = "raster"
    elif image_fraction >= 0.15:
        kind = "mixed"
    else:
        kind = "vector"
    return {"drawings": int(drawings), "textWords": int(words), "kind": kind, "imageCoverage": round(image_fraction, 4)}


def prepare_page(page: Any) -> PageAnalysis:
    """Etapa barata: leitura vetorial, regiões, legenda e tipo de folha."""
    started = time.perf_counter()
    prims, drawings = load_prims(page)
    lines = load_text_lines(page)
    page_w, page_h = float(page.rect.width), float(page.rect.height)
    analysis = PageAnalysis(page_w=page_w, page_h=page_h, content=vector_content(page, drawings), prims=prims, lines=lines)
    analysis.timings["leituraMs"] = round((time.perf_counter() - started) * 1000, 1)
    if analysis.content["kind"] == "raster":
        analysis.reason = "not_vector"
        return analysis
    started = time.perf_counter()
    analysis.regions = detect_regions(prims, lines, page_w, page_h)
    symbol_rows = extract_legend(prims, lines, analysis.regions)
    analysis.rows = symbol_rows + extract_code_rows(lines, analysis.regions, len(symbol_rows) + 1)
    analysis.sheet_kind, analysis.sheet_reason = classify_vector_sheet(prims, analysis.regions)
    analysis.timings["regioesLegendaMs"] = round((time.perf_counter() - started) * 1000, 1)
    if analysis.sheet_kind == "isometric":
        analysis.reason = "isometric_sheet"
    elif analysis.sheet_kind == "detail":
        analysis.reason = "detail_sheet"
    elif analysis.regions.legend is None:
        analysis.reason = "no_legend"
    elif not any(row.kind == "symbol" for row in analysis.rows):
        analysis.reason = "no_symbol_rows"
    else:
        analysis.eligible = True
    return analysis


def run_matching(analysis: PageAnalysis) -> PageAnalysis:
    """Etapa cara: casamento, códigos e clusters (só em página elegível)."""
    if not analysis.eligible or analysis.regions is None:
        return analysis
    regions, prims, rows = analysis.regions, analysis.prims, analysis.rows
    started = time.perf_counter()
    index = GridIndex(prims)
    allowed = np.array([not regions.point_excluded(prim.cx, prim.cy) for prim in prims], bool)
    templates = {row.legend_id: SymbolTemplate(row) for row in rows if row.kind == "symbol"}
    matches: list[Match] = []
    for template in templates.values():
        matches += [match for match in match_symbol(template, prims, index, allowed) if not regions.is_excluded(match.bbox, 0.5)]
    matches = resolve_conflicts(matches)
    detections = [Detection(method="vector-match", bbox=match.bbox, legend_id=match.legend_id, score=match.score,
                            legend_score=round(match.score, 3), layer=match.layer, rotation=match.rotation,
                            mirrored=match.mirrored, scale=match.scale, recall=match.recall, precision=match.precision,
                            linked_by="geometry")
                  for match in matches]
    analysis.timings["casamentoMs"] = round((time.perf_counter() - started) * 1000, 1)

    started = time.perf_counter()

    def verify_row(row: LegendRow, detection: Detection) -> Match | None:
        template = templates.get(row.legend_id)
        if template is None:
            return None
        grow = max(4.0, 0.6 * _detection_size(detection))
        region = (detection.bbox[0] - grow, detection.bbox[1] - grow, detection.bbox[2] + grow, detection.bbox[3] + grow)
        found = match_symbol(template, prims, index, allowed, thresholds=RELAXED, region=region)
        found = [match for match in found if box_iou(match.bbox, detection.bbox) >= 0.2
                 or box_overlap_frac(detection.bbox, match.bbox) >= 0.6]
        return max(found, key=lambda match: match.score) if found else None

    codes = find_red_codes(analysis.lines, prims, index, regions)
    free_codes = attach_codes(detections, codes, rows, verify_row=verify_row, hosts_methods=("vector-match",))
    # balões de sinalização são itens próprios; etiquetas (rótulo solto ou
    # código que nomeia o equipamento) ainda podem pertencer a um cluster
    tags = [hit for hit in free_codes if is_tag(hit, rows)]
    for hit in free_codes:
        if not is_tag(hit, rows):
            detections.append(code_detection(hit, rows))
    analysis.timings["codigosMs"] = round((time.perf_counter() - started) * 1000, 1)

    # clusters de camadas de segurança que nenhuma detecção explica
    started = time.perf_counter()
    candidates, analysis.safety_layers = safety_prims(prims, regions)
    safety_set = set(analysis.safety_layers)
    covered_boxes = [detection.bbox for detection in detections] + [hit.bbox for hit in tags]
    balloon_text_boxes = [hit.text_bbox for hit in free_codes]

    def covered(prim: Prim) -> bool:
        return any(box_inside(prim.bbox, box, 0.5) for box in covered_boxes)

    candidates = [prim for prim in candidates if not covered(prim)]
    clusters: list[tuple[np.ndarray, list[Prim]]] = []
    for group in cluster_prims(candidates, 1.5):
        box = box_union([prim.bbox for prim in group])
        width, height = box[2] - box[0], box[3] - box[1]
        if max(width, height) > 60 or min(width, height) < 1.5:
            continue
        if len(group) == 1 and group[0].n_curve == 0 and not group[0].fill and not any(group[0].closed):
            continue   # traço reto solto
        if _is_hatch(group):
            continue
        # só retas fora de camada de segurança (cota vermelha) ou sem cor
        # (escada/telhado numa camada "INC" mal usada)
        if not any(prim.n_curve or (prim.fill and max(prim.w, prim.h) >= 2.5) for prim in group):
            if not any(prim.layer in safety_set for prim in group) or not any(saturated(prim.main_color) for prim in group):
                continue
        if _pale_area_fill(group, box):
            continue
        # mesmo objeto físico já emitido por um casamento/código (ex.: caixa U3
        # que envolve o acionador casado): medido pela caixa menor
        if any(box_overlap_min(box, other) >= 0.5 for other in covered_boxes):
            continue
        if any(box_overlap_frac(text_box, box) > 0.5 for text_box in balloon_text_boxes):
            continue
        clusters.append((box, group))
    cluster_detections: list[Detection] = []
    for group in _group_clusters(clusters):
        members = group["members"]
        if len(members) < 2:
            box, group_prims = members[0]
            symbolish = len(group_prims) >= 2 or any(prim.n_curve or prim.fill for prim in group_prims)
            if symbolish and max(box[2] - box[0], box[3] - box[1]) >= 3:
                analysis.singletons += 1
                cluster_detections.append(Detection(method="layer-cluster", bbox=box, layer=mode([prim.layer for prim in group_prims if prim.layer]),
                                                    singleton=True, suggestions=_suggest(group_prims, rows)))
            continue
        group_id = f"U{len(analysis.unmatched_groups) + 1}"
        layer = mode([prim.layer for _, group_prims in members for prim in group_prims if prim.layer])
        suggestions = _suggest(members[0][1], rows)
        analysis.unmatched_groups.append({"group": group_id, "count": len(members), "w": round(group["dims"][0], 1),
                                          "h": round(group["dims"][1], 1), "paths": len(members[0][1]), "layer": layer,
                                          "suggestions": suggestions})
        for box, _ in members:
            cluster_detections.append(Detection(method="layer-cluster", bbox=box, layer=layer, cluster_group=group_id,
                                                suggestions=suggestions))
    detections += cluster_detections
    # etiquetas que sobraram: pertencem a um cluster vizinho sem par na legenda?
    for hit in attach_codes(detections, tags, rows, verify_row=None, hosts_methods=("layer-cluster",)):
        detections.append(code_detection(hit, rows))
    analysis.timings["clustersMs"] = round((time.perf_counter() - started) * 1000, 1)

    detections = dedupe_across_methods(detections)
    order = {"vector-match": 0, "red-text-code": 1, "layer-cluster": 2}
    detections.sort(key=lambda detection: (order[detection.method], _legend_number(detection.legend_id),
                                           round(float(detection.bbox[1]), 1), round(float(detection.bbox[0]), 1)))
    analysis.detections = detections
    analysis.matched = True
    return analysis


METHOD_PRIORITY = {"vector-match": 0, "red-text-code": 1, "layer-cluster": 2}


def dedupe_across_methods(detections: list[Detection], threshold: float = 0.5) -> list[Detection]:
    """Um objeto físico, uma detecção. Entre métodos diferentes, se a interseção
    cobre >= 50% da caixa menor, fica a de maior prioridade (vector-match >
    red-text-code > layer-cluster); um código absorvido vira o ``code`` do
    símbolo quando este ainda não tem código (com códigos diferentes, são dois
    itens e ambos ficam). Detecções do mesmo método nunca se eliminam aqui
    (acionadores lado a lado continuam separados)."""
    ordered = sorted(range(len(detections)), key=lambda i: (METHOD_PRIORITY[detections[i].method], i))
    kept: list[Detection] = []
    for index in ordered:
        detection = detections[index]
        host = next((other for other in kept if other.method != detection.method
                     and box_overlap_min(detection.bbox, other.bbox) >= threshold), None)
        if host is None:
            kept.append(detection)
            continue
        if detection.method == "red-text-code":
            if host.code is None:
                host.code = detection.code
                host.code_bbox = detection.code_bbox
                host.code_description = detection.code_description
            elif host.code != detection.code:
                kept.append(detection)
                continue
        # layer-cluster (ou código repetido) sob outra detecção: mesmo objeto
    order = {id(detection): position for position, detection in enumerate(detections)}
    kept.sort(key=lambda detection: order[id(detection)])
    return kept


def _legend_number(legend_id: str | None) -> int:
    return int(legend_id[1:]) if legend_id and legend_id[1:].isdigit() else 10 ** 6


def analyze_page(page: Any, match: bool = True) -> PageAnalysis:
    analysis = prepare_page(page)
    if match:
        run_matching(analysis)
    return analysis


# =============================================================================
# Saída JSON (caixas normalizadas na página exibida)
# =============================================================================

def normalized_box(box, page_w: float, page_h: float) -> list[float]:
    return [round(float(box[0]) / page_w, 6), round(float(box[1]) / page_h, 6),
            round(float(box[2]) / page_w, 6), round(float(box[3]) / page_h, 6)]


def rows_json(analysis: PageAnalysis, include_linetype: bool = False, include_code: bool = False) -> list[dict[str, Any]]:
    """Linhas de símbolo da legenda. Tubulação (``linetype``) e códigos de
    tabela (``code``) só entram quando pedidos (laboratório)."""
    out = []
    for row in analysis.rows:
        if (row.kind == "linetype" and not include_linetype) or (row.kind == "code" and not include_code):
            continue
        entry: dict[str, Any] = {"legendId": row.legend_id, "text": row.text,
                                 "bbox": normalized_box(row.bbox, analysis.page_w, analysis.page_h)}
        if row.code:
            entry["code"] = row.code
        if row.layer:
            entry["layer"] = row.layer
        entry["kind"] = row.kind
        out.append(entry)
    return out


def regions_json(analysis: PageAnalysis) -> dict[str, Any]:
    regions = analysis.regions
    if regions is None:
        return {"legend": None, "excluded": []}
    return {"legend": normalized_box(regions.legend, analysis.page_w, analysis.page_h) if regions.legend is not None else None,
            "excluded": [normalized_box(box, analysis.page_w, analysis.page_h) for box in regions.excluded]}


def detection_json(detection: Detection, analysis: PageAnalysis, identifier: str) -> dict[str, Any]:
    out: dict[str, Any] = {
        "id": identifier, "legendId": detection.legend_id, "code": detection.code,
        "bbox": normalized_box(detection.bbox, analysis.page_w, analysis.page_h),
        "method": detection.method, "score": round(float(detection.score), 3),
        "layer": detection.layer, "rotationDeg": detection.rotation,
    }
    if detection.legend_score is not None:
        out["legendScore"] = detection.legend_score
    if detection.method == "vector-match":
        out.update({"mirrored": detection.mirrored, "scale": round(float(detection.scale or 0), 3),
                    "recall": round(float(detection.recall or 0), 3), "precision": round(float(detection.precision or 0), 3)})
    if detection.balloon is not None:
        out["balloon"] = detection.balloon
    if detection.code_description:
        out["codeDescription"] = detection.code_description
    if detection.linked_by:
        out["linkedBy"] = detection.linked_by
    if detection.method == "layer-cluster":
        out["unmatched"] = detection.legend_id is None
        if detection.cluster_group:
            out["clusterGroup"] = detection.cluster_group
        if detection.singleton:
            out["singleton"] = True
        out["suggestions"] = detection.suggestions
    if detection.tie_break:
        out["tieBreak"] = detection.tie_break
    if detection.conflict:
        out["conflict"] = detection.conflict
    return out


def region_kinds_json(analysis: PageAnalysis) -> list[dict[str, Any]]:
    if analysis.regions is None:
        return []
    return [{"kind": block.kind, "reason": block.reason, "bbox": normalized_box(block.bbox, analysis.page_w, analysis.page_h)}
            for block in analysis.regions.blocks if block.kind != "plan"]


def count_by_method(analysis: PageAnalysis) -> dict[str, int]:
    counts = Counter(detection.method for detection in analysis.detections)
    return {"vectorMatch": counts.get("vector-match", 0), "redTextCode": counts.get("red-text-code", 0),
            "layerCluster": counts.get("layer-cluster", 0)}
