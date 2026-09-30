# Especificação do fluxo-alvo de análise do PlanVision

**Versão:** 0.1 · 30/09/2026  
**Status:** proposta de arquitetura e plano de alterações. A melhoria pontual de correspondência S2 já está no código; a refatoração completa descrita abaixo ainda precisa ser implementada e medida.

## Objetivo

Fazer a análise procurar os mecanismos de segurança contra incêndio diretamente no desenho da edificação. O projeto não deve depender da existência de uma legenda para decidir quais candidatos procurar ou quais itens da IT4 podem ser considerados.

O fluxo deve separar três perguntas:

1. **Detecção:** existe um elemento nesta posição?
2. **Descrição:** quais características são observáveis neste elemento?
3. **Classificação:** a qual item da IT4 esse elemento corresponde?

A primeira e a segunda etapas preparam evidências localmente. O Jev é o classificador semântico da terceira etapa. O PlanVision mantém coordenadas, proveniência, validação, contagem, limiares e revisão humana.

## Princípios

- A região da planta é a fonte primária da busca e da quantificação.
- Legendas, notas, carimbos e detalhes não viram ocorrências. Quando úteis, continuam disponíveis como contexto ou referência.
- A legenda do projeto pode apoiar associações e validar códigos, mas sua ausência não encerra nem reduz a busca.
- A detecção retorna candidatos físicos, sem atribuir uma classe IT4.
- A descrição declara evidências observadas de forma neutra. Não antecipa o nome do item que o Jev deve escolher.
- O Jev compara cada candidato com os itens pertinentes do catálogo IT4 e pode abster-se.
- Símbolos sem texto, incluindo luminárias de emergência, continuam elegíveis para detecção e classificação.
- Scores HOG/cosseno são sinais de ordenação, não probabilidades nem confiança calibrada.
- Mais itens aceitos automaticamente não provam mais acerto. Precisão e revocação precisam de um conjunto revisado como referência.

## Etapas e contratos

| Etapa | Responsabilidade | Saída mínima | Invariante |
|---|---|---|---|
| 1. Recebimento e fila | Validar, preservar, identificar e enfileirar o PDF | análise, hash, job e estado de progresso | A análise permanece recuperável se o worker falhar |
| 2. Separação de páginas/regiões | Classificar planta, legenda, detalhe, notas e carimbo; delimitar o desenho da edificação | páginas e regiões com tipo/proveniência | Regiões informativas não são contadas como planta |
| 3. Detecção de candidatos | Localizar objetos ou agrupamentos candidatos somente dentro da região de planta | ID, página, bbox, método e sinais do detector | Não retorna `itemId` IT4 nem descrição semântica |
| 4. Descrição de evidências | Medir forma, cor, preenchimento, traços e relacionar textos próximos | ficha neutra por candidato, com origem de cada evidência | Não transforma evidência em classificação |
| 5. Decisão Jev | Comparar cada ficha com opções pertinentes da IT4 | classe, confiança, probabilidades, justificativa ou `manual_review` | Opções não dependem exclusivamente da legenda do projeto |
| 6. Validação | Deduplicar, conferir coordenadas, conflitos e limiares | ocorrência aceita, pendente, conflitante ou não classificada | Nenhum palpite abaixo do gate entra no total automático |
| 7. Revisão e relatórios | Permitir correção e gerar quantificação aprovada | histórico, totais e artefatos | Relatórios finais só refletem ocorrências aprovadas |

### 1. Recebimento e fila

Manter a API e a fila Redis/BullMQ ou o modo local já existentes. Cada análise precisa preservar o PDF original, hash, configuração usada, versão do catálogo e trilha de eventos por etapa.

### 2. Separação de páginas e regiões

A classificação deve identificar pelo menos `plan`, `legend`, `detail`, `notes/title_block` e `unknown`, além de uma região de desenho contável dentro de uma prancha que misture planta e detalhes. O título, as notas e a legenda podem trazer contexto; não devem ser tratados como locais de ocorrência.

A saída de escopo precisa distinguir:

- `countableRegions`: áreas da planta onde detectores podem procurar candidatos;
- `referenceRegions`: legendas e detalhes que podem fornecer evidência auxiliar;
- `excludedRegions`: carimbos, notas e conteúdo que não entra na busca/contagem.

Se uma página é classificada como planta e não possui legenda, os passos seguintes ainda devem executar.

### 3. Detecção, sem classificação

Separar o detector atual em uma operação que encontra formas candidatas e outra que as descreve. Um candidato deve ter identificador estável, coordenadas normalizadas, prancha e métodos/sinais de origem. Ele não precisa ter texto ou código associado.

O conjunto de detectores deve poder combinar:

- geometrias vetoriais e componentes rasterizados;
- sinais de cor e agrupamentos de linhas/preenchimentos;
- padrões de símbolos sem rótulo, incluindo iluminação de emergência;
- texto como evidência associável posterior, não como requisito para criar candidato.

A legenda não deve atuar como gate para executar a detecção. Os itens exibidos na legenda também não devem ser a única base para o detector encontrar símbolos.

### 4. Ficha neutra de evidências

Construir uma ficha separada do objeto geométrico. Campos iniciais propostos:

```json
{
  "candidateId": "p001-c007",
  "pageNumber": 1,
  "bbox": { "x": 0.45, "y": 0.25, "width": 0.01, "height": 0.02 },
  "observedFormat": "círculo vermelho; traço horizontal no centro",
  "color": "vermelho",
  "fill": "contorno, interior não preenchido",
  "internalGeometry": ["traço horizontal central"],
  "nearbyTexts": [
    { "text": "S2", "position": "acima", "source": "vector" },
    { "text": "252/126", "position": "abaixo", "source": "vector" }
  ],
  "context": [],
  "uncertainties": []
}
```

O exemplo ilustra formato, não define um esquema final. Cada atributo deve guardar sua origem (`vector`, `ocr`, `raster_cv`) e, quando possível, a medida geométrica que sustenta a descrição. Se a forma ou associação espacial não for confirmada, registrar incerteza em vez de completar por suposição.

### 5. Classificação do Jev usando IT4

Para cada ficha, enviar uma pergunta `Choice` independente, agrupando várias perguntas na mesma chamada remota quando isso reduzir latência. O estado fornece descrições IT4 suficientes para distinguir itens semelhantes, opções permitidas, regra de abstenção e a ficha observada. Não enviar imagens, base64 ou caminhos de arquivos.

As opções vêm do catálogo de itens contáveis da IT4, filtradas por compatibilidade semântica para caber no pedido. Esse filtro deve ser auditável e não pode remover uma classe verdadeira apenas por ela não estar na legenda do projeto. Para um código inequívoco do projeto, como S2, o mapeamento exato é uma evidência forte; a classe ainda deve aparecer no estado e na resposta do Jev.

Persistir resposta bruta estruturada e evidências usadas por tentativa. A segunda avaliação é limitada a casos que não passaram pela primeira: recebe a hipótese anterior e uma ficha melhorada; depois se conserva a melhor resposta segundo a regra documentada. Não há terceira tentativa automática.

### 6. Validação e confiança

Guardar separadamente:

- confiança declarada pelo Jev;
- probabilidade da opção escolhida;
- similaridade visual local;
- nota operacional apresentada ao usuário;
- classe final e regra que a aceitou ou manteve pendente.

Similaridade visual não entra como probabilidade. Probabilidade do Jev não deve ser chamada de taxa de acerto antes da calibração com anotações humanas. Conflitos entre candidatos ou entre texto explícito e classificação do Jev precisam ficar pendentes. A regra de aprovação automática existente só vale depois de validar precisão suficiente no conjunto de referência.

### 7. Revisão e liberação

A interface deve mostrar a ficha observada, as evidências por origem, a decisão e as probabilidades do Jev, a tentativa selecionada e os motivos de revisão. A pessoa pode aceitar, reclassificar, mover, redimensionar ou descartar. A contagem oficial usa somente ocorrências aceitas e a aprovação final libera relatórios.

## Alterações de implementação

1. **`python_worker/planvision_pdf.py`:** extrair os trechos de seleção da área útil, detecção e descrição para funções distintas; criar regiões contáveis/de referência/excluídas; manter a detecção ativa sem legenda; ampliar os detectores de símbolos sem texto. Hoje `process_page` calcula `activeItemIds` a partir de âncoras da legenda e monta `visionTiles` já com forma, relações textuais e recortes.
2. **Contrato de tipos (`src/types.ts`):** separar internamente `DetectedCandidate` (identidade/posição/origem) de `CandidateEvidence` (descrição/fatos observados). Persistir ambos ligados pelo mesmo `candidateId` para permitir auditoria e comparação.
3. **`src/pipeline.ts`:** retirar `activeItemIds` da legenda como condição para avaliar candidatos; usar o catálogo IT4 pertinente com filtro rastreável. Preservar deduplicação, coordenadas, resolução de conflitos e gates atuais.
4. **`src/jev-context.ts` e `src/jev.ts`:** construir o estado exclusivamente a partir da ficha de evidências e opções IT4; instruir o Jev a classificar ou se abster, sem receber uma classe previamente presumida pela etapa descritiva.
5. **Progresso e auditoria:** expor eventos distintos para `plan_regions_identified`, `candidates_detected`, `candidate_evidence_described`, `jev_decisions_completed` e `candidate_validation_completed`, com totais e durações, sem registrar conteúdo sensível do PDF.
6. **Interface e relatórios:** identificar pendências por etapa: não detectado não é o mesmo que detectado sem descrição, que é diferente de Jev incerto ou divergente.
7. **Testes de regressão:** cobrir PDF sem legenda, planta com legenda, elementos sem texto, luminárias, símbolo vizinho/duplicado, ficha com associação de texto errada, abstenção do Jev, conflito e precisão da coordenada.

## Avaliação necessária para provar melhora

### Conjunto de referência

Anotar manualmente instâncias verdadeiras em `PLANTA_EXEMPLO.pdf` e em outras plantas independentes. Cada instância deve ter classe IT4 e bbox; candidatos duvidosos devem ser identificados como tal. A amostra precisa incluir símbolos coloridos, símbolos vetoriais sem cor, rótulos e mecanismos sem rótulos (com atenção a iluminação de emergência).

### Métricas por etapa

- separação de páginas/regiões: precisão e revocação ao identificar planta e áreas contáveis;
- detecção: precisão e revocação de candidatos por classe, incluindo luminárias de emergência;
- descrição: acerto de forma, cor, geometria interna, texto e relação espacial;
- Jev: acurácia top-1 e taxa de abstenção por classe;
- aprovação automática: precisão entre os itens aceitos automaticamente;
- operação: duração P50/P95 por etapa, duração total, número de chamadas e tentativas.

Comparar a mesma versão de PDF, catálogo e configuração entre baseline e fluxo novo. Uma análise concluída ou uma queda em pendências, isoladamente, não satisfaz o critério de melhoria. A taxa de aceitação automática só deve subir se a precisão no conjunto revisado se mantiver dentro do limite acordado.

### Evidência já medida (não substitui ground truth)

As análises `78f9fc93-ce3b-4571-88a1-2b3e26cae50e` e `0b2281f0-79da-40a7-8427-c0be486377bc` usaram o mesmo `inputSha256` (`6a03b5b3…bdf69522`) de `PLANTA_EXEMPLO.pdf`:

| Resultado | Análise anterior | Análise após a regra S2 | Variação |
|---|---:|---:|---:|
| Ocorrências | 42 | 42 | 0 |
| Aceitas automaticamente | 5 | 23 | +18 |
| Pendentes | 37 | 19 | −18 (cerca de 49%) |
| Conflitantes | 14 | 14 | sem mudança |
| Sem classificação | 1 | 1 | sem mudança |
| Marcador S2 `p001-c007` | 6/10, pendente | Jev escolheu S2, 10/10, aceito | melhorou neste caso |

O Jev concluiu a decisão da nova execução em cerca de 2,1 s. Isso demonstra melhor encaminhamento para decisão e menos pendências no exemplo, mas não valida a precisão geral. A detecção ainda apresentou 14 conflitos e deixou um candidato sem classe; ainda não há rótulos de referência suficientes para afirmar a revocação real das luminárias.

## Referências do código atual

- `python_worker/planvision_pdf.py`: `process_page`, `make_candidate_tiles`, `activeItemIds`, `visionTiles`.
- `src/pipeline.ts`: seleção de `decisionItems`, incorporação de `projectCodeFindings` e validação de candidatos.
- `src/jev-context.ts` e `src/jev.ts`: construção do estado, catálogo/opções e decisão estruturada.
- `docs/fluxo-analise-planvision.html`: mapa visual do fluxo-alvo e da comparação observada.
