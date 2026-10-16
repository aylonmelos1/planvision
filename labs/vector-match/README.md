# vector-match — casamento vetorial guiado pela legenda (laboratório)

O detector **mora no worker**: `python_worker/vector_legend_match.py` (fonte
única). O worker o usa com `--vector-legend-match`; este diretório só roda o
mesmo código nas pranchas de exemplo e grava artefatos para inspeção visual.

Em vez de olhar cada desenho isolado com heurísticas genéricas ("quase
circular", "quadrilátero compacto"), a trilha usa a **legenda da própria
prancha** como catálogo de símbolos e procura cada símbolo na área contável
usando a geometria vetorial do PDF. É determinística, não usa rede nem LLM.

## Como rodar

```bash
# todas as pranchas de exemplo (docs/PLANTA_EXEMPLO*.pdf e docs/planta_completa/*.pdf)
.venv/bin/python -I labs/vector-match/match.py

# um PDF específico, saída em outro diretório
.venv/bin/python -I labs/vector-match/match.py caminho/prancha.pdf --out /tmp/vm

# inspeção visual: mosaico com recortes em alta resolução das detecções
.venv/bin/python -I labs/vector-match/crops.py labs/vector-match/out/PLANTA_EXEMPLO --legend L2
.venv/bin/python -I labs/vector-match/crops.py labs/vector-match/out/PLANTA_EXEMPLO --method layer-cluster
.venv/bin/python -I labs/vector-match/crops.py labs/vector-match/out/PLANTA_EXEMPLO --group S

# no worker (o que o pipeline usa)
.venv/bin/python python_worker/planvision_pdf.py --input prancha.pdf --output out.json \
  --preview-dir previews --catalog data/catalog/it4-items.json --vector-legend-match

# testes do worker (regressão + unidade)
.venv/bin/python -I -c "import sys, unittest; sys.path.insert(0, '.'); unittest.main(module=None, argv=['unittest', 'python_worker.test_planvision_pdf', 'python_worker.test_vector_legend_match'])"
```

Saída do laboratório em `labs/vector-match/out/<pdf-stem>/`:

| arquivo | conteúdo |
|---|---|
| `detections.json` | contrato `planvision.vector-detections.v0` (caixas normalizadas 0–1 na página **renderizada**, rotação aplicada) |
| `page.png` | página a 100 dpi, rotação aplicada |
| `overlay.png` | detecções sobre a página (cor por `legendId`; magenta = cluster sem legenda; cinza = regiões excluídas) |
| `summary.md` | contagem por linha da legenda, códigos, clusters sem legenda, desempates, tempos |

No laboratório a legenda inclui também as linhas `linetype` (tubulação) e
`code` (tabela de sinalização); no worker, `vectorLegend.rows` traz só as
linhas de símbolo (`kind: "symbol"`).

## Abordagem (seções de `vector_legend_match.py`)

Tudo é feito no sistema de coordenadas **exibido** (o `get_drawings()` e o
`get_text()` vêm sem rotação; multiplicamos por `page.rotation_matrix`).

1. **Geometria**: cada caminho vira uma primitiva com polilinhas (Béziers
   achatadas), preenchimento/traço, cor, camada (OCG) e bbox. Um rasterizador
   próprio (OpenCV) desenha qualquer conjunto de primitivas sob qualquer afim.
2. **Regiões da folha**: rasteriza a folha a 0,5 px/pt (sem moldura nem linhas
   gigantes), dilata ~7 pt e tira componentes conexos = "blocos". `LEGENDA` →
   legenda (agrega blocos pequenos vizinhos); ≥3 termos de carimbo → carimbo;
   cabeçalho CÓDIGO/DESCRIÇÃO/SÍMBOLO → tabela; título DETALHE/ISOMÉTRICO/
   CORTE… → detalhe; bloco grande só de detalhes → detalhe; NOTAS/texto
   corrido → notas. A faixa fora da moldura interna também é excluída.
3. **Tipo de folha**: carimbo com ISOMÉTRICO/PERSPECTIVA, ou ≥8% do traço da
   área útil a 30°/150° → `isometric`; carimbo com DETALHES/VISTA/CORTE/
   FACHADA sem cue de planta e sem nomes de ambientes → `detail`. Essas folhas
   não geram nada contável (evita contar o hidrante do isométrico de novo).
4. **Legenda**: linhas de texto agrupadas por altura; cada grupo de
   primitivas vai para a linha mais próxima na vertical, à esquerda do texto
   (1 ou várias colunas). Símbolo só com traço horizontal → `linetype`.
   Códigos vermelhos em tabelas (S3, E5, P1…) → linhas `code` com a
   descrição ao lado (`codeDescription`).
5. **Casamento**: âncoras distintivas do símbolo → candidatos compatíveis
   (preenchimento, curvas, proporção sob 90°) → escala 0,4–2,5× → verificação
   por chamfer nas 8 variantes diedrais (recall, precisão, canal de
   preenchimento, teste por peça; quem atravessa a caixa só conta se a maior
   parte da tinta estiver dentro). Conflitos: casamento contido em outro
   maior sai; em empate técnico fica quem explica mais traço.
6. **Códigos e rótulos**: balões de sinalização são itens próprios; rótulos
   soltos (sem balão) e códigos que nomeiam o equipamento (HID → HIDRANTE)
   são **etiquetas**: vão para o símbolo ou cluster vizinho. Se o vizinho for
   de outra linha, o prefixo do rótulo reconfirma a linha certa no mesmo lugar
   com limiares relaxados (`tieBreak: "code-prefix"`, confiança ≤ 0,75); se
   não confirmar, o conflito fica anotado e a confiança cai para ≤ 0,5.
7. **Clusters sem legenda**: primitivas pequenas de camadas de segurança
   (INC, SEG, BOMB, ROTA, FUGA, EXT, HID, LO, PCI, ALARM, ILUM, EMERG…) ou
   vermelhas, não explicadas por nenhuma detecção → agrupadas; repetições por
   forma normalizada → `clusterGroup` U#; isolados com cara de símbolo →
   `singleton`. Hachuras, cotas, retas sem cor e manchas cinza/pastel saem.
   `suggestions` = linhas parecidas pela forma (só sugestão).

## Resultados nas pranchas de exemplo (comportamento atual — não é gabarito)

`05.10` = `PLANTA_EXEMPLO_2` e `08.10` = `PLANTA_EXEMPLO` (mesmo conteúdo).

| prancha | vector-match (por linha) | códigos (itens próprios) | clusters sem legenda |
|---|---|---:|---|
| PLANTA_EXEMPLO | PQS 4 · hidrante 4 (HID-17..20 anexados) · acionador manual 4 | 44 | U1 luminária 14 · U2 seta 13 · U3 caixa 4 · 1 isolado |
| PLANTA_EXEMPLO_2 / 05.10 | CO2 1 · PQS 5 · hidrante 5 (HID-02 por desempate) · registro de recalque 1 · recalque de passeio 1 · bomba 3 · acionador manual 4 · central de alarme 1 | 86 | luminária 34 · seta 21 · seta curva 7 · caixa 4 · 6 isolados |
| 06.10 | PQS 5 · hidrante 4 · reserva técnica 2 · acionador manual 4 | 73 | luminária 33 · seta 22 · seta curva 5 · caixa 4 · 1 isolado |
| 07.10 | CO2 1 · PQS 7 · hidrante 7 · acionador manual 7 | 73 | seta 32 · luminária 30 · … |
| 09.10 (isométrico) | — folha `isometric`, nada contável | — | — |
| 10.10 / 04.10 | — folha `detail` | — | — |
| 01–03 | — sem legenda (`no_legend`) | — | — |

Tempo da trilha (leitura + regiões + casamento + códigos + clusters): ~5–10 s
por folha A0 destas.

## Limitações conhecidas

- **O bloco da planta precisa ser (quase) o mesmo da legenda.** A luminária e
  a seta de rota da planta são blocos diferentes dos da legenda: saem como
  `layer-cluster` com `suggestions` (luminária → ACLARAMENTO, seta → DIREÇÃO
  DO FLUXO), sem `legendId`.
- Só rotações múltiplas de 90° (+ espelho) e escala uniforme; setas e
  luminárias a 45° ficam como `singleton`.
- Semântica não é verificada: o "quadrado com Y" casa exatamente com o
  ACIONADOR MANUAL da legenda; na planta ele fica dentro de uma caixa ao lado
  de cada hidrante, cujo resto sai como cluster U# (1 casamento + 1 cluster
  para a mesma peça física).
- Regiões e tipo de folha dependem de palavras-chave em português
  (LEGENDA, DETALHE, ISOMÉTRICO, ESCALA/FOLHA…).
- Legenda em texto vetorizado (SHX, sem texto extraível) não é segmentada.
- Limiares (tolerância 2 px em 48 px; recall 0,82 / precisão 0,65 / F 0,82)
  foram ajustados só nestas 12 pranchas do mesmo escritório.
