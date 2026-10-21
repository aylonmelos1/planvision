import json
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from python_worker import planvision_pdf as worker
from python_worker.planvision_pdf import (
    TextSpan,
    exclude_findings_in_regions,
    exclude_legacy_in_regions,
    make_exclusions,
    suppress_legacy_overlaps,
)

ROOT = Path(__file__).resolve().parent.parent
WORKER = Path(__file__).resolve().with_name("planvision_pdf.py")
CATALOG = ROOT / "data" / "catalog" / "it4-items.json"
PLANTA_EXEMPLO = ROOT / "docs" / "PLANTA_EXEMPLO.pdf"
ISOMETRICO = ROOT / "docs" / "planta_completa" / "APART HOTEL DA PRAIA 09.10.pdf"
VECTOR_PAGE_KEYS = {"vectorContent", "vectorLegendAvailable", "vectorLegend", "vectorLegendReason", "vectorLegendStats"}
POPPLER = shutil.which("pdftohtml") is not None and shutil.which("pdftoppm") is not None


class MakeExclusionsTests(unittest.TestCase):
    def test_layout_positions_do_not_remove_regions_before_content_segmentation(self):
        spans = [
            TextSpan("LEGENDA", left=90, top=820, width=80, height=20),
            TextSpan("S9", left=930, top=870, width=25, height=15),
            TextSpan("PROJETO", left=930, top=960, width=60, height=15),
            TextSpan("KITCHEN", left=100, top=300, width=75, height=20, color="rapidocr"),
        ]

        exclusions, legend_spans = make_exclusions(spans, width=1000, height=1000)

        self.assertEqual(exclusions, [])
        self.assertEqual(legend_spans, [])


def _tile(method, x, y, width=0.01, height=0.01):
    return {
        "id": f"{method}-{x}-{y}",
        "x": x - 0.02, "y": y - 0.02, "width": 0.05, "height": 0.05,
        "candidateBbox": {"x": x, "y": y, "width": width, "height": height, "coordinateSpace": "normalized"},
        "detectionMethod": method,
    }


class LegacyOverlapSuppressionTests(unittest.TestCase):
    """Regra 2 do adendo: tiles antigos sobrepostos a uma detecção vetorial saem."""

    vector_boxes = [(0.50, 0.50, 0.52, 0.52)]

    def test_centro_dentro_da_deteccao_vetorial_sai(self):
        kept, dropped = suppress_legacy_overlaps([_tile("project_code", 0.505, 0.505)], self.vector_boxes)
        self.assertEqual((kept, dropped), ([], 1))

    def test_iou_alto_sai_mesmo_com_centro_fora(self):
        # centro x = 0,4995 (fora da caixa vetorial), IoU ≈ 0,31
        shifted = _tile("pdf_vector_geometry", 0.4895, 0.50, width=0.02, height=0.02)
        kept, dropped = suppress_legacy_overlaps([shifted], self.vector_boxes)
        self.assertEqual((kept, dropped), ([], 1))
        # mesmo deslocamento maior: IoU ≈ 0,25 < 0,3 e centro fora -> fica
        farther = _tile("pdf_vector_geometry", 0.488, 0.50, width=0.02, height=0.02)
        kept, dropped = suppress_legacy_overlaps([farther], self.vector_boxes)
        self.assertEqual((kept, dropped), ([farther], 0))

    def test_mesmo_codigo_perto_sai_mesmo_sem_sobreposicao(self):
        # rótulo HID-03 antigo a ~10 pt do hidrante vetorial que carrega o mesmo código
        legacy = _tile("project_code", 0.5215, 0.505)
        legacy["anchorText"] = "HID-03"
        page = (3370.0, 2384.0)
        kept, dropped = suppress_legacy_overlaps([legacy], self.vector_boxes, [("HID 03", self.vector_boxes[0])], page)
        self.assertEqual((kept, dropped), ([], 1))
        other_code = dict(legacy, anchorText="HID-04")
        kept, dropped = suppress_legacy_overlaps([other_code], self.vector_boxes, [("HID 03", self.vector_boxes[0])], page)
        self.assertEqual((kept, dropped), ([other_code], 0))
        far = _tile("project_code", 0.60, 0.505)
        far["anchorText"] = "HID-03"
        kept, dropped = suppress_legacy_overlaps([far], self.vector_boxes, [("HID 03", self.vector_boxes[0])], page)
        self.assertEqual((kept, dropped), ([far], 0))

    def test_tile_distante_e_outras_trilhas_ficam(self):
        far = _tile("safety_color", 0.10, 0.10)
        vector = _tile("vector_legend_match", 0.505, 0.505)
        focus = {"id": "p001-f01", "x": 0.5, "y": 0.5, "width": 0.01, "height": 0.01}
        kept, dropped = suppress_legacy_overlaps([far, vector, focus], self.vector_boxes)
        self.assertEqual(dropped, 0)
        self.assertEqual(kept, [far, vector, focus])


class LegacyRegionExclusionTests(unittest.TestCase):
    """Adendo, regra 4: com a trilha vetorial disponível, tile/achado antigo com
    centro em legenda, detalhe, notas, carimbo ou fora da moldura sai."""

    regions = [(0.80, 0.00, 1.00, 0.30), (0.00, 0.95, 1.00, 1.00)]

    def test_tile_antigo_dentro_de_regiao_excluida_sai(self):
        inside = _tile("safety_color", 0.90, 0.10)
        margin = _tile("project_code", 0.40, 0.97)
        plan = _tile("pdf_vector_geometry", 0.40, 0.40)
        vector = _tile("vector_legend_match", 0.90, 0.10)
        focus = {"id": "p001-f01", "x": 0.85, "y": 0.05, "width": 0.01, "height": 0.01}
        kept, dropped = exclude_legacy_in_regions([inside, margin, plan, vector, focus], self.regions)
        self.assertEqual(dropped, 2)
        self.assertEqual(kept, [plan, vector, focus])

    def test_achado_de_base_dentro_de_regiao_excluida_sai(self):
        legend_label = {"pageNumber": 1, "itemId": "hidrante_simples", "bbox": {"x": 0.9, "y": 0.1, "width": 0.01, "height": 0.01}}
        plan_label = {"pageNumber": 1, "itemId": "hidrante_simples", "bbox": {"x": 0.3, "y": 0.3, "width": 0.01, "height": 0.01}}
        kept, dropped = exclude_findings_in_regions([legend_label, plan_label], self.regions)
        self.assertEqual((kept, dropped), ([plan_label], 1))


def run_worker(pdf: Path, workdir: Path, *extra: str) -> dict:
    output = workdir / "inspection.json"
    subprocess.run(
        [sys.executable, "-I", str(WORKER), "--input", str(pdf), "--output", str(output),
         "--preview-dir", str(workdir / "previews"), "--catalog", str(CATALOG), *extra],
        check=True, capture_output=True, text=True, timeout=600,
    )
    payload = json.loads(output.read_text(encoding="utf-8"))
    if payload.get("schema_version") != "planvision.worker-output.v1":
        raise AssertionError("worker output is missing its schema version")
    return payload


class WorkerOutputContractTests(unittest.TestCase):
    def test_success_output_has_versioned_schema(self):
        payload = worker.worker_output_payload({}, [], [], set(), [], "baseline-vector-cv")
        self.assertEqual(payload["schema_version"], "planvision.worker-output.v1")
        self.assertEqual(payload["provider"], "baseline-vector-cv")

    def test_worker_error_is_written_as_versioned_json(self):
        with tempfile.TemporaryDirectory(prefix="planvision-worker-error-") as temporary:
            output = Path(temporary) / "nested" / "inspection.json"
            worker.write_worker_error(str(output), ValueError("PDF protegido por senha não é suportado"))
            payload = json.loads(output.read_text(encoding="utf-8"))
        self.assertEqual(payload["schema_version"], "planvision.worker-output.v1")
        self.assertEqual(payload["error"]["code"], "PDF_ENCRYPTED")
        self.assertIn("protegido por senha", payload["error"]["message"])

    def test_timeouts_are_marked_retryable_by_code(self):
        payload = worker.worker_error_payload(subprocess.TimeoutExpired(["pdfinfo", "planta.pdf"], 1))
        self.assertEqual(payload["schema_version"], "planvision.worker-output.v1")
        self.assertEqual(payload["error"]["code"], "TIMEOUT")

    def test_cli_writes_structured_error_when_pdf_cannot_be_read(self):
        with tempfile.TemporaryDirectory(prefix="planvision-worker-cli-error-") as temporary:
            output = Path(temporary) / "inspection.json"
            missing_pdf = Path(temporary) / "missing.pdf"
            arguments = [str(WORKER), "--input", str(missing_pdf), "--output", str(output), "--preview-dir", str(Path(temporary) / "previews"), "--catalog", str(CATALOG)]
            with mock.patch.object(sys, "argv", arguments):
                result = worker.main()
            payload = json.loads(output.read_text(encoding="utf-8"))
        self.assertEqual(result, 1)
        self.assertEqual(payload["schema_version"], "planvision.worker-output.v1")
        self.assertEqual(payload["error"]["code"], "PDF_UNREADABLE")


@unittest.skipUnless(POPPLER and PLANTA_EXEMPLO.exists() and CATALOG.exists(), "poppler/PDF de exemplo ausentes")
class VectorLegendFlagTests(unittest.TestCase):
    def test_sem_a_flag_nada_muda_e_com_a_flag_so_entram_campos_novos(self):
        with tempfile.TemporaryDirectory(prefix="planvision-flag-") as temporary:
            workdir = Path(temporary)
            without_flag = run_worker(PLANTA_EXEMPLO, workdir, "--layout-only")
            with_flag = run_worker(PLANTA_EXEMPLO, workdir, "--layout-only", "--vector-legend-match")
        for page in without_flag["pages"]:
            self.assertFalse(VECTOR_PAGE_KEYS & set(page))
        page = with_flag["pages"][0]
        self.assertEqual(page["vectorContent"]["kind"], "vector")
        self.assertTrue(page["vectorLegendAvailable"])
        self.assertEqual(len(page["vectorLegend"]["rows"]), 20)
        self.assertEqual(len(page["vectorLegend"]["regions"]["legend"]), 4)
        stripped = json.loads(json.dumps(with_flag))
        for item in stripped["pages"]:
            for key in VECTOR_PAGE_KEYS:
                item.pop(key, None)
        self.assertEqual(stripped, without_flag)

    @unittest.skipUnless(ISOMETRICO.exists(), "prancha 09.10 ausente")
    def test_isometrico_vira_detalhe_sem_nada_contavel(self):
        with tempfile.TemporaryDirectory(prefix="planvision-iso-") as temporary:
            result = run_worker(ISOMETRICO, Path(temporary), "--layout-only", "--vector-legend-match")
        page = result["pages"][0]
        self.assertEqual(page["sheetType"], "detail")
        self.assertFalse(page["vectorLegendAvailable"])
        self.assertEqual(page["vectorLegendReason"], "isometric_sheet")
        self.assertFalse(page.get("visionTiles"))
        self.assertTrue(any("isométrica" in warning for warning in result["warnings"]))


@unittest.skipUnless(POPPLER and PLANTA_EXEMPLO.exists() and CATALOG.exists() and worker.pdf_vector is not None,
                     "poppler/PyMuPDF/PDF de exemplo ausentes")
class VectorLaneIndependentOfSheetTypeTests(unittest.TestCase):
    """Com a flag, o casamento roda em toda página elegível listada, mesmo que a
    classificação local (ou o Muse) não a tenha tratado como planta."""

    def test_pagina_nao_planta_ainda_recebe_tiles_vetoriais(self):
        with tempfile.TemporaryDirectory(prefix="planvision-nonplan-") as temporary:
            workdir = Path(temporary)
            xml = workdir / "document.xml"
            worker.run(["pdftohtml", "-xml", "-hidden", "-i", "-nodrm", str(PLANTA_EXEMPLO), str(xml)])
            page = worker.parse_xml(xml)[0]
            document = worker.pdf_vector.open(str(PLANTA_EXEMPLO))
            try:
                warnings: list[str] = []
                with mock.patch.object(worker, "classify_sheet", return_value="detail"):
                    output, findings = worker.process_page(
                        page, str(PLANTA_EXEMPLO), workdir / "previews", worker.load_catalog(str(CATALOG)),
                        warnings, 108, 180, document.load_page(0), layout_only=False, force_plan=False,
                        vector_legend_match=True,
                    )
            finally:
                document.close()
            tiles = output.get("visionTiles") or []
            self.assertEqual(output["sheetType"], "detail")
            self.assertTrue(output["vectorLegendAvailable"])
            self.assertNotIn("vectorLegendReason", output)
            self.assertEqual(findings, [])
            self.assertEqual(len(tiles), 84)
            self.assertTrue(all(tile["detectionMethod"] == "vector_legend_match" for tile in tiles))
            ids = [tile["id"] for tile in tiles]
            self.assertEqual(len(ids), len(set(ids)))
            self.assertTrue(all(re.fullmatch(r"p001-v\d{3}", tile_id) for tile_id in ids))
            rows = {row["legendId"] for row in output["vectorLegend"]["rows"]}
            self.assertTrue(all(row["kind"] == "symbol" for row in output["vectorLegend"]["rows"]))
            for tile in tiles:
                box = tile["candidateBbox"]
                self.assertTrue(0.0 <= box["x"] <= 1.0 and 0.0 <= box["y"] <= 1.0)
                self.assertIn(tile["candidateKind"], {"point", "line_area"})
                self.assertIn(tile["matchMethod"], {"vector-match", "red-text-code", "layer-cluster"})
                if "legendId" in tile:
                    self.assertIn(tile["legendId"], rows)
                    self.assertFalse(tile["legendId"].startswith("code:"))
                    self.assertTrue(0.0 <= tile["legendMatchScore"] <= 1.0)
                if tile["matchMethod"] == "red-text-code" and "legendId" not in tile:
                    self.assertTrue(tile["anchorText"])
            counts = {}
            for tile in tiles:
                counts[tile["matchMethod"]] = counts.get(tile["matchMethod"], 0) + 1
            self.assertEqual(counts, {"vector-match": 12, "red-text-code": 44, "layer-cluster": 28})
            groups = {tile.get("clusterGroupId") for tile in tiles if tile["matchMethod"] == "layer-cluster"}
            # a caixa U3 que envolvia o acionador casado é o mesmo objeto: saiu
            self.assertEqual(groups, {"U1", "U2", None})
            self.assertEqual(sum(bool(tile.get("singleton")) for tile in tiles), 1)


@unittest.skipUnless(POPPLER and PLANTA_EXEMPLO.exists() and CATALOG.exists() and worker.pdf_vector is not None,
                     "poppler/PyMuPDF/PDF de exemplo ausentes")
class VectorLanePlanPageTests(unittest.TestCase):
    """Regressão do comportamento atual — não é ground truth.

    Na PLANTA_EXEMPLO com a flag: 54 tiles antigos saem por sobreposição a uma
    detecção vetorial e os 66 restantes (safety_color/pdf_vector_geometry na
    legenda, nos detalhes e no carimbo) saem por estarem em região excluída;
    não sobra nenhum tile antigo."""

    def test_planta_exemplo_sem_tiles_antigos_restantes(self):
        with tempfile.TemporaryDirectory(prefix="planvision-plan-") as temporary:
            workdir = Path(temporary)
            xml = workdir / "document.xml"
            worker.run(["pdftohtml", "-xml", "-hidden", "-i", "-nodrm", str(PLANTA_EXEMPLO), str(xml)])
            page = worker.parse_xml(xml)[0]
            document = worker.pdf_vector.open(str(PLANTA_EXEMPLO))
            try:
                output, findings = worker.process_page(
                    page, str(PLANTA_EXEMPLO), workdir / "previews", worker.load_catalog(str(CATALOG)),
                    [], 108, 180, document.load_page(0), layout_only=False, force_plan=True,
                    vector_legend_match=True,
                )
            finally:
                document.close()
        tiles = output.get("visionTiles") or []
        legacy = [tile for tile in tiles if tile["detectionMethod"] != "vector_legend_match"]
        stats = output["vectorLegendStats"]
        self.assertTrue(output["vectorLegendAvailable"])
        self.assertEqual(len(tiles) - len(legacy), 84)
        self.assertEqual(legacy, [])
        self.assertEqual(stats["legacyTilesSuppressed"], 54)
        self.assertEqual(stats["legacyTilesExcludedByRegion"], 66)
        self.assertEqual(stats["findingsExcludedByRegion"], 0)
        self.assertEqual(findings, [])


if __name__ == "__main__":
    unittest.main()
