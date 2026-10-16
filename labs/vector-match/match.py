#!/usr/bin/env python3
"""Casamento vetorial guiado pela legenda — laboratório (PlanVision).

O detector mora em ``python_worker/vector_legend_match.py`` (fonte única,
usada pelo worker com ``--vector-legend-match``). Este script só o roda nas
pranchas de exemplo e grava artefatos para inspeção visual.

Uso:
    .venv/bin/python -I labs/vector-match/match.py [PDF ...] [--out DIR]

Sem argumentos, roda nos PDFs de docs/. Para cada PDF grava em
labs/vector-match/out/<pdf-stem>/: detections.json, page.png, overlay.png,
summary.md. Determinístico, sem rede, sem LLM.
"""
from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import sys
import time
from collections import Counter
from pathlib import Path

import cv2
import numpy as np

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
MODULE_PATH = REPO / "python_worker" / "vector_legend_match.py"
_spec = importlib.util.spec_from_file_location("vector_legend_match", MODULE_PATH)
vlm = importlib.util.module_from_spec(_spec)
sys.modules["vector_legend_match"] = vlm
_spec.loader.exec_module(vlm)

DEFAULT_PDFS = [REPO / "docs/PLANTA_EXEMPLO.pdf", REPO / "docs/PLANTA_EXEMPLO_2.pdf",
                *sorted((REPO / "docs/planta_completa").glob("*.pdf"))]
RENDER_DPI = 100


def process(pdf: Path, out_root: Path) -> dict:
    started = time.perf_counter()
    page = vlm.pymupdf.open(str(pdf))[0]
    analysis = vlm.analyze_page(page)
    out_dir = out_root / pdf.stem
    out_dir.mkdir(parents=True, exist_ok=True)
    pix = page.get_pixmap(dpi=RENDER_DPI)
    pix.save(str(out_dir / "page.png"))
    detections = [vlm.detection_json(detection, analysis, f"d{index}") for index, detection in enumerate(analysis.detections, 1)]
    legend = vlm.rows_json(analysis, include_linetype=True, include_code=True)
    regions = vlm.regions_json(analysis)
    data = {
        "schema": vlm.SCHEMA,
        "pdf": str(pdf.relative_to(REPO)) if pdf.is_relative_to(REPO) else str(pdf),
        "inputSha256": hashlib.sha256(pdf.read_bytes()).hexdigest(),
        "pages": [{
            "pageNumber": 1, "image": "page.png", "imageWidth": pix.width, "imageHeight": pix.height,
            "regions": regions,
            "regionKinds": vlm.region_kinds_json(analysis),
            "sheetKind": analysis.sheet_kind, "sheetReason": analysis.sheet_reason,
            "vectorContent": analysis.content,
            "vectorLegendAvailable": analysis.matched,
            "vectorLegendReason": analysis.reason,
            "safetyLayers": analysis.safety_layers,
            "legend": legend,
            "detections": detections,
        }],
    }
    (out_dir / "detections.json").write_text(json.dumps(data, ensure_ascii=False, indent=1))
    draw_overlay(out_dir, pix, detections, legend, regions)
    elapsed = time.perf_counter() - started
    write_summary(out_dir, pdf, analysis, detections, elapsed)
    return {"pdf": pdf.name, "analysis": analysis, "detections": detections, "seconds": elapsed}


PALETTE = [(230, 25, 75), (60, 180, 75), (0, 130, 200), (245, 130, 48), (145, 30, 180),
           (70, 240, 240), (240, 50, 230), (210, 245, 60), (0, 128, 128), (170, 110, 40),
           (128, 0, 0), (0, 0, 128), (128, 128, 0), (255, 105, 180), (100, 100, 255),
           (0, 200, 120), (200, 120, 0), (120, 0, 200), (0, 90, 40), (180, 0, 90)]


def legend_color(legend_id):
    if not legend_id:
        return (120, 120, 120)
    return PALETTE[(int(legend_id[1:]) - 1) % len(PALETTE)]


def draw_overlay(out_dir, pix, detections, legend, regions):
    image = np.frombuffer(pix.samples, np.uint8).reshape(pix.h, pix.w, pix.n)[:, :, :3].copy()
    image = (image.astype(np.float32) * 0.55 + 255 * 0.45).astype(np.uint8)  # clareia o fundo
    width, height = pix.w, pix.h

    def px(box):
        return int(box[0] * width), int(box[1] * height), int(box[2] * width), int(box[3] * height)

    for region in regions["excluded"]:
        x0, y0, x1, y1 = px(region)
        cv2.rectangle(image, (x0, y0), (x1, y1), (160, 160, 160), 2)
        cv2.putText(image, "EXCLUIDO", (x0 + 4, y0 + 18), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (140, 140, 140), 2)
    for detection in detections:
        x0, y0, x1, y1 = px(detection["bbox"])
        color = legend_color(detection["legendId"])
        if detection["method"] == "layer-cluster" and not detection["legendId"]:
            color = (180, 0, 180) if detection.get("singleton") else (255, 0, 255)
        if detection["method"] == "red-text-code":
            cv2.circle(image, ((x0 + x1) // 2, (y0 + y1) // 2), max(x1 - x0, y1 - y0) // 2 + 4, color, 2)
        else:
            cv2.rectangle(image, (x0 - 3, y0 - 3), (x1 + 3, y1 + 3), color, 2)
        label = detection["legendId"] or ""
        if detection.get("code"):
            label = f"{label}:{detection['code']}" if label else detection["code"]
        if detection["method"] == "layer-cluster" and not detection["legendId"]:
            label = detection.get("clusterGroup") or "S"
        cv2.putText(image, label, (x0, y0 - 5), cv2.FONT_HERSHEY_SIMPLEX, 0.45, color, 1, cv2.LINE_AA)
    for row in legend:
        x0, y0, x1, y1 = px(row["bbox"])
        cv2.rectangle(image, (x0 - 2, y0 - 2), (x1 + 2, y1 + 2), legend_color(row["legendId"]), 2)
        cv2.putText(image, row["legendId"], (x0 - 40, y1), cv2.FONT_HERSHEY_SIMPLEX, 0.5, legend_color(row["legendId"]), 1, cv2.LINE_AA)
    cv2.imwrite(str(out_dir / "overlay.png"), image[:, :, ::-1])


def write_summary(out_dir, pdf, analysis, detections, elapsed):
    by_row = Counter((detection["legendId"], detection["method"]) for detection in detections)
    lines = [f"# {pdf.name}", ""]
    lines.append(f"- Tipo de folha: {analysis.sheet_kind} ({analysis.sheet_reason}); conteúdo: {analysis.content}")
    lines.append(f"- Trilha vetorial: {'executada' if analysis.matched else 'não executada (' + str(analysis.reason) + ')'}")
    if analysis.regions is not None:
        kinds = Counter(block.kind for block in analysis.regions.blocks if block.kind != "plan")
        lines.append(f"- Regiões excluídas: {dict(kinds)}")
    lines.append(f"- Camadas de segurança (heurística): {', '.join(analysis.safety_layers) or '—'}")
    methods = Counter(detection["method"] for detection in detections)
    lines.append(f"- Detecções: {len(detections)} ({dict(methods)})")
    lines += ["", "## Contagem por linha da legenda", "",
              "| id | texto | vector-match | códigos (texto) | clusters com rótulo | códigos anexados |",
              "|---|---|---:|---:|---:|---|"]
    for row in analysis.rows:
        attached = Counter(detection["code"] for detection in detections
                           if detection["legendId"] == row.legend_id and detection["method"] != "red-text-code" and detection.get("code"))
        kind = " *(tipo de linha: não contado)*" if row.kind == "linetype" else ""
        lines.append(
            f"| {row.legend_id} | {row.text[:70]}{kind} | {by_row[(row.legend_id, 'vector-match')]} | "
            f"{by_row[(row.legend_id, 'red-text-code')]} | {by_row[(row.legend_id, 'layer-cluster')]} | "
            + ", ".join(f"{code}×{count}" for code, count in sorted(attached.items())) + " |"
        )
    free = Counter(detection["code"] for detection in detections if detection["method"] == "red-text-code" and not detection["legendId"])
    lines += ["", "## Códigos vermelhos sem linha de legenda", "", ", ".join(f"{code}×{count}" for code, count in sorted(free.items())) or "—"]
    lines += ["", "## Clusters repetidos sem legenda (layer-cluster)", ""]
    if analysis.unmatched_groups:
        texts = {row.legend_id: row.text for row in analysis.rows}
        lines += ["| grupo | ocorrências | w×h (pt) | paths | camada | sugestão (só forma) |", "|---|---:|---|---:|---|---|"]
        for group in analysis.unmatched_groups:
            suggestion = "; ".join(f"{entry['legendId']} {texts.get(entry['legendId'], '')[:38]} ({entry['score']})" for entry in group["suggestions"]) or "—"
            lines.append(f"| {group['group']} | {group['count']} | {group['w']}×{group['h']} | {group['paths']} | {group['layer']} | {suggestion} |")
    else:
        lines.append("—")
    lines += ["", f"Clusters isolados emitidos com `singleton: true`: {analysis.singletons}"]
    special = [detection for detection in detections if detection.get("tieBreak") or detection.get("conflict")]
    if special:
        lines += ["", "## Desempates e conflitos", ""]
        lines += [f"- {detection['id']} {detection['legendId']} {detection.get('code')}: {detection.get('tieBreak')} {detection.get('conflict')}" for detection in special]
    lines += ["", "## Tempos", "", " · ".join(f"{key}: {value:.0f} ms" for key, value in analysis.timings.items()) + f" · total: {elapsed:.2f} s", ""]
    (out_dir / "summary.md").write_text("\n".join(lines))


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("pdfs", nargs="*", type=Path)
    parser.add_argument("--out", type=Path, default=HERE / "out")
    args = parser.parse_args(argv)
    for pdf in [path.resolve() for path in args.pdfs] or DEFAULT_PDFS:
        result = process(pdf, args.out)
        counts = Counter(detection["method"] for detection in result["detections"])
        analysis = result["analysis"]
        state = "ok" if analysis.matched else analysis.reason
        print(f"{pdf.name}: {state} | vector-match {counts['vector-match']} | codes {counts['red-text-code']} "
              f"| clusters {counts['layer-cluster']} ({len(analysis.unmatched_groups)} grupos) | {result['seconds']:.1f}s")


if __name__ == "__main__":
    main()
