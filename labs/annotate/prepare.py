#!/usr/bin/env python
"""Prepara uma sessão de anotação humana do PlanVision.

Uso:
  /home/aylons1/planvision/.venv/bin/python -I labs/annotate/prepare.py docs/PLANTA_EXEMPLO.pdf \
      [--proposals labs/vector-match/out/PLANTA_EXEMPLO/detections.json] [--dpi 150] [--catalog caminho/catalog-snapshot.json]

Gera labs/annotate/sessions/<stem>/{session.json,page-001.png,...}.
"""
import argparse
import glob
import hashlib
import json
import os
import re
import sys
import unicodedata

import pymupdf

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, "..", ".."))


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def norm_text(s):
    s = unicodedata.normalize("NFD", str(s or "").lower())
    s = "".join(c for c in s if unicodedata.category(c) != "Mn")
    return re.sub(r"[^a-z0-9]+", " ", s).strip()


def latest_catalog():
    files = glob.glob(os.path.join(REPO, "data", "jobs", "*", "artifacts", "catalog-snapshot.json"))
    if not files:
        sys.exit("Nenhum catalog-snapshot.json encontrado em data/jobs/*/artifacts/. Use --catalog.")
    return max(files, key=os.path.getmtime)


def suggest_item(legend_text, items):
    """Sugestão simples: nome/alias do catálogo contido no texto da legenda (ou igual). Só se único."""
    t = norm_text(legend_text)
    if not t:
        return ""
    hits = set()
    for it in items:
        names = [it["name"]] + list(it.get("aliases") or [])
        for n in names:
            nn = norm_text(n)
            if nn and (nn == t or (len(nn) >= 6 and nn in t)):
                hits.add(it["id"])
    return hits.pop() if len(hits) == 1 else ""


def box_from_bbox(b):
    x0, y0, x1, y1 = [min(1.0, max(0.0, float(v))) for v in b]
    return {"x": x0, "y": y0, "width": max(0.0, x1 - x0), "height": max(0.0, y1 - y0)}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("pdf")
    ap.add_argument("--proposals")
    ap.add_argument("--dpi", type=int, default=150)
    ap.add_argument("--catalog")
    args = ap.parse_args()

    pdf_path = os.path.abspath(args.pdf)
    stem = os.path.splitext(os.path.basename(pdf_path))[0]
    out_dir = os.path.join(HERE, "sessions", stem)
    os.makedirs(out_dir, exist_ok=True)

    cat_path = os.path.abspath(args.catalog) if args.catalog else latest_catalog()
    with open(cat_path, encoding="utf-8") as f:
        cat = json.load(f)
    items = [{"id": i["id"], "name": i.get("name", i["id"]), "category": i.get("category", ""),
              "aliases": i.get("aliases", [])} for i in cat["items"]]

    proposals = None
    if args.proposals:
        with open(args.proposals, encoding="utf-8") as f:
            proposals = json.load(f)
    else:
        auto = os.path.join(REPO, "labs", "vector-match", "out", stem, "detections.json")
        if os.path.exists(auto):
            print(f"[aviso] {auto} existe mas não foi usado; passe --proposals para incluí-lo.")

    doc = pymupdf.open(pdf_path)
    sha = sha256_file(pdf_path)
    pages = []
    drafts = []
    exclusions = []
    prop_pages = {p["pageNumber"]: p for p in (proposals or {}).get("pages", [])}
    if proposals and proposals.get("inputSha256") and proposals["inputSha256"] != sha:
        sys.exit("O inputSha256 das propostas não coincide com o PDF informado.")

    for page in doc:
        n = page.number + 1
        img_name = f"page-{n:03d}.png"
        pix = page.get_pixmap(dpi=args.dpi)  # aplica a rotação da página (como a pessoa vê)
        pix.save(os.path.join(out_dir, img_name))
        disp = page.rect
        W, H = float(disp.width), float(disp.height)
        dm = page.derotation_matrix
        orig_rect = disp * dm
        OW, OH = float(orig_rect.width), float(orig_rect.height)

        def to_orig(u, v):
            p = pymupdf.Point(u * W, v * H) * dm
            return ((p.x - orig_rect.x0) / OW, (p.y - orig_rect.y0) / OH)

        o = to_orig(0, 0)
        ux = to_orig(1, 0)
        vy = to_orig(0, 1)
        # xo = a*u + c*v + e ; yo = b*u + d*v + f
        affine = [ux[0] - o[0], ux[1] - o[1], vy[0] - o[0], vy[1] - o[1], o[0], o[1]]
        pages.append({
            "pageNumber": n, "image": img_name,
            "imageWidth": pix.width, "imageHeight": pix.height, "dpi": args.dpi,
            "rotation": int(page.rotation),
            "displayedSizePt": {"width": W, "height": H},
            "originalSizePt": {"width": OW, "height": OH},
            "displayedToOriginal": [round(v, 12) for v in affine],
        })

        pp = prop_pages.get(n)
        if pp:
            legend_text = {l["legendId"]: l.get("text", "") for l in pp.get("legend", [])}
            for d in pp.get("detections", []):
                bx = box_from_bbox(d["bbox"])
                if bx["width"] <= 0 or bx["height"] <= 0:
                    continue
                lt = legend_text.get(d.get("legendId"), "")
                drafts.append({
                    "id": f"p{n}-{d['id']}", "pageNumber": n, "bbox": bx,
                    "status": "pending", "itemId": "",
                    "suggestedItemId": suggest_item(lt, items),  # apenas sugestão; humano decide
                    "proposal": {"legendId": d.get("legendId"), "code": d.get("code"),
                                 "legendText": lt, "method": d.get("method"),
                                 "score": d.get("score"), "layer": d.get("layer")},
                })
            regs = pp.get("regions") or {}
            regions = list(regs.get("excluded") or [])
            if regs.get("legend"):
                regions.append(regs["legend"])
            for i, r in enumerate(regions):
                exclusions.append({"id": f"p{n}-x{i + 1}", "pageNumber": n, "bbox": box_from_bbox(r)})

    session = {
        "schema": "planvision.annotation-session.v0",
        "stem": stem,
        "sessionDir": f"sessions/{stem}",
        "pdf": os.path.relpath(pdf_path, REPO) if pdf_path.startswith(REPO) else pdf_path,
        "inputSha256": sha,
        "pages": pages,
        "catalog": {"version": cat["version"], "source": os.path.relpath(cat_path, REPO), "items": items},
        "proposalsSource": os.path.relpath(os.path.abspath(args.proposals), REPO) if args.proposals else None,
        "drafts": drafts,
        "excludedRegions": exclusions,
    }
    with open(os.path.join(out_dir, "session.json"), "w", encoding="utf-8") as f:
        json.dump(session, f, ensure_ascii=False, indent=1)
    print(f"Sessão: {out_dir}/session.json  páginas={len(pages)} rascunhos={len(drafts)} catálogo={cat['version']} ({len(items)} itens)")
    print(f"Abrir: http://localhost:8765/index.html?session=sessions/{stem}/session.json")


if __name__ == "__main__":
    main()
