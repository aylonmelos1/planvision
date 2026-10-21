# Protocolo de referência humana do PlanVision

**Versão:** `annotation-v1`  
**Estado:** protocolo e avaliador implementados; conjunto humano real ainda não registrado no repositório.

Este documento define como criar uma referência independente para medir detecção e classificação. Testes sintéticos do avaliador verificam sua lógica, mas não são rótulos de uma planta e não contam como resultado de qualidade do PlanVision.

## Unidade de anotação

Uma referência corresponde a um PDF imutável, identificado pelo SHA-256, ao retrato do catálogo usado naquela execução e a uma revisão completa das páginas. Incluir todas as páginas retornadas no dossiê, inclusive as que não têm ocorrência contável.

Para cada página:

1. Conferir toda a área contável da planta em resolução adequada. Excluir carimbo, legenda, detalhes e texto informativo conforme o escopo do projeto, qualquer que seja sua posição na prancha.
2. Registrar cada ocorrência física de segurança uma única vez, com ID estável, ID exato do item no catálogo da execução e caixa normalizada em relação à página do PDF original (`x`, `y`, `width`, `height`, entre 0 e 1).
3. Não inventar uma classe. Se a classe ou a existência do elemento permanecer ambígua, resolver por adjudicação antes de incluir o caso; a versão `v1` aceita apenas ocorrências adjudicadas e não modela uma classe `unknown`.
4. Marcar `reviewedAllCountableArea: true` somente depois de revisar a página inteira. Se houver parte sem revisão, a referência não está pronta para avaliação.

Uma revisão primária e uma segunda conferência independente são recomendadas. Divergências de classe, inclusão ou localização precisam ser resolvidas por uma pessoa adjudicadora e anotadas no controle de trabalho humano, fora dos dados enviados às IAs. Não incluir nomes ou dados pessoais dos anotadores no arquivo de referência.

## Identidade, partições e prevenção de vazamento

- `projectGroup` identifica o empreendimento/conjunto de origem, não o nome do arquivo. Todas as revisões do mesmo projeto permanecem na mesma partição.
- `inputSha256` identifica os bytes exatos do PDF. O avaliador rejeita o mesmo grupo de projeto ou o mesmo hash em partições diferentes.
- `development` serve para investigar erros e alterar código/configuração; `validation` serve para comparar escolhas antes de fechar uma versão; `independent_test` é reservado até que o pipeline e os limiares sejam congelados.
- A planta usada para desenvolver uma mudança não pode ser reapresentada como teste independente. `PLANTA_EXEMPLO.pdf` é o primeiro marco de regressão, não evidência de generalização.
- Os PDFs atualmente inventariados estão concentrados em dois grupos de origem. Não repartir páginas do mesmo projeto como se fossem projetos independentes. Para alegar generalização, anotar projetos externos separados e mantê-los fora do desenvolvimento.

`catalogVersion` deve ser a versão do snapshot gravado no dossiê, e cada `itemId` precisa existir nesse snapshot. Uma mudança de catálogo exige uma nova referência/versionamento ou uma conversão explicitamente revisada; não reinterpretar silenciosamente rótulos antigos.

## Formato e execução

Use os contratos `planvision.reference-set.v1` e `planvision.evaluation-manifest.v1`, validados por [`reference-benchmark.ts`](../src/application/evaluation/reference-benchmark.ts). O arquivo [`referencia-humana-manifest.example.json`](referencia-humana-manifest.example.json) mostra apenas a estrutura: seus caminhos são exemplos e não apontam para dados existentes.

Para cada versão do pipeline:

1. Exporte o JSON do dossiê da análise pela rota autenticada `GET /api/v1/analyses/:id/dossier` e salve-o sem alterar seus eventos.
2. Prepare o arquivo de referência anotado para o mesmo PDF e snapshot de catálogo.
3. Crie um manifesto com `runId`, `track`, `referenceFile` e `dossierFile` relativos ao manifesto. Use o mesmo conjunto de referência ao comparar trilhas `baseline` e `candidate`.
4. Execute `npm run evaluate:references -- caminho/do-manifesto.json --output caminho/do-relatorio`.
5. Preserve manifesto, JSON/Markdown gerados, hashes, versão do código, configurações não secretas, data e o protocolo junto da revisão.

O avaliador faz correspondência espacial um para um por página (IoU padrão 0,5), evita contar duplicatas como acertos e separa localização, classe, confiança alta e autoaprovação. Apresenta métricas por classe, método de detecção e origem de classificação. O resumo distingue a média macro (cada execução tem o mesmo peso) das métricas micro (contagens somadas antes do cálculo), e informa quantos grupos de projeto e PDFs distintos há em cada trilha/partição; use as métricas micro para resumir o conjunto e as macro para ver o comportamento médio entre execuções. Não trata a confiança do modelo como probabilidade calibrada.

## O que a métrica atual cobre e o que falta

O benchmark mede candidatos/ocorrências e decisões finais preservadas no dossiê. Para execuções cujo dossiê contém os eventos necessários, também informa espera na fila, duração da execução, geração de relatórios, P95 do tempo total entre criação e resultado/falha, média/P50/P95 das durações instrumentadas por etapa e falhas internas recuperadas. Os percentis por etapa usam somente execuções que registraram aquela duração. Em execuções concluídas sem uma etapa aplicável, a duração pode aparecer como zero; campo ausente significa que não foi registrado, não que levou zero tempo. Em análises falhas sem resultado do pipeline, a execução ainda entra nas métricas operacionais e suas ocorrências anotadas contam como não detectadas.

A cobertura de layout continua sendo apenas contexto: não existe anotação de regiões de planta para calcular precisão/recall da segmentação. O schema também não compara a descrição do Muse a atributos visuais anotados por humanos, nem mede custo/tokens por etapa. Essas métricas são lacunas explícitas; não podem ser substituídas por contagens de candidatos, eventos ou aprovações. As durações por etapa aparecem em execuções que gravaram a proveniência ampliada; dossiês anteriores podem não contê-las.

Antes de cada release, acrescentar essas referências de etapa ao protocolo e ao avaliador e validar sua correspondência com revisão humana. Não promover uma mudança com base somente em menor número de pendências, mais candidatos ou mais autoaprovações.

## Critério do marco Planta Exemplo

O marco acordado pelo produto é detectar e classificar corretamente com confiança alta **mais de 75% das ocorrências verdadeiras** da área contável da `PLANTA_EXEMPLO.pdf`. O denominador é a anotação humana completa, não uma contagem fixa de marcações nem a quantidade de candidatos retornados. Só conta no numerador uma previsão pareada uma a uma com a ocorrência real, com classe correta e faixa operacional `alta`. Abstenções, duplicatas, classe errada e falsos positivos não contam.

Relatar junto precisão, recall, F1, falsos positivos, recall por classe e precisão das autoaprovações. A faixa `alta` ainda não está calibrada: o critério precisa ser medido na referência e não autoriza, por si só, elevar limiares em produção. Depois do marco da planta exemplo, exigir teste reservado em projetos independentes.

## Estado atual

- Auditoria do checkout em `2026-10-05`: há PDFs em `docs/PLANTA_EXEMPLO.pdf` e `docs/PLANTA_EXEMPLO_2.pdf`, mas não há conjunto de referência humana nem dossiê de execução para eles. A busca encontrou apenas o manifesto de exemplo, sem dados apontados por ele.
- Os testes de `reference-benchmark.test.ts` usam ocorrências sintéticas para verificar schema, pareamento e aritmética; não são avaliação da Planta Exemplo e não medem a qualidade do pipeline.
- Assim, nesta cópia do repositório há zero plantas avaliadas com ground truth humano e zero projetos independentes anotados. O marco de mais de 75% em alta confiança não foi medido; também não há métrica real por etapa, classe ou autoaprovação, nem desempenho operacional comparável a ground truth.
- O próximo resultado válido exige anotar/adjudicar integralmente as páginas da Planta Exemplo e executar o benchmark contra dossiês cujo PDF e snapshot do catálogo coincidam. Depois, congelar a versão/limiares e medir em projetos externos mantidos em `independent_test`. Até lá, não declarar qualidade ou generalização atingida.
