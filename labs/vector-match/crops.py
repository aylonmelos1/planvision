#!/usr/bin/env python3
"""Ferramenta de inspeção visual: recorta, em alta resolução, as detecções de
uma saída (detections.json) e monta um mosaico por linha de legenda/método.

Uso: .venv/bin/python -I labs/vector-match/crops.py out/<stem> [--legend L6] [--method layer-cluster] [--group S]
"""
import argparse
import json
from pathlib import Path

import cv2
import numpy as np
import pymupdf

REPO = Path(__file__).resolve().parent.parent.parent

ap = argparse.ArgumentParser()
ap.add_argument("outdir", type=Path)
ap.add_argument("--legend", default=None)
ap.add_argument("--method", default=None)
ap.add_argument("--code", default=None)
ap.add_argument("--group", default=None, help="clusterGroup (U1, U2... ou S para isolados)")
ap.add_argument("--dpi", type=int, default=300)
ap.add_argument("--max", type=int, default=24)
ap.add_argument("--ctx", type=float, default=1.0, help="contexto em múltiplos do tamanho da caixa")
ap.add_argument("--dest", type=Path, default=None)
a = ap.parse_args()
data = json.loads((a.outdir / "detections.json").read_text())
page_d = data["pages"][0]
page = pymupdf.open(REPO / data["pdf"])[0]
W, H = page.rect.width, page.rect.height
sel = [d for d in page_d["detections"]
       if (a.legend is None or d["legendId"] == a.legend)
       and (a.method is None or d["method"] == a.method)
       and (a.code is None or d.get("code") == a.code)
       and (a.group is None or d.get("clusterGroup") == a.group)][: a.max]
tiles = []
for d in sel:
    x0, y0, x1, y1 = d["bbox"][0] * W, d["bbox"][1] * H, d["bbox"][2] * W, d["bbox"][3] * H
    s = max(x1 - x0, y1 - y0, 6) * a.ctx
    clip = pymupdf.Rect(x0 - s, y0 - s, x1 + s, y1 + s)
    pix = page.get_pixmap(dpi=a.dpi, clip=clip)
    img = np.frombuffer(pix.samples, np.uint8).reshape(pix.h, pix.w, pix.n)[:, :, :3].copy()
    k = a.dpi / 72
    cv2.rectangle(img, (int((x0 - clip.x0) * k) - 2, int((y0 - clip.y0) * k) - 2),
                  (int((x1 - clip.x0) * k) + 2, int((y1 - clip.y0) * k) + 2), (0, 160, 255), 1)
    img = cv2.resize(img, (200, 200))
    lab = f"{d['id']} {d.get('legendId') or ''} {d.get('code') or ''} {d.get('score')}"
    cv2.putText(img, lab, (3, 195), cv2.FONT_HERSHEY_SIMPLEX, 0.4, (0, 0, 255), 1)
    tiles.append(img)
if not tiles:
    raise SystemExit("nenhuma detecção")
cols = 6
while len(tiles) % cols:
    tiles.append(np.full_like(tiles[0], 255))
rows = [np.hstack(tiles[i:i + cols]) for i in range(0, len(tiles), cols)]
mont = np.vstack(rows)
dest = a.dest or a.outdir / f"crops_{a.legend or a.method or 'all'}.png"
cv2.imwrite(str(dest), mont[:, :, ::-1])
print(dest, len(sel))
