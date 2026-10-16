"""Testes da trilha vetorial guiada pela legenda (python_worker/vector_legend_match.py).

Rodar a partir da raiz do repositório:
    .venv/bin/python -I -m unittest discover -s python_worker -t . -p "test_*.py"

As classes ``Regressao*`` fixam o comportamento ATUAL nas pranchas de
exemplo: são regressão, não gabarito (ground truth). Se uma melhoria do
detector mudar uma contagem, atualize o número conscientemente.
"""

from __future__ import annotations

import unittest
from collections import Counter
from pathlib import Path

import numpy as np

from python_worker import vector_legend_match as vlm

ROOT = Path(__file__).resolve().parent.parent
PLANTA_EXEMPLO = ROOT / "docs" / "PLANTA_EXEMPLO.pdf"
COMPLETA = ROOT / "docs" / "planta_completa"


def open_page(path: Path):
    return vlm.pymupdf.open(str(path))[0]


def vector_match_counts(analysis: vlm.PageAnalysis) -> Counter:
    texts = {row.legend_id: row.text for row in analysis.rows}
    return Counter(texts[detection.legend_id] for detection in analysis.detections if detection.method == "vector-match")


@unittest.skipUnless(PLANTA_EXEMPLO.exists(), "docs/PLANTA_EXEMPLO.pdf ausente")
class RegressaoPlantaExemploTests(unittest.TestCase):
    """Regressão do comportamento atual — não é ground truth."""

    @classmethod
    def setUpClass(cls):
        cls.analysis = vlm.analyze_page(open_page(PLANTA_EXEMPLO))

    def test_pagina_vetorial_com_legenda_elegivel(self):
        self.assertEqual(self.analysis.content["kind"], "vector")
        self.assertEqual(self.analysis.sheet_kind, "plan")
        self.assertTrue(self.analysis.eligible)
        self.assertIsNotNone(self.analysis.regions.legend)
        self.assertEqual(sum(row.kind == "symbol" for row in self.analysis.rows), 20)

    def test_contagem_por_linha_da_legenda(self):
        counts = vector_match_counts(self.analysis)
        self.assertEqual(sum(counts.values()), 12)
        self.assertEqual(counts["EXTINTOR PORTÁTIL DE PÓ DO TIPO ABC - CAP. 4Kg"], 4)
        self.assertEqual(counts["HIDRANTE SIMPLES"], 4)
        self.assertEqual(counts["ACIONADOR MANUAL DO SISTEMA DE DETECÇÃO E ALARME"], 4)

    def test_codigos_vermelhos_e_rotulos_anexados(self):
        codes = [detection for detection in self.analysis.detections if detection.method == "red-text-code"]
        self.assertEqual(len(codes), 44)
        attached = sorted(detection.code for detection in self.analysis.detections
                          if detection.method == "vector-match" and detection.code)
        self.assertEqual(attached, ["HID-17", "HID-18", "HID-19", "HID-20"])

    def test_clusters_sem_legenda(self):
        groups = {group["group"]: group["count"] for group in self.analysis.unmatched_groups}
        self.assertEqual(groups["U1"], 14)
        self.assertEqual(groups["U2"], 13)
        self.assertNotIn("U3", groups)   # caixa do acionador = mesmo objeto do casamento
        self.assertEqual(sum(detection.method == "layer-cluster" for detection in self.analysis.detections), 28)
        clusters = [detection for detection in self.analysis.detections if detection.method == "layer-cluster"]
        self.assertTrue(all(detection.legend_id is None for detection in clusters))

    def test_saida_normalizada(self):
        rows = vlm.rows_json(self.analysis)
        self.assertTrue(all(0.0 <= value <= 1.0 for row in rows for value in row["bbox"]))
        regions = vlm.regions_json(self.analysis)
        self.assertEqual(len(regions["legend"]), 4)
        self.assertTrue(regions["excluded"])


@unittest.skipUnless((COMPLETA / "APART HOTEL DA PRAIA 05.10.pdf").exists(), "prancha 05.10 ausente")
class RegressaoDesempatePorCodigoTests(unittest.TestCase):
    """Regressão do comportamento atual — não é ground truth.

    Na 05.10 o hidrante HID-02 casava melhor com "ACIONADOR DE BOMBA"; o
    rótulo HID vizinho reconfirma a linha HIDRANTE no mesmo lugar."""

    @classmethod
    def setUpClass(cls):
        cls.analysis = vlm.analyze_page(open_page(COMPLETA / "APART HOTEL DA PRAIA 05.10.pdf"))

    def test_hid02_vira_hidrante(self):
        counts = vector_match_counts(self.analysis)
        self.assertEqual(counts["HIDRANTE SIMPLES"], 5)
        self.assertEqual(counts["ACIONADOR DE BOMBA DE INCÊNDIO"], 0)
        hid02 = next(detection for detection in self.analysis.detections if detection.code == "HID-02")
        self.assertEqual(hid02.method, "vector-match")
        self.assertEqual(hid02.tie_break, "code-prefix")
        self.assertLessEqual(hid02.legend_score, vlm.TIE_BREAK_SCORE_CAP)


class FolhasNaoContaveisTests(unittest.TestCase):
    @unittest.skipUnless((COMPLETA / "APART HOTEL DA PRAIA 09.10.pdf").exists(), "prancha 09.10 ausente")
    def test_isometrico_nao_gera_deteccoes(self):
        analysis = vlm.analyze_page(open_page(COMPLETA / "APART HOTEL DA PRAIA 09.10.pdf"))
        self.assertEqual(analysis.sheet_kind, "isometric")
        self.assertFalse(analysis.eligible)
        self.assertEqual(analysis.reason, "isometric_sheet")
        self.assertEqual(analysis.detections, [])

    @unittest.skipUnless((COMPLETA / "APART HOTEL DA PRAIA 10.10.pdf").exists(), "prancha 10.10 ausente")
    def test_folha_de_detalhes_nao_gera_deteccoes(self):
        analysis = vlm.analyze_page(open_page(COMPLETA / "APART HOTEL DA PRAIA 10.10.pdf"))
        self.assertEqual(analysis.sheet_kind, "detail")
        self.assertEqual(analysis.reason, "detail_sheet")
        self.assertEqual(analysis.detections, [])

    def test_geometria_isometrica_sem_carimbo(self):
        # 30 segmentos a 30°/150° e 10 ortogonais, sem carimbo nem regiões
        polys = []
        for index in range(15):
            start = np.array([10.0 * index, 0.0])
            polys.append(np.vstack([start, start + 20 * np.array([np.cos(np.radians(30)), np.sin(np.radians(30))])]))
            polys.append(np.vstack([start, start + 20 * np.array([np.cos(np.radians(150)), np.sin(np.radians(150))])]))
        for index in range(10):
            polys.append(np.array([[0.0, 5.0 * index], [20.0, 5.0 * index]]))
        prims = [vlm.Prim(idx=i, polys=[poly], closed=[False], fill=False, stroke=True, color=(1, 0, 0), fill_color=None,
                          layer="", bbox=np.array([poly[:, 0].min(), poly[:, 1].min(), poly[:, 0].max(), poly[:, 1].max()]),
                          n_line=1) for i, poly in enumerate(polys)]
        regions = vlm.Regions(1000.0, 1000.0, [], None, [], [])
        self.assertGreater(vlm.isometric_share(prims, regions), 0.5)
        self.assertEqual(vlm.classify_vector_sheet(prims, regions)[0], "isometric")


def _row(legend_id: str, text: str, kind: str = "symbol", code: str | None = None) -> vlm.LegendRow:
    return vlm.LegendRow(legend_id=legend_id, text=text, text_bbox=np.array([0, 0, 10, 2.0]), code=code, kind=kind)


def _code(code: str, x: float, y: float, balloon: bool) -> vlm.CodeHit:
    text_box = np.array([x - 4, y - 2, x + 4, y + 2])
    box = np.array([x - 6, y - 6, x + 6, y + 6]) if balloon else text_box
    return vlm.CodeHit(code=code, text_bbox=text_box, bbox=box, balloon=balloon)


class AnexacaoDeCodigosTests(unittest.TestCase):
    rows = [_row("L1", "HIDRANTE SIMPLES"), _row("L2", "EXTINTOR PORTÁTIL DE PÓ"), _row("L3", "S1 — SAÍDA", "code", "S1")]

    def cluster(self) -> vlm.Detection:
        return vlm.Detection(method="layer-cluster", bbox=np.array([100.0, 100.0, 112.0, 110.0]), cluster_group="U1")

    def test_rotulo_solto_vai_para_o_cluster_vizinho(self):
        cluster = self.cluster()
        free = vlm.attach_codes([cluster], [_code("HID-1", 106, 116, balloon=False)], self.rows, hosts_methods=("layer-cluster",))
        self.assertEqual(free, [])
        self.assertEqual(cluster.code, "HID-1")
        self.assertEqual(cluster.legend_id, "L1")
        self.assertEqual(cluster.linked_by, "label")
        self.assertLess(cluster.legend_score, 1.0)

    def test_balao_de_sinalizacao_continua_item_proprio(self):
        cluster = self.cluster()
        hit = _code("S1", 106, 118, balloon=True)
        free = vlm.attach_codes([cluster], [hit], self.rows, hosts_methods=("layer-cluster",))
        self.assertEqual(free, [hit])
        self.assertIsNone(cluster.code)
        self.assertFalse(vlm.is_tag(hit, self.rows))

    def test_rotulo_longe_nao_e_anexado(self):
        cluster = self.cluster()
        hit = _code("HID-1", 300, 300, balloon=False)
        self.assertEqual(vlm.attach_codes([cluster], [hit], self.rows, hosts_methods=("layer-cluster",)), [hit])
        self.assertIsNone(cluster.code)

    def test_desempate_pelo_prefixo_confirmado(self):
        detection = vlm.Detection(method="vector-match", bbox=np.array([100.0, 100.0, 112.0, 110.0]), legend_id="L2", score=0.95, legend_score=0.95)
        confirmed = vlm.Match(legend_id="L1", bbox=np.array([99.0, 98.0, 113.0, 110.0]), score=0.9, recall=0.9, precision=0.9,
                              rotation=90, mirrored=False, scale=1.0, layer=None, anchor_idx=0)
        free = vlm.attach_codes([detection], [_code("HID-1", 106, 116, balloon=False)], self.rows, verify_row=lambda row, det: confirmed)
        self.assertEqual(free, [])
        self.assertEqual(detection.legend_id, "L1")
        self.assertEqual(detection.tie_break, "code-prefix")
        self.assertEqual(detection.conflict["previousLegendId"], "L2")
        self.assertLessEqual(detection.legend_score, vlm.TIE_BREAK_SCORE_CAP)

    def test_desempate_nao_confirmado_reduz_confianca(self):
        detection = vlm.Detection(method="vector-match", bbox=np.array([100.0, 100.0, 112.0, 110.0]), legend_id="L2", score=0.95, legend_score=0.95)
        vlm.attach_codes([detection], [_code("HID-1", 106, 116, balloon=False)], self.rows, verify_row=lambda row, det: None)
        self.assertEqual(detection.legend_id, "L2")
        self.assertEqual(detection.code, "HID-1")
        self.assertEqual(detection.conflict["labelLegendId"], "L1")
        self.assertLessEqual(detection.legend_score, 0.5)

    def test_codigo_de_tabela_fica_sem_linha_e_com_descricao(self):
        rows = self.rows[:2] + [vlm.LegendRow(legend_id="L3", text="S1 — SÍMBOLO: RETANGULAR", text_bbox=np.zeros(4),
                                              code="S1", kind="code", description="SÍMBOLO: RETANGULAR")]
        detection = vlm.code_detection(_code("S1", 50, 50, balloon=True), rows)
        self.assertIsNone(detection.legend_id)
        self.assertIsNone(detection.legend_score)
        self.assertEqual(detection.code_description, "SÍMBOLO: RETANGULAR")
        hid = vlm.code_detection(_code("HID-7", 50, 50, balloon=False), rows)
        self.assertEqual(hid.legend_id, "L1")
        self.assertEqual(hid.legend_score, 0.7)

    def test_cluster_que_envolve_simbolo_casado_sai(self):
        # U3 (13,6 × 12 pt) envolvendo um acionador casado (7,6 × 8,8 pt): 0,41
        # da área do cluster, mas 100% da caixa menor -> mesmo objeto
        match = vlm.Detection(method="vector-match", bbox=np.array([103.0, 101.0, 110.6, 109.8]), legend_id="L2", score=0.85)
        cluster = vlm.Detection(method="layer-cluster", bbox=np.array([100.0, 100.0, 113.6, 112.0]), cluster_group="U3")
        self.assertLess(vlm.box_overlap_frac(cluster.bbox, match.bbox), 0.5)
        self.assertEqual(vlm.dedupe_across_methods([cluster, match]), [match])

    def test_objetos_vizinhos_continuam_separados(self):
        a = vlm.Detection(method="vector-match", bbox=np.array([0.0, 0.0, 8.0, 9.0]), legend_id="L2")
        b = vlm.Detection(method="vector-match", bbox=np.array([7.5, 0.0, 15.5, 9.0]), legend_id="L2")
        c = vlm.Detection(method="vector-match", bbox=np.array([15.0, 0.0, 23.0, 9.0]), legend_id="L2")
        balloon = vlm.Detection(method="red-text-code", bbox=np.array([30.0, 0.0, 42.0, 12.0]), code="S1")
        light = vlm.Detection(method="layer-cluster", bbox=np.array([31.0, 11.0, 41.8, 15.2]), cluster_group="U1")
        self.assertEqual(vlm.dedupe_across_methods([a, b, c, balloon, light]), [a, b, c, balloon, light])

    def test_codigo_sobre_simbolo_vira_codigo_do_simbolo(self):
        match = vlm.Detection(method="vector-match", bbox=np.array([0.0, 0.0, 12.0, 12.0]), legend_id="L2")
        code = vlm.Detection(method="red-text-code", bbox=np.array([2.0, 2.0, 11.0, 11.0]), code="E5", code_description="X")
        self.assertEqual(vlm.dedupe_across_methods([match, code]), [match])
        self.assertEqual((match.code, match.code_description), ("E5", "X"))

    def test_codigo_dentro_do_simbolo_casado(self):
        detection = vlm.Detection(method="vector-match", bbox=np.array([100.0, 100.0, 120.0, 120.0]), legend_id="L2", score=0.9)
        free = vlm.attach_codes([detection], [_code("S1", 110, 110, balloon=True)], self.rows)
        self.assertEqual(free, [])
        self.assertEqual(detection.code, "S1")


if __name__ == "__main__":
    unittest.main()
