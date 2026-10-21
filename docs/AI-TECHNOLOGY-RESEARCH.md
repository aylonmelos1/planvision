# Pesquisa de tecnologias para aumentar o recall do PlanVision

Atualizado em 15/09/2026. O objetivo desta pesquisa é encontrar caminhos que
melhorem a identificação de símbolos PPCI em PDF, com máquina somente CPU.

## Conclusão executiva

O problema atual não é somente “qual modelo enxerga melhor”. Existem três
problemas diferentes:

1. encontrar cada ocorrência física, inclusive códigos muito próximos;
2. associar a ocorrência à linha correta da legenda da própria planta;
3. contar sem duplicar e sem transformar uma área de contexto em uma ocorrência.

Por isso, o caminho recomendado é um pipeline híbrido:

```text
PDF vetorial/texto
  -> códigos, desenhos e regiões
  -> candidatos físicos compactos
  -> OCR somente nos pontos difíceis
  -> classificador visual por candidato
  -> resolução de conflitos + fila de revisão
  -> contagem no servidor
```

Trocar o Muse por outro VLM agora não resolve sozinho a perda de candidatos.
O Muse deve continuar como classificador externo opcional até termos uma
amostra anotada da empresa. O investimento com maior retorno imediato é
preservar candidatos e códigos, como já foi implementado nesta versão.

Há uma limitação de domínio importante no laboratório: `E1`, `E2`, `S1` e
semelhantes são rótulos usados pelo projeto e não classes oficiais do catálogo
IT4. O motor deve preservá-los como candidatos e comparar o desenho com a
legenda da própria planta; se o símbolo complementar não estiver definido ali,
não deve inventar uma correspondência. Para quantificá-lo, será necessário
adicionar esse item ao catálogo da empresa ou registrar a legenda suplementar
do projeto.

## O que vale usar no curto prazo

### 1. Extração vetorial como fonte principal

Em PDFs gerados pelo AutoCAD, texto e primitivas vetoriais carregam informação
que uma imagem rasterizada pode perder. O [PyMuPDF](https://github.com/pymupdf/PyMuPDF)
oferece extração de texto, coordenadas e desenhos vetoriais; o worker atual
usa Poppler por disponibilidade no ambiente, mas a mesma porta pode receber
PyMuPDF em uma próxima etapa.

Decisão: manter Poppler + texto vetorial agora e criar um adaptador de
primitivas vetoriais antes de treinar um detector. Isso tem baixo custo de CPU
e ajuda a separar texto, linha, círculo e preenchimento.

### 2. OCR focalizado, não OCR da planta inteira como classificador

OCR é bom para recuperar `S1`, `S2`, `E1`, `E2` e `HID-19`, mas não diz qual
símbolo IT4 está desenhado ao lado do texto. A própria documentação do
[PyMuPDF sobre OCR](https://pymupdf.readthedocs.io/en/latest/recipes-ocr.html)
alerta que OCR é muito mais lento que a extração normal e que Tesseract não
interpreta desenhos vetoriais.

Decisão: texto vetorial primeiro; Tesseract como fallback; no futuro testar
[PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR) em CPU somente nos
recortes vermelhos e nas regiões em que o detector não encontrou um rótulo.
Não executar OCR completo em todas as páginas por padrão.

### 3. Detector local leve, treinado com dados da empresa

Projetos como [floor-plan-object-detection](https://github.com/sanatladkat/floor-plan-object-detection)
e [YOLOplan](https://github.com/DynMEP/YOLOplan) mostram que YOLO pode localizar
elementos de desenhos técnicos, mas os pesos genéricos não conhecem o
vocabulário PPCI da empresa. `E1`, `E2` e `S1` só viram classes úteis depois
de anotarmos plantas reais. O YOLOplan também está sob licença AGPL-3.0; não
devemos importar código ou pesos para um produto sem revisão jurídica.

Decisão: primeiro montar dataset de candidatos com caixas pequenas e classes
IT4; depois treinar um modelo nano e exportá-lo para ONNX. O
[ONNX Runtime](https://onnxruntime.ai/docs/) oferece execução CPU e provedores de execução
para diferentes máquinas; quantização INT8 deve ser avaliada junto com a
precisão, não aplicada cegamente.

### 4. Classificação por referência e classificação em duas etapas

O repositório [PID_Symbol_Detection](https://github.com/mgupta70/PID_Symbol_Detection)
é conceitualmente próximo do nosso caso: uma primeira etapa encontra símbolos
de forma class-agnostic e uma segunda etapa transfere a classe usando
referências/few-shot. Isso reforça a separação implementada entre candidato
físico e classificação.

Decisão: manter a legenda da própria planta + IT4 como referência e enviar ao
modelo uma ficha por candidato. A saída pode ser classe principal, alternativas
ou desconhecido; conflito não entra no total.

## O que vale experimentar, mas não substituir ainda

- [Moondream](https://github.com/vikhyat/moondream): VLM pequeno, Apache-2.0,
  interessante para uma prova local em CPU. Ainda não há evidência interna de
  que reconheça símbolos PPCI pequenos e densos com precisão suficiente.
- [SmolVLM/SmolLM](https://github.com/huggingface/smollm): modelos compactos
  para dispositivos limitados. Podem ser bons para leitura de documentos e
  triagem, mas precisam vencer o Muse em uma avaliação real antes de assumir a
  classificação.
- Qwen-VL ou outro VLM quantizado via [llama.cpp](https://github.com/ggerganov/llama.cpp):
  opção futura se privacidade, latência e custo justificarem um modelo local.
  Modelos maiores tendem a ser lentos demais em CPU para cinco ou mais
  pranchas.
- [FloorPlanCAD](https://arxiv.org/abs/2105.07147) e abordagens vetoriais como
  SymPoint: bons como pesquisa para explorar relações topológicas, mas
  dependem de dados e implementação mais pesados do que o MVP precisa.

## Plano de avaliação

Uma mudança só entra no caminho padrão depois de ser comparada em plantas
anotadas da empresa. O conjunto deve registrar, por candidato:

- `page`, `candidateId`, `bbox` e código próximo;
- classe IT4 correta ou `unknown`;
- se o símbolo é pontual, linear ou de área;
- casos de símbolos sobrepostos e códigos vizinhos;
- exclusões de legenda, detalhe, notas e carimbo.

As métricas mínimas são:

| Métrica | Por que importa |
|---|---|
| Recall de candidatos | mede quantos símbolos físicos chegaram à revisão |
| Precisão de classificação | mede se E1/S1/HID foram associados ao item certo |
| Duplicatas por candidato físico | detecta caixas empilhadas e contagem dupla |
| Erro absoluto de quantidade | mede o impacto que realmente chega ao CSV |
| Percentual desconhecido | mostra transparência; não deve ser “melhorado” escondendo dúvida |
| Tempo por prancha e memória | respeita o limite CPU |

### Critério de promoção

O candidato treinado em ONNX só deve substituir o detector heurístico se
melhorar recall e erro de quantidade no conjunto de validação, sem aumentar
falsos positivos de legenda. Um VLM local só deve substituir o Muse se também
vencer em classificação por candidato, tempo total e estabilidade.

## Decisões de arquitetura desta versão

- `VisionTile` é evidência/crop; `AnalysisCandidate` é uma ocorrência física
  possível; `Finding` é uma ocorrência já associada a um item IT4.
- A caixa exata do símbolo não é substituída pela caixa de contexto.
- Códigos diferentes próximos não são comprimidos por NMS global.
- Classificações conflitantes viram `ambiguous`; ausência de classe vira
  `unclassified`; nenhum dos dois é contabilizado.
- O usuário pode classificar ou descartar um candidato sem configurar
  thresholds, OCR ou modelo.
- Cada análise guarda uma trilha JSONL de eventos operacionais, sem conteúdo
  visual, prompt ou segredo.

## Fontes e limites

Os repositórios e artigos acima são referências de engenharia e pesquisa, não
uma garantia de desempenho para PPCI. Não foi encontrada uma solução pública
que demonstre contagem confiável, ponta a ponta, de símbolos PPCI brasileiros
em pranchas A0 densas. A base anotada da empresa continua sendo requisito.
