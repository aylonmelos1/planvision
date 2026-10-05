# Especificação do fluxo-alvo de análise do PlanVision

**Versão:** 0.9 · 05/10/2026
**Status:** o contrato `VisualDescriptionProfile` organiza observações em grandes formas, aparência e detalhes específicos. Com Jev e Muse habilitados, o primeiro passe prepara prévias leves de todas as páginas; o Muse classifica páginas e delimita planta, legenda, detalhes e informações pelo conteúdo, sem presumir posições. Em seguida, a busca local roda nas páginas reconhecidas como planta; páginas incertas mantêm o fallback local e candidatos para conferência. Depois, o Muse descreve candidatos em lotes e o Jev recebe texto estruturado, nunca imagens. Os 72 textos visuais existentes no catálogo IT4 são expostos em camadas preservando a redação original. A árvore de trabalho acrescenta identidade/permissões (`007`), motivos de descarte (`008`), eventos de dossiê (`009`), reflexão sob demanda (`010`), preferências de conta (`011`) e recuperação local de superadmin (`012`), sem enviar dados pessoais, texto OCR derivado do PDF ou notas livres ao Muse. Também há um avaliador offline com schema de referência adjudicada, matching 1:1 e métricas de localização, classe, alta confiança e autoaprovação. Ainda não existe referência humana completa anotada; portanto a ferramenta e os testes sintéticos não demonstram acurácia. Build e suíte automatizada também não provam migrações aplicadas, isolamento com contas reais, atomicidade das revisões no PostgreSQL ou prontidão para produção. Nenhuma mudança de fluxo prova, sozinha, melhoria de acurácia. A NBR consultada é uma referência complementar; ela não foi fundida à IT4 nem importada como catálogo. Consulte [`ARQUITETURA.md`](ARQUITETURA.md) e [`VALIDACAO_REFERENCIA_HUMANA.md`](VALIDACAO_REFERENCIA_HUMANA.md) para o estado do sistema e o protocolo de medição.

## Objetivo

Fazer a análise procurar mecanismos de segurança contra incêndio diretamente no desenho da edificação. O projeto não deve depender da existência de uma legenda para decidir quais candidatos procurar ou limitar as opções às classes da IT4. Os itens contáveis vêm de uma biblioteca versionada; a IT4 é a origem inicial, não uma fronteira fixa.

O fluxo deve separar três perguntas:

1. **Detecção:** existe um elemento nesta posição?
2. **Descrição:** quais características são observáveis neste elemento?
3. **Classificação:** a qual item ativo da biblioteca esse elemento corresponde?

O worker extrai localmente texto, geometria e prévias leves. Com Muse disponível, a separação visual de páginas/regiões acontece antes da busca de candidatos; depois o worker localiza candidatos e o Muse pode descrever cada um. O Jev é o classificador semântico. O PlanVision mantém coordenadas, proveniência, validação, contagem, limiares e revisão humana.

## Princípios

- A região da planta é a fonte primária da busca e da quantificação.
- Legendas, notas, carimbos e detalhes não viram ocorrências. Quando úteis, continuam disponíveis como contexto ou referência.
- A legenda do projeto pode apoiar associações e validar códigos, mas sua ausência não encerra nem reduz a busca.
- A detecção retorna candidatos físicos, sem atribuir uma classe da biblioteca.
- A descrição declara evidências observadas de forma neutra. Não antecipa o nome do item que o Jev deve escolher.
- O Jev compara cada candidato com os itens ativos do retrato da biblioteca e pode abster-se.
- Os itens iniciais vêm da IT4; administradores podem editar significados e cadastrar classes próprias.
- A confiança do Jev numa resposta `manual_review` mede a decisão de pedir revisão; não mede a confiança em uma classe da biblioteca.
- O apoio à classe deve vir da probabilidade daquela opção. A nota operacional da interface não é acurácia calibrada.
- Símbolos sem texto, incluindo luminárias de emergência, continuam elegíveis para detecção e classificação.
- Scores HOG/cosseno são sinais de ordenação, não probabilidades nem confiança calibrada.
- Mais itens aceitos automaticamente não provam mais acerto. Precisão e revocação precisam de um conjunto revisado como referência.

## Sessão, autoria e dossiê auditável

O fluxo de análise precisa ser recuperável por usuário e explicar, com evidências, como chegou ao resultado. A árvore de trabalho já tem uma primeira implementação de usuários e permissões, com sessões, concessões delegáveis, vínculos de proprietário/autor e auditoria de alterações de acesso. A criação de usuário, grants iniciais e eventos de auditoria agora compartilha uma transação; o histórico aplica o escopo no repositório e a UI avança por cursor ancorado no ID da última análise, sem deslocar as páginas quando chegam registros novos. O parâmetro `offset` segue aceito por compatibilidade. A migration `012` acrescenta recuperação local auditada da senha de um superadmin ativo existente. Ainda faltam validação sistemática de isolamento entre contas, revisão da transição das análises legadas sem proprietário e confirmação de execução das migrações e controles em banco de destino. Não se deve considerar a interface de administração ou a existência da migration, sozinhas, como prova de autorização correta.

Há agora uma primeira trilha persistente em `analysis_dossier_events`, separada de `analysis-trace.jsonl`, `review_history` e `review_feedback`. Ela registra o contexto inicial, a saída salva da análise, configuração não secreta/modelos/versões/limiares, evidências estruturadas por candidato, regiões resumidas do layout, ações humanas com snapshots antes/depois, desfazer/refazer, hashes dos relatórios gerados, falha, aprovação e a reflexão opcional do Muse; a API oferece memorial factual para download. A mutação revisada, o histórico, o feedback e o evento do dossiê são gravados na mesma transação PostgreSQL, com bloqueio por análise; no modo memória, falhas revertem a operação e mudanças simultâneas são serializadas. A reflexão só roda quando um revisor a solicita e recebe contagens e ações categorizadas, excluindo dados pessoais e notas livres. Ainda faltam duração/custo por etapa, referência por afirmação da reflexão e validação da persistência em PostgreSQL real.

O dossiê guarda um retrato não secreto da configuração, as evidências estruturadas que chegaram ao pipeline e os hashes dos relatórios gerados, sem persistir prompts, respostas brutas ou bytes de imagem. Ainda deve registrar tempos/custos por etapa. A reflexão atual é um resumo sob demanda das contagens e ações humanas recentes; o servidor exige que os números de evento citados pertençam às evidências enviadas. Ela declara que aprovação humana não comprova acerto e informa falta de referência independente. Ainda falta ligar cada afirmação individual às evidências que a sustentam e validá-la contra revisão humana. Chaves, tokens, imagens temporárias, notas livres e caminhos internos não são enviados ao modelo.

### Estado funcional e lacunas

| Capacidade | Existe hoje | Ainda precisa ser entregue ou validado |
|---|---|---|
| Usuários e permissões | Base de identidade, sessões, permissões por capacidade e recuperação local auditada da conta superadmin estão presentes na árvore de trabalho. A análise pode registrar proprietário e eventos de conferência podem registrar autor. | Testes de autorização por rota e artefato, gestão segura de contas/sessões, migração dos bancos existentes e política para registros legados sem autoria confiável. |
| Histórico da sessão | As migrations `009` e `010` criam eventos persistentes, incluindo reflexão sob demanda; `011` alinha os eventos e registra perfil/senha. A API oferece memorial em Markdown/JSON e a UI usa cursor estável. Alteração humana, histórico, feedback e dossiê são atômicos nos repositórios; há teste de rollback e concorrência no modo memória. | Validar a transação em PostgreSQL real; registrar configuração/provedores de ponta a ponta e incluir artefatos gerados. |
| Motivo do descarte | O front oferece categorias rápidas e complemento opcional; a migration `008` persiste código/texto. Contraexemplos efetivos de `not_security_item`, `outside_plan_area` e `detection_artifact` agora podem ser recuperados separadamente para o Jev. | Medir o efeito em conjunto humano; motivos ambíguos, duplicatas e “classe incorreta” ficam fora; incluir teste da consulta PostgreSQL e manter claro que contexto não é treino. |
| Aprendizado e avaliação | Exemplos humanos confirmados podem ser recuperados como contexto textual em outra análise. Existe avaliador offline `evaluate:references` e protocolo em [`VALIDACAO_REFERENCIA_HUMANA.md`](VALIDACAO_REFERENCIA_HUMANA.md) para referência versionada. | Recuperação não treina pesos nem detector. Falta anotar integralmente a Planta Exemplo e outros projetos, rodar o benchmark com referência adjudicada e medir layout/descrição/operação/calibração que os dados atuais ainda não capturam. |

O inventário local validado em 03/10/2026 encontrou **47 PDFs e dois hashes/grupos de projeto de origem**. O inventário usou contagem e agrupamento por origem sem abrir arquivos de segredo. Assim, 47 documentos não equivalem a 47 projetos: o corpus conhecido não sustenta, sozinho, uma validação ampla em projetos independentes. Os documentos podem ajudar a construir o conjunto inicial e aferir variação interna, mas o relatório deve identificar os grupos de origem e impedir que pranchas do mesmo empreendimento apareçam como treino e teste independentes.

Para a sequência de implementação e os gates de cada release, consulte a seção **Próximas entregas técnicas** em [`ARQUITETURA.md`](ARQUITETURA.md). Em particular, identidade e isolamento ainda precisam de validação por matriz de contas; a reflexão por IA agora é opcional, persistida e baseada em agregados, mas ainda não cita cada evidência; motivos de descarte ficam registrados fora da recuperação contextual positiva até serem validados; e qualquer alegação de generalização depende de projetos independentes anotados.

## Etapas e contratos

| Etapa | Responsabilidade | Saída mínima | Invariante |
|---|---|---|---|
| 1. Recebimento e fila | Validar, preservar, identificar e enfileirar o PDF | análise, hash, job e estado de progresso | A análise permanece recuperável se o worker falhar |
| 2. Separação de páginas/regiões | Preparar prévias leves e classificar planta, legenda, detalhe, notas e carimbo pelo conteúdo visual, em qualquer posição | páginas e regiões com tipo, bbox, confiança e proveniência | Nenhuma posição presumida define ou exclui uma região |
| 3. Detecção de candidatos | Depois do escopo, localizar objetos ou agrupamentos candidatos na planta; em páginas incertas, manter a detecção local disponível para revisão | ID, página, bbox, método e sinais do detector | Não retorna `itemId` nem descrição semântica |
| 4. Descrição de evidências | Organizar grandes formas/composição, cores/preenchimento/traços e detalhes/posições; relacionar os textos extraídos localmente | `VisualDescriptionProfile` neutro por candidato, com observações ausentes e confiança da observação separadas | Muse descreve, mas não nomeia nem classifica; o PlanVision preserva sinais locais e textos como evidências distintas |
| 5. Decisão Jev | Comparar cada ficha com opções permitidas do retrato da biblioteca | classe, suporte por opção, confiança na decisão, justificativa ou `manual_review` | Opções não dependem exclusivamente da legenda do projeto; confiança de abstenção não vira confiança de classe |
| 6. Validação | Deduplicar, conferir coordenadas, conflitos e limiares | ocorrência aceita, pendente, conflitante ou não classificada | Nenhum palpite abaixo do gate entra no total automático |
| 7. Revisão e relatórios | Permitir correção e gerar quantificação aprovada | histórico, totais e artefatos | Relatórios finais só refletem ocorrências aprovadas |

### 1. Recebimento e fila

Manter a API e a fila Redis/BullMQ ou o modo local já existentes. Cada análise precisa preservar o PDF original, hash, configuração usada, versão do retrato da biblioteca e trilha de eventos por etapa.

### 2. Separação de páginas e regiões

A primeira passagem do worker extrai a estrutura textual local e produz uma prévia leve da página, sem executar a detecção de candidatos. O Muse recebe a página inteira junto ao texto extraído e identifica pelo conteúdo visual páginas e regiões `building_plan`, `legend`, `technical_detail`, `notes`, `title_block`, `schedule` ou `other`. As caixas são normalizadas em relação à página e podem estar em qualquer posição; palavras como “LEGENDA”, cores ou posições comuns não bastam isoladamente para delimitar a área.

Depois da separação, o detector local roda nas páginas reconhecidas pelo Muse como planta ou que contenham uma região de planta com confiança suficiente. Páginas classificadas com alta confiança como apenas informativas não seguem para a busca de candidatos. Se o Muse estiver incerto ou falhar, o sistema conserva o caminho local já existente e não aplica exclusões por posição; os candidatos mantidos ficam sujeitos a revisão. A saída incerta não deve ser apresentada como identificação confirmada da área útil.

A classificação deve distinguir pelo menos `plan`, `legend`, `detail`, `notes/title_block` e `unknown`, além de localizar uma ou mais áreas de desenho contáveis dentro de uma prancha mista. O título, as notas e a legenda podem trazer contexto; não devem ser tratados como locais de ocorrência.

A saída de escopo precisa distinguir:

- `countableRegions`: áreas da planta onde detectores podem procurar candidatos;
- `referenceRegions`: legendas e detalhes que podem fornecer evidência auxiliar;
- `excludedRegions`: carimbos, notas e conteúdo que não entra na busca/contagem.

Se uma página é classificada como planta e não possui legenda, os passos seguintes ainda devem executar. Um cabeçalho de legenda encontrado por OCR em qualquer posição não deve criar sozinho uma região de exclusão.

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
  "visualProfile": {
    "schemaVersion": "planvision.visual-description.v1",
    "globalForm": { "silhouette": "círculo", "composition": ["traço horizontal no centro"] },
    "appearance": { "colors": ["vermelho"], "fillAndTexture": ["contorno"], "lineStyle": "" },
    "specificFeatures": [],
    "notObserved": ["textura do preenchimento"],
    "observationConfidence": { "globalForm": 0.9, "appearance": 0.8, "specificFeatures": 0.7 }
  },
  "spatialTextRelations": [
    { "text": "S2", "position": "above", "source": "vector" },
    { "text": "252/126", "position": "below", "source": "vector" }
  ]
}
```

O perfil não inclui uma classe sugerida e não mistura a confiança de leitura com confiança de classificação. O exemplo é esquemático; os valores de confiança não representam uma leitura real. Cada observação continua limitada pelo recorte disponível. Texto posicional e geometria local conservam suas próprias fontes (`vector`, `ocr`, `raster_cv`). Campo vazio significa que a característica não foi observada, não que esteja ausente.

### 5. Classificação do Jev usando a biblioteca

Para cada ficha, enviar uma pergunta `Choice` independente, agrupando várias perguntas na mesma chamada remota quando isso reduzir latência. O estado fornece significados e descrições dos itens ativos suficientes para distinguir opções, regra de abstenção e a ficha observada. O Jev recebe somente texto e estado estruturado: não enviar imagens, base64 nem caminhos de arquivos. O retrato usado é o associado à análise, não a versão corrente consultada depois.

As opções vêm da biblioteca ativa (itens da IT4 e itens próprios), filtradas por compatibilidade de tipo e códigos do projeto para caber no pedido. Esse filtro deve ser auditável e não pode remover uma classe verdadeira apenas por ela não estar na legenda do projeto. Quando existir um código do projeto com correspondência explícita na biblioteca, o código e a ligação geométrica podem servir como evidência; essa regra vale para qualquer código mapeado e não define o escopo da metodologia.

Fotos de referência ficam guardadas no PostgreSQL e ligadas à versão do item; nenhuma foto é enviada ao Jev. Separadamente, quando Jev e Muse estão habilitados, o PlanVision envia ao Muse recortes de contexto/detalhe de candidatos em lotes limitados. O Muse devolve somente um perfil textual e neutro, sem classificação. Falha ou perfil ausente não remove o candidato: a decisão segue com geometria e textos locais. A similaridade/embedding continua sendo um sinal local e auxiliar, não uma probabilidade.

Persistir resposta bruta estruturada e evidências usadas por tentativa. A segunda avaliação é limitada a casos que não passaram pela primeira: recebe a hipótese anterior e uma ficha melhorada; depois se conserva a melhor resposta segundo a regra documentada. Não há terceira tentativa automática.

### 6. Validação e confiança

Guardar separadamente:

- `modelConfidence`: confiança declarada na escolha do Jev; quando a escolha é `manual_review`, ela se refere à abstenção;
- probabilidade de cada opção da biblioteca e suporte da melhor classe candidata;
- similaridade visual local;
- nota operacional apresentada ao usuário;
- classe final e regra que a aceitou ou manteve pendente.

Similaridade visual não entra como probabilidade. Para `manual_review`, o suporte mostrado deve ser a maior probabilidade entre as opções ativas da biblioteca, nunca `modelConfidence`. Probabilidade do Jev não deve ser chamada de taxa de acerto antes da calibração com anotações humanas. Conflitos entre candidatos ou entre texto explícito e classificação do Jev precisam ficar pendentes. A regra de aprovação automática existente só vale depois de validar precisão suficiente no conjunto de referência.

### 7. Revisão e liberação

A interface deve mostrar a ficha observada, as evidências por origem, a decisão e as probabilidades do Jev, a tentativa selecionada e os motivos de revisão. A nota precisa aparecer em todas as faixas quando existir, com precisão decimal suficiente; notas baixas não podem desaparecer por causa de uma confiança alta em `manual_review`. A aba **Pendentes** reúne somente ocorrências sugeridas e candidatos ambíguos/não classificados que exigem ação, na mesma lista compacta. Itens aceitos aparecem em **Todas**. A pessoa pode aceitar, reclassificar, mover, redimensionar ou descartar. A contagem oficial usa somente ocorrências aceitas e a aprovação final libera relatórios.

## Alterações de implementação

Esta lista registra o escopo original. O estado executado está discriminado logo abaixo; itens planejados não devem ser lidos como funcionalidades já entregues.

1. **`python_worker/planvision_pdf.py`:** extrair seleção da área útil, detecção e descrição para funções distintas; criar regiões contáveis/de referência/excluídas; manter a detecção ativa sem legenda; ampliar detectores de símbolos sem texto. Hoje `process_page` ainda monta `visionTiles` com identidade, forma, relações textuais e recortes numa mesma passagem.
2. **Contrato de tipos (`src/domain/types.ts`):** separar internamente `DetectedCandidate` (identidade/posição/origem) de `CandidateEvidence` (descrição/fatos observados). Persistir ambos ligados pelo mesmo `candidateId` para permitir auditoria e comparação.
3. **`src/application/analysis/pipeline.ts`:** não usar rótulos locais nem código de projeto como classificação pronta quando há provedor de IA; usar opções compatíveis da biblioteca e preservar deduplicação, coordenadas, resolução de conflitos e gates.
4. **`src/adapters/ai/jev-context.ts` e `src/adapters/ai/jev.ts`:** construir o estado a partir da ficha de evidências e opções ativas da biblioteca; instruir o Jev a classificar ou se abster, sem herdar classe presumida. Persistir `jevChoice`, confiança da resposta e probabilidade da classe separadamente; `manual_review` não empresta confiança à classe mais provável.
5. **Progresso e auditoria:** expor eventos distintos para `plan_regions_identified`, `candidates_detected`, `candidate_evidence_described`, `jev_decisions_completed` e `candidate_validation_completed`, com totais e durações, sem registrar conteúdo sensível do PDF.
6. **Interface e relatórios:** identificar pendências por etapa: não detectado não é o mesmo que detectado sem descrição, que é diferente de Jev incerto ou divergente. Mostrar notas numéricas também para resultados médios e baixos. Em **Pendentes**, misturar ocorrências e candidatos que exigem ação; não listar itens aceitos ali. Em **Todas**, mostrar aceitos junto das demais ocorrências.
7. **Testes de regressão:** cobrir PDF sem legenda, planta com legenda, elementos sem texto, luminárias, símbolo vizinho/duplicado, ficha com associação de texto errada, abstenção do Jev, conflito e precisão da coordenada.

### Estado aplicado nesta rodada

| Frente | Aplicado | Ainda falta |
|---|---|---|
| Arquitetura | Código TypeScript separado em `domain`, `application`, `adapters`, `infrastructure`, `interfaces` e `runtime`; comandos atualizados | Extrair contratos/portas onde há acoplamento concreto; refatorar internamente o worker Python |
| Biblioteca de símbolos | Tela administrativa com sessão, CRUD, IDs estáveis, significados, descrição visual, fotos, ativação/desativação e histórico imutável de versões; análises guardam o retrato usado | Reiniciar o servidor conectado ao PostgreSQL para aplicar a migração; validar cadastro/edição e continuidade de análises antigas em uma sessão real |
| Uso da legenda | O Jev recebe candidatos sem exigir vetor HOG/cosseno e sem gate de legenda; rótulos locais e códigos S/E são evidência, não classificação pronta no caminho com IA | Avaliar custo/latência e medir recall por classe; revisar associações com exemplos rotulados |
| Decisão Jev | Todos os candidatos elegíveis são comparados com opções ativas da biblioteca; primeira passagem limitada a 16 e segunda avaliação a um retry por candidato em lotes de até 8. Códigos vetoriais exatos, forma e dimensão podem estreitar opções; Jev ainda escolhe ou pede revisão | Cobertura/qualidade das descrições cadastradas e calibração com respostas humanas; tratar erros de rede por lote sem perder a primeira resposta |
| Limiares e interface | Nota numérica usa o menor entre confiança da decisão e suporte da classe; padrão de aceitação automática é 0,75 para ambos os sinais | Validar precisão com referência humana antes de aumentar a autonomia |
| Conferência | Aceitar, descartar, reclassificar, mover, redimensionar, classificar candidato e incluir ocorrência geram rótulos ligados ao histórico | Controles de qualidade do dataset e regeneração de regiões visuais offline |
| Persistência de feedback | Evento inclui descrição neutra, caixa antes/depois, página, hash do PDF, catálogo, provedor, método que encontrou o candidato e sinais/notas do Jev; undo/redo ajusta validade | Retenção operacional do PDF, exportação visual controlada, deduplicação e particionamento por documento |
| Aprendizado | `GET /api/v1/learning/feedback` exporta eventos efetivos por padrão; análises seguintes recuperam até quatro descrições humanas relevantes por candidato, sem imagens nem nota histórica no prompt | Não há retreino, fine-tuning, calibração nem atualização automática de limiares; medir se o contexto recuperado melhora os resultados |
| Descrição em camadas | `VisualDescriptionProfile` separa grandes formas/composição, aparência e detalhes; o Muse descreve candidatos em lotes, a interface administrativa permite revisar as camadas da biblioteca e o Jev recebe a comparação textual global→detalhe. Perfis são persistidos em `visual_profile`; a versão IT4 mudou para `it4-2016-curated-0.5`. | Revisar as conversões de catálogo contra os desenhos-fonte, confirmar perfis com exemplos humanos e medir qualidade/latência por etapa; perfis existentes são conversões conservadoras da prosa, não certificação normativa |
| Referência ABNT | A cópia local intitulada no nome do arquivo como “NBR 14110” identifica-se na capa como ABNT NBR 14100:2022. Há uma nota de escopo e governança em [`REFERENCIA_VISUAL_IT4_NBR_14100.md`](REFERENCIA_VISUAL_IT4_NBR_14100.md). | Criar crosswalk explícito entre fonte/código/tabela e entradas existentes; equivalência não é inferida por aparência e os desenhos protegidos não foram importados |
| Busca de candidatos | O worker combina código textual, componentes de cor e uma primeira busca independente de cor via PyMuPDF para curvas circulares, quadriláteros e grupos de contornos próximos. Cada candidato preserva o método de detecção; o log de inspeção conta cada pista. | Ampliar as formas cobertas, reduzir fragmentos e falsos positivos e medir contra ocorrências humanas em mais de uma planta; a busca atual é inicial, não prova cobertura nem acerto |
| Resolução do PDF | O worker atual usa `VISION_DPI` (padrão 180) para a prancha inteira e amplia os recortes depois | Usar dimensões/rotação reais da página para limitar o raster completo e renderizar recortes locais diretamente do PDF em resolução adequada; escala e formato impressos são pistas, não DPI automático |
| Qualidade | A inspeção local isolada de `PLANTA_EXEMPLO.pdf` criou 61 candidatos a 180 DPI: 48 por código de texto, cinco por cor e oito pela geometria vetorial. Um grupo reúne uma sequência de formas num só candidato; nenhuma dessas oito marcações novas foi comparada com rótulos humanos nesta rodada. | Conferir os candidatos adicionais, medir duplicatas/falsos positivos e criar referência humana antes de afirmar ganho; continuar medindo latência e desempenho em plantas independentes |

O feedback humano é uma fonte válida de rótulos supervisionados, mas não prova que treinar um modelo melhora o produto. A recuperação contextual já usa descrições anteriores confirmadas por pessoas na próxima análise; ela não altera os pesos do Jev nem a nota de uma ocorrência já processada. Qualquer treino/calibração futuro precisa de divisão por documento, conjunto de validação separado e comparação de precisão, revocação e abstensão por classe.

## Avaliação necessária para provar melhora

### Conjunto de referência

Anotar manualmente instâncias verdadeiras em `PLANTA_EXEMPLO.pdf` e em outras plantas independentes. Cada instância deve ter ID da biblioteca e bbox; candidatos duvidosos devem ser identificados como tal. A amostra precisa incluir símbolos coloridos, símbolos vetoriais sem cor, rótulos e mecanismos sem rótulos (com atenção a iluminação de emergência).

O inventário local validado em 03/10/2026 reuniu 47 PDFs em dois hashes/grupos de projeto de origem. Essa contagem não representa 47 empreendimentos independentes, portanto o corpus ainda não permite afirmar generalização para projetos não vistos. A separação de treino e teste precisa ser feita por grupo de projeto/origem, e é necessário adquirir/anotar projetos independentes adicionais para a validação externa. A descrição do inventário registra somente contagem e agrupamento de origem; não inclui conteúdo de arquivos de segredo.

### Métricas por etapa

- separação de páginas/regiões: precisão e revocação ao identificar planta e áreas contáveis;
- detecção: precisão e revocação de candidatos por classe, incluindo luminárias de emergência;
- descrição: acerto de forma, cor, geometria interna, texto e relação espacial;
- Jev: acurácia top-1 e taxa de abstenção por classe;
- aprovação automática: precisão entre os itens aceitos automaticamente;
- operação: a primeira versão do avaliador registra espera na fila, duração de execução e relatórios, P95 total, média/P50/P95 das durações por etapa instrumentada e falhas observadas por etapa. Custo/tokens, número de chamadas/tentativas e duração das etapas em falhas antes do resultado continuam pendentes.

### Critério de sucesso para a análise

O primeiro marco de qualidade é identificar corretamente **mais de 75% das ocorrências reais** na `PLANTA_EXEMPLO.pdf`, com confiança alta na classe. A porcentagem usa como denominador todas as ocorrências verdadeiras da área contável, anotadas por uma pessoa; não é uma meta fixa de 75 marcações nem a proporção de respostas do Jev. Uma previsão só entra no numerador quando encontra uma ocorrência real, escolhe o item correto da biblioteca e cruza o limiar operacional de confiança alta. `manual_review`, duplicatas e falsos positivos não contam como acerto.

O avaliador deve fazer correspondência espacial um para um entre referência e previsão e apresentar junto da revocação a precisão, os falsos positivos e os resultados por classe. A nota alta continua sendo um sinal operacional até sua calibração: a comparação com os rótulos humanos é que mostra se ela corresponde a acerto. A `PLANTA_EXEMPLO.pdf` é o primeiro marco obrigatório; outras plantas independentes, com escalas, formatos, convenções gráficas e símbolos monocromáticos diferentes, são necessárias para verificar que a melhoria não foi ajustada apenas ao exemplo.

### Geometria vetorial e escolha de resolução

A inspeção da `PLANTA_EXEMPLO.pdf` encontrou 23.651 caminhos vetoriais na página. Um símbolo conhecido `S2` aparece como um círculo vetorial de aproximadamente 11,7 pontos, formado por quatro curvas, acompanhado de um traço horizontal. O primeiro detector de geometria lê esses caminhos, transforma curvas circulares e quadriláteros compactos em candidatos e agrupa formas próximas. O candidato visual passa a registrar se veio de texto, cor ou geometria vetorial. Na execução local a 180 DPI, essa pista acrescentou oito candidatos aos 53 do baseline. O resultado confirma que a geometria pode abrir uma terceira fonte de busca; não prova que os oito sejam ocorrências verdadeiras, que as caixas estejam todas corretas ou que qualquer classe tenha sido reconhecida.

O detector deve procurar elementos pela geometria do PDF e usar cor como evidência opcional. O tamanho e a rotação reais da página (`MediaBox`/`CropBox`) definem o orçamento de pixels da renderização da prancha inteira. O formato impresso e a escala declarada ajudam a interpretar a folha e as medidas, mas não escolhem sozinhos o DPI: escalas podem variar entre viewports e muitos símbolos têm tamanho convencional no papel. A resolução de recortes deve ser escolhida pela menor geometria/traço e altura de texto que precisem ser lidos; a planta inteira pode permanecer em resolução moderada. A escala e o DPI escolhido devem ser registrados para que a cobertura e o tempo possam ser comparados.

Um teste local anterior, sem a nova busca vetorial, encontrou 53 candidatos a 180 DPI (48 com código e cinco sem rótulo) e 48 candidatos a 108 DPI (somente os 48 com código). O pico de memória caiu de aproximadamente 944 MB para 571 MB, mas o tempo observado ficou semelhante: 25,8 s e 27,4 s. Os cinco recortes adicionais eram agrupamentos de blocos coloridos com setas; sua classe e correção não tinham sido confirmadas por referência humana. Isso mostra que reduzir apenas o DPI da página perde candidatos sem prova de ganho de velocidade. Na execução atual isolada, a geometria vetorial somou oito candidatos e agrupou sequências de formas próximas; faltam revisão humana, medida de precisão/revocação e validação em outras plantas.

Comparar a mesma versão de PDF, catálogo e configuração entre baseline e fluxo novo. Uma análise concluída ou uma queda em pendências, isoladamente, não satisfaz o critério de melhoria. A taxa de aceitação automática só deve subir se a precisão no conjunto revisado se mantiver dentro do limite acordado.

### Diagnóstico observado nas análises salvas (não substitui ground truth)

As quatro análises usaram o mesmo `inputSha256` (`6a03b5b3…bdf69522`) de `PLANTA_EXEMPLO.pdf`:

| Resultado operacional | Anterior `78f9fc93` | Regra já ativa `0b2281f0` | Nota separada `8ed9ce04` | 2ª tentativa ajustada `e6ca13af` |
|---|---:|---:|---:|---:|
| Ocorrências | 42 | 42 | 42 | 42 |
| Aceitas automaticamente | 5 | 23 | 23 | 24 |
| Sugestões classificadas pendentes | 37 | 19 | 19 | 18 |
| Conflitantes | 14 | 14 | 14 | 14 |
| Sem classificação | 1 | 1 | 1 | 1 |

Depois da alteração para consultar sem depender da legenda, a análise `bf9a82e4-daef-46c7-aba6-1348ea573aac` enviou os 53 candidatos ao Jev; 26 receberam a segunda avaliação. A saída registrou 42 ocorrências, 29 aceitas automaticamente, 13 pendentes, 15 candidatos conflitantes e zero sem classificação. Esses números são operacionais, não uma taxa de acerto.

A inspeção local levou 36,2 s e as duas rodadas remotas do Jev, somadas, 3,1 s; o fluxo terminou em cerca de 39,5 s. A inspeção local é o maior trecho medido. Os registros não preservam contagem de tokens/custo nesta execução, então esse custo precisa ser instrumentado antes de concluir que a ampliação do conjunto de opções é economicamente neutra. A trilha completa está em `data/jobs/bf9a82e4-daef-46c7-aba6-1348ea573aac/artifacts/analysis-trace.jsonl`.

Na análise `e6ca13af`, combinar o código do candidato com a dimensão do recorte ampliado no segundo passe elevou em uma unidade as autoaceitações, sem mudar conflitos nem candidatos sem classe. Essa variação também não prova acerto. As execuções históricas usavam baseline local como classificação inicial; por isso, os totais não são diretamente comparáveis ao fluxo atual, que exige uma decisão do provedor de IA para classificar candidatos.

Na execução `0b2281f0`, houve 81 avaliações do Jev. Em 15 casos a saída final foi `manual_review` com confiança de pelo menos 0,8, embora a melhor opção IT4 tivesse probabilidade abaixo de 0,5. Exemplos registrados:

| Candidato | Confiança declarada na saída | Apoio da melhor classe IT4 | Interpretação |
|---|---:|---:|---|
| `p001-c024`, rótulo próximo E5 | 0,91 em `manual_review` | 0,05 | Alta confiança em pedir revisão; 0,5/10 de apoio para a classe |
| `p001-c029`, rótulo próximo S8 | 0,94 em `manual_review` | 0,05 | Alta confiança em pedir revisão; 0,5/10 de apoio para a classe |
| `p001-c001` e `p001-c002`, descrição com círculo vermelho e traço central | 1,00 na classe selecionada | 1,00 | Exemplos em que evidência e opção escolhida coincidiram |

O defeito de apresentação identificado é direto: a interface usava `modelConfidence` para descrever a sugestão do Jev e fixava o selo dos candidatos como “conferir”, sem mostrar o suporte numérico da classe. Isso ocultava notas baixas e podia dar uma impressão errada de segurança. A correção separa a confiança na abstenção do apoio à classe, mostra as notas disponíveis e põe os candidatos sem classe junto às pendências. A execução `8ed9ce04` confirmou que essa correção da leitura não altera as probabilidades nem resolve por si a classificação.

Na execução histórica `e6ca13af`, o estado do Jev continha 23 itens distintos, dos quais 17 tinham descrição visual. Naquela versão, as opções dependiam dos itens associados à legenda e candidatos sem vetor visual podiam ser excluídos. Depois desse diagnóstico, o pipeline passou a entregar o catálogo IT4 completo ao filtro de compatibilidade, não exigir `visualMatches` para classificar e não suprimir a consulta por falta de legenda.

Os códigos não mapeados, como E5 e S8, continuam sem uma opção de sinalização correspondente; o filtro remove outros códigos conhecidos para não substituir um código por outro. Os sete itens S/E da planta são específicos do projeto e não têm descrição visual atribuída pela IT4. Para códigos mapeados, a associação direta agora exige o mesmo código vetorial, família correspondente, marcador circular vermelho e dimensão vetorial próxima. O traço central é evidência adicional, mas não condição obrigatória, pois o detector raster pode perdê-lo em recortes pequenos.

Essas evidências apontam causas diferentes por candidato: opção ausente para alguns códigos, atributos/associações incompletos em outros, descrição visual insuficiente no catálogo e regra de confiança/abstenção na apresentação. Nenhuma delas, isoladamente, explica todos os casos.

### Execução atual do fluxo com Jev

A análise mais recente, `928f4262-13b1-4930-91a0-3a56faefc038`, usou o catálogo `it4-2016-curated-0.4` e os gates de confiança/probabilidade em 0,75. Foram encontrados e enviados ao Jev 53 candidatos; 22 receberam uma segunda avaliação, dividida em três lotes de até oito, todos concluídos. A saída teve 34 ocorrências autoaceitas e 19 candidatos conflitantes, sem candidatos não classificados. A inspeção local levou 35,6 s, a etapa Jev 3,6 s e o processamento total aproximadamente 39,3 s. Uma execução imediatamente anterior, com o gate de confiança em 0,8, teve 32 autoaceitações e 21 conflitos; a variação operacional não é prova de acerto nem isola sozinha o efeito do limiar.

O limite de confiança e de probabilidade da classe está configurado em 0,75 (7,5/10) para aceitação automática; a evidência da classe precisa cruzar os dois gates. Num reteste isolado do candidato `p001-c006` da mesma planta, cuja ficha local descrevia “círculo vermelho”, texto vetorial S2 acima e 252/126 abaixo, a regra restringiu as opções a S2 e Jev retornou 0,99 de confiança e 0,99 de probabilidade da classe (9,9/10). Esse reteste valida o caminho daquele caso, não a precisão dos outros itens.

Antes da divisão dos retries, um único lote de 29 candidatos falhou com HTTP 400 e o sistema manteve a primeira saída. Em uma execução intermediária com o mesmo lote dividido em quatro partes de até oito, todos os retries concluíram. O lote menor também melhora o isolamento: uma falha futura afeta menos candidatos. A quantidade maior de autoaceitações no fluxo atual não prova acerto: ele deixou de contabilizar as classificações locais de rótulos e códigos, e ainda não há ground truth humano para comparar.

### Plano para identificar a causa

Para uma amostra anotada manualmente, salvar por candidato: caixa da ocorrência verdadeira, atributos que uma pessoa consegue observar, opções IT4 entregues ao Jev e suas descrições, probabilidades retornadas, confiança na decisão, tentativa selecionada e regra final. Avaliar separadamente:

1. **Cobertura de detecção:** quantos itens reais têm candidato e quantos candidatos são ruído/duplicata?
2. **Fidelidade da descrição:** forma, cor, traços, texto, relação espacial e incertezas correspondem ao recorte?
3. **Cobertura e qualidade das opções:** o item verdadeiro foi incluído? O significado e a descrição visual da biblioteca explicam as diferenças observáveis entre opções?
4. **Qualidade da decisão:** a opção correta tem maior suporte? A confiança acompanha o acerto em todas as classes?
5. **Validação e interface:** conflito ou limiar baixo transformam uma boa resposta em pendência? A nota apresentada corresponde ao suporte da classe?

Não aumentar aprovação automática com base apenas em confiança alta ou numa redução de pendências. Primeiro calibrar a nota contra as decisões humanas e medir a precisão automática por classe.

## Referências do código atual

- `python_worker/planvision_pdf.py`: `process_page`, `make_candidate_tiles`, `activeItemIds`, `visionTiles`.
- `src/application/analysis/pipeline.ts`: seleção das opções ativas da biblioteca, incorporação de `projectCodeFindings` e validação de candidatos.
- `src/adapters/ai/jev-context.ts` e `src/adapters/ai/jev.ts`: construção do estado, catálogo/opções e decisão estruturada.
- `src/application/learning/review-feedback.ts`: rótulos humanos e evidências ligadas ao histórico.
- `src/infrastructure/persistence/postgres-repository.ts` e `migrations/002_review_learning.sql`: persistência do conjunto supervisionado.
- `src/interfaces/http/server.ts`: API `GET /api/v1/learning/feedback`.
- `docs/ARQUITETURA.md`: camadas do projeto, limites e backlog técnico.
- `docs/fluxo-analise-planvision.html`: mapa visual do fluxo-alvo e da comparação observada.
