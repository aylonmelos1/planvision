# Arquitetura do PlanVision

**Estado da árvore de trabalho (05/10/2026):** as camadas principais e a biblioteca administrativa versionada estão implementadas. Há uma primeira base de identidade multiusuário em `007_user_access.sql`, motivos de descarte em `008_review_discard_reasons.sql`, eventos do dossiê em `009_analysis_dossier_events.sql`, reflexão explícita em `010_dossier_ai_reflection.sql`, edição de perfil/senha em `011_user_profile_settings.sql` e recuperação local auditada da conta superadmin em `012_superadmin_recovery.sql`. A UI do histórico, o avaliador de referência humana e um MCP local por stdio também estão presentes. Build e testes automatizados verificam partes desse código, mas isso não é uma liberação validada: migrações no banco de destino, isolamento entre contas, fluxos de auditoria no PostgreSQL e operação segura ainda precisam passar por revisão e critérios de release. Não existe conjunto humano real; os testes do benchmark são sintéticos. A organização continua incremental; ainda não há fronteiras de dependência impostas por lint nem todos os processos do PDF foram extraídos em serviços pequenos.

## Mapa de pastas

```text
src/
├── domain/                 tipos, erros e regras sem dependência de I/O
├── application/
│   ├── analysis/           coordenação das etapas de análise e relatórios
│   ├── evaluation/         métricas puras contra referência humana versionada
│   ├── learning/           transformação das conferências em rótulos
│   └── access-control.ts   autenticação, permissões e delegação de acessos
├── adapters/ai/            contratos de integração Jev e Muse
├── infrastructure/
│   ├── persistence/        repositórios, catálogo versionado e acesso multiusuário
│   ├── catalog.ts          leitura do catálogo inicial e busca textual
│   ├── queue.ts            BullMQ e fila local
│   ├── storage.ts          arquivos de entrada e artefatos
│   └── logger.ts           logs estruturados e trilha da análise
├── interfaces/http/        endpoints e aplicação Express
├── config/                 leitura/validação de ambiente
└── runtime/                pontos de entrada de servidor, worker e CLI
```

`python_worker/planvision_pdf.py` é o processo de inspeção local. Ele extrai páginas e texto, combina códigos textuais, componentes rasterizados por cor e uma primeira busca de formas vetoriais compactas via PyMuPDF, e produz recortes e evidências dos candidatos. Sua separação interna entre detecção e descrição continua como trabalho futuro: hoje essas saídas são construídas em conjunto pelo processamento de página.

## Direção das dependências

- `domain` não importa `application`, `infrastructure`, `interfaces` ou provedores externos.
- `application` define e coordena casos de uso usando contratos de domínio; não deve conhecer Express, SQL ou detalhes HTTP.
- `adapters/ai` converte fichas de evidência e opções ativas da biblioteca em chamadas estruturadas e valida as respostas dos provedores. O Jev não recebe imagens.
- `infrastructure` implementa banco, fila, biblioteca versionada, logs e armazenamento.
- `interfaces/http` valida entradas, chama casos de uso/repositórios e converte resultados em respostas HTTP.
- `runtime` compõe as dependências e inicia um processo específico.

Ainda existem imports diretos de implementações em alguns pontos da aplicação. A próxima refatoração de arquitetura deve introduzir portas explícitas apenas onde reduz acoplamento real; não é necessário criar abstrações genéricas para cada função.

## Entradas de execução

Os comandos do `package.json` apontam para módulos em `src/runtime/`:

| Comando | Entrada |
|---|---|
| `npm run dev` / `npm start` | `runtime/server.ts` |
| `npm run worker` | `runtime/worker.ts` |
| `npm run mcp` | `runtime/mcp-server.ts` |
| `npm run analyze -- <arquivo.pdf>` | `runtime/analyze.ts` |
| `npm run evaluate:references -- <manifest.json>` | `runtime/evaluate-references.ts` |
| `npm run db:ensure` | `runtime/ensure-database.ts` |
| `npm run db:migrate` | `runtime/migrate.ts` |
| `npm run muse:check` | `runtime/muse-check.ts` |

## Fluxo de análise no código atual

1. A interface HTTP recebe o PDF, lê o retrato ativo do catálogo e cria a análise com a versão exata da biblioteca.
2. O worker carrega esse retrato imutável do PostgreSQL e grava um snapshot de trabalho para a inspeção local. Uma edição posterior não muda as opções dessa análise.
3. O worker Python separa páginas e regiões e combina três pistas para localizar candidatos: códigos extraídos do texto do PDF, componentes vermelho/verde no raster e formas vetoriais compactas via PyMuPDF. A primeira busca vetorial cobre curvas circulares, quadriláteros e agrupamentos poligonais próximos; mantém seu método de origem no candidato e não depende da cor para admitir formas. Os caminhos selecionados são convertidos em recortes e evidências geométricas neutras. A separação conceitual entre detecção e descrição existe no fluxo, mas as duas ainda são calculadas juntas dentro do processamento de página.
4. Quando Jev ou Muse está habilitado, rótulos vetoriais e códigos do projeto entram como evidência, não como classificação pronta. O Jev recebe candidatos em lotes e opções ativas da biblioteca, incluindo significado e descrição textual; a ausência de legenda ou de vetor visual não impede a consulta. O Jev não recebe fotos. Se Muse for o provedor visual, as fotos mais relacionadas da biblioteca podem ser anexadas às fichas, com limite de 12 itens e uma imagem por item.
5. Só a saída do provedor de decisão cria classificação no caminho com IA. A aplicação deduplica, conserva conflitos e aplica os dois gates configurados para aceitação automática: confiança da decisão e probabilidade da classe. Os valores padrão atuais são 0,75 para ambos; isso é um limite operacional, não uma medida de acerto.
6. A interface permite revisar, corrigir e aprovar. A revisão, reclassificação e os relatórios usam o retrato do catálogo salvo com a análise.

## Identidade, acesso e autoria

### O que existe no código

A migration `007_user_access.sql` introduz usuários, concessões granulares de permissão, sessões persistidas por hash do token e uma trilha de auditoria de acesso. A migration `011_user_profile_settings.sql` registra alterações de perfil e senha. O serviço aplica hierarquia de usuários subordinados e só permite delegar permissões recebidas como delegáveis. A API já contém sessão por usuário, perfil, troca autenticada de senha e rotas de gestão de usuários/permissões. A interface `/access.html` apresenta login, perfil e gestão administrativa. Há testes de regras e algumas rotas HTTP; ainda falta testar a matriz completa de autorização de análises/artefatos e as transações de acesso em PostgreSQL com várias contas.

As análises novas podem guardar `owner_user_id`; os registros de conferência guardam `actor_user_id`. A listagem do histórico aplica escopo no repositório e usa paginação por cursor ancorada no ID da última análise da página, preservando a posição quando novas análises chegam durante a navegação. O endpoint mantém `offset` para compatibilidade, mas a UI usa cursor. A criação de usuário, permissões iniciais e eventos correspondentes de auditoria são persistidos na mesma transação. As rotas de análise consultam a propriedade e as permissões de leitura/revisão antes de responder. A autenticação de usuários usa hashes de senha; tokens de sessão não são persistidos em texto puro. Com `NODE_ENV=production`, o servidor HTTP falha na inicialização se faltar PostgreSQL ou a senha para bootstrap do primeiro administrador. A senha inicial precisa ter pelo menos 12 caracteres; o modo em memória não pode escutar em endereço externo sem senha compartilhada. Mutações autenticadas por cookie exigem uma origem correspondente ao host. A recuperação break-glass é um comando local interativo, restrito a um superadmin ativo existente, transacional e auditado; não cria contas nem expõe uma rota web. Essas proteções têm testes unitários/HTTP, mas ainda não foram verificadas com proxy de produção ou uma matriz de contas no PostgreSQL.

### O que ainda precisa ser verificado ou concluído antes da liberação

- Aplicar e validar a migration em banco limpo e em banco existente, inclusive rollback/recuperação e compatibilidade com análises antigas.
- Testar a matriz completa de acesso — usuário de análise, revisor, leitor/editor da biblioteca, gestor de usuários e administrador de configurações — com casos de acesso próprio, subordinado, equipe e fora da equipe.
- Verificar isolamento em todas as rotas e artefatos, incluindo arquivos, relatórios, eventos, histórico, aprendizagem e downloads; a autorização de um endpoint não deve ser tomada como prova para os demais.
- Definir como tratar análises antigas sem proprietário. A coluna aceita `NULL`; não se deve atribuir autoria histórica sem evidência.
- Validar as barreiras de inicialização, senha de bootstrap, origem contra CSRF e configuração de proxy em ambiente representativo; manter o modo em memória restrito a loopback ou autenticação explícita.
- Revisar login, limites de tentativa, sessão, delegação, desativação e recuperação de conta; auditar alterações de acesso e comprovar a revogação de sessões.

As permissões são capacidades independentes e evolutivas, não papéis fixos. A política inicial contempla `analyses.create`, escopos `analyses.read_*` e `analyses.review_*`, `library.read`, `library.write`, `admin.settings`, `admin.users`, `access.delegate` e `learning.read`. A tela não deve oferecer automaticamente poderes que o gestor não recebeu para delegar. A lista de permissões no código é um primeiro contrato; alterações futuras devem ser versionadas e auditadas.

### MCP local para Jev e Muse

`npm run mcp` inicia um servidor MCP por stdio para um cliente de IA local. Ele oferece consulta textual à biblioteca, comparação de uma ficha textual pelo Jev e, quando habilitado, descrição de uma imagem em memória pelo Muse. A comparação sempre requer revisão humana; scores e confiança são estimativas não calibradas. O Jev não recebe imagens, e a ferramenta de descrição não persiste a imagem localmente.

O processo lê catálogo e configurações do banco existente no início e não executa migrações. A identidade do cliente MCP não é vinculada a uma sessão PlanVision nem a grants individuais; o acesso é o do processo local que iniciou o comando e ele usa os provedores configurados naquele ambiente. Portanto, este MCP é uma integração local confiável, não um endpoint multiusuário remoto. Não o exponha como serviço compartilhado até implementar identidade, autorização e auditoria por chamada.

## Dossiê da análise, auditoria e desfazer/refazer

O produto tem agora quatro peças com propósitos distintos: eventos operacionais em `analysis-trace.jsonl`, snapshots reversíveis em `review_history`, feedback de revisão em `review_feedback` e uma primeira trilha persistente em `analysis_dossier_events`. O dossiê registra criação, saída salva do pipeline, ações de revisão, desfazer/refazer, falha, aprovação e reflexão do Muse. A reflexão é disparada pelo revisor, não ao abrir ou baixar o memorial; respostas válidas ficam como novos eventos. As revisões guardam autor, estado antes/depois e dados do feedback; o motivo de descarte pode estar nos eventos. O memorial pode ser consultado em `/api/v1/analyses/:id/dossier` e baixado em `/api/v1/analyses/:id/dossier.md`. O trigger do banco rejeita `UPDATE` nesses eventos; exclusão em cascata ao excluir uma análise continua possível.

### Primeira versão e lacunas

A primeira versão já reúne hash/nome do arquivo, snapshot não secreto de configuração e versões do catálogo/itens, provedor/modelos, limiares, resolução, regiões resumidas de layout, contagens por etapa, ocorrências/candidatos com evidências estruturadas, eventos humanos com snapshots, autoria, motivo de descarte, aprovação e reflexão opcional. Não grava chaves, prompts/respostas brutas, texto livre no contexto da reflexão ou bytes de imagem. A reflexão recebe contagens da sessão e até 25 ações humanas recentes categorizadas; nomes de arquivos, hashes, usuários, observações OCR derivadas do PDF e notas livres não são enviados. O servidor valida os números de eventos citados pela IA e recusa salvar uma reflexão se a sequência de eventos mudou durante a chamada. O prompt exige separar fatos de hipóteses e declarar que aprovação humana não comprova acerto nem que contagens históricas sejam o estado líquido atual. O dossiê agora preserva a última etapa e o percentual antes de uma falha, durações instrumentadas das principais etapas e o tempo de geração de relatórios; o benchmark informa espera em fila, execução, relatórios, P95 total e média/P50/P95 para cada etapa medida. Essas estatísticas por etapa usam somente amostras disponíveis no conjunto, e execuções antigas ou falhas sem duração instrumentada não entram nelas. As referências ainda são listadas no nível da reflexão, não vinculadas a cada afirmação, e a operação permanece parcialmente documentada. Faltam:

- custos/tokens, chamadas/tentativas e durações das etapas que terminam em falha antes de salvar a proveniência final;
- referência por afirmação da reflexão a eventos/evidências, sem enviar prompts ou respostas brutas;
- reprodução ponta a ponta da transação de conferência em PostgreSQL real e testes de falha/concorrência nesse banco; as mutações revisadas, snapshots, feedback, histórico e evento do dossiê agora compartilham uma transação e um bloqueio por análise;
- métricas da validação humana e comparação sistemática entre recomendações e resultado revisado.

`analysis_dossier_events` é append-only na aplicação e possui bloqueio de `UPDATE` no banco. Não há hash encadeado nem prova criptográfica de integridade. `review_history` continua sendo a pilha operacional de snapshots para desfazer/refazer; eventos de undo/redo são adicionados ao dossiê sem apagar a ação anterior. Conteúdo confidencial de provedores — chaves, tokens e credenciais — nunca deve entrar nos eventos ou relatórios.

## Motivos de descarte e qualidade do feedback

O front agora permite escolher rapidamente `não é item de segurança`, `fora da área útil`, `duplicado`, `artefato/detecção incorreta`, `classe incorreta`, `não consegui confirmar` ou `outro`, com complemento livre opcional. A migration `008_review_discard_reasons.sql` persiste código e texto na ocorrência/candidato atual e no `review_feedback`; undo/redo os conserva pelos snapshots. O valor passa a fazer parte do feedback e do dossiê.

Os descartes efetivos agora podem voltar ao Jev como contraexemplos separados das confirmações positivas, limitados a `não é item de segurança`, `fora da área útil` e `artefato/detecção incorreta`. O repositório exclui a própria análise, ações desfeitas e rótulos ambíguos; envia a descrição visual neutra e o motivo categorizado, sem texto livre. `duplicado`, `classe incorreta`, `não consegui confirmar` e `outro` ficam de fora porque não afirmam que o candidato não é um item de segurança. Isso é contexto de decisão para o Jev, não treino do detector, fine-tuning ou calibração. A utilidade desses contraexemplos ainda precisa ser medida em conjunto humano separado.

## Entrada de plantas CAD: PDF, DWG e DXF

Hoje a entrada da análise aceita PDF; não existe leitura ou conversão de DWG no produto. PDF é o caminho mais simples para manter a análise atual funcionando, e uma [plotagem bem configurada do AutoCAD para PDF](https://help.autodesk.com/cloudhelp/ENU/AutoCAD-Web-Help/files/Drafting-and-Creating/AutoCAD_Web_Help_Plottopdf_html.html) pode preservar texto e vetores úteis. DWG pode acrescentar semântica CAD — por exemplo, entidades, layers e blocos — quando o arquivo foi organizado dessa forma, mas isso não garante melhor resultado: layers inconsistentes, referências externas, blocos explodidos e layouts diferentes precisam ser tratados e avaliados.

Direção recomendada para compatibilidade gradual:

1. Continuar aceitando PDF como caminho atual e linha de base.
2. Preservar o DWG original e, numa primeira integração, gerar um PDF plotado para o fluxo que já existe. Registrar o layout, escala e opções da conversão e sinalizar falha de fontes ou referências externas.
3. Gerar DXF como artefato suplementar apenas com um leitor/conversor cuja licença permita o uso pretendido. Um extrator CAD separado poderá aproveitar layers, blocos e entidades; sua evidência precisa ser comparada com a detecção atual antes de influenciar aprovações.
4. Validar com arquivos DWG reais e seus PDFs plotados correspondentes, incluindo model space, layouts, blocos e Xrefs, antes de habilitar a análise CAD em produção.

O `ezdxf` lê DXF, não DWG; a documentação oficial descreve o uso do ODA File Converter para converter DWG em DXF. O ODA File Converter é divulgado como download gratuito para uso não comercial por quem não é membro, portanto isso não basta para autorizar seu uso num produto comercial hospedado. Para uso comercial será necessário confirmar a licença de um SDK/conversor CAD, como ODA Drawings SDK ou Autodesk RealDWG. Consulte as [notas do ezdxf sobre DWG](https://ezdxf.readthedocs.io/en/stable/addons/odafc.html), a [licença/FAQ do ODA File Converter](https://www.opendesign.com/faq/question/what-are-oda-viewer-and-oda-file-converter), o [ODA Drawings SDK](https://www.opendesign.com/products/drawings) e a [API Autodesk RealDWG](https://aps.autodesk.com/developer/overview/realdwg-api).

Decisão operacional: PDF é mais fácil para nós agora; DWG é uma entrada adicional que pode enriquecer a análise se o arquivo e a licença permitirem. Converter DWG para PDF, sozinho, dá compatibilidade inicial, mas não aproveita a estrutura CAD. A melhoria potencial vem numa etapa DXF/CAD complementar, medida contra os PDFs correspondentes.

## Biblioteca de símbolos

`/admin.html` é a interface administrativa da biblioteca. Com controle de acesso e PostgreSQL ativos, a API exige sessão de usuário e verifica permissões de leitura/escrita da biblioteca. O caminho legado de senha compartilhada ainda existe quando o serviço de identidade não está configurado; o servidor recusa esse modo quando `NODE_ENV=production`. Alterações persistentes na biblioteca requerem PostgreSQL. A lista inicial IT4 é semeada uma vez do JSON curado atual. Os itens personalizados usam os mesmos IDs estáveis e contratos de classificação dos itens IT4.

As tabelas `symbol_library_versions` e `symbol_library_catalog_releases` preservam versões do item e retratos globais imutáveis. `analyses.catalog_version` aponta para o retrato selecionado quando a análise foi criada. Desativar um item o remove somente de retratos futuros; imagens antigas ficam retidas porque versões anteriores podem referenciá-las. Fotos ficam em `symbol_library_images` como bytes e nunca são inseridas na resposta pública do catálogo.

O significado e a descrição visual são enviados ao Jev como texto. A foto só entra no caminho multimodal do Muse; ela não vira embedding nem descrição textual automaticamente. As conferências humanas agora podem acrescentar ao estado do Jev exemplos textuais de ocorrências anteriores, sem enviar imagens nem treinar os pesos do modelo.

O passo 3 ainda não tem contratos internos separados para `DetectedCandidate` e `CandidateEvidence`, e a delimitação automática de regiões mistas precisa de avaliação. A organização por pastas não deve ser confundida com essas capacidades já concluídas.

## Aprendizado com conferências

As ações humanas de aceitar, reclassificar, descartar, mover, redimensionar, classificar um candidato e adicionar uma ocorrência passam por `application/learning/review-feedback.ts`. O evento associa:

- rótulo supervisionado (`class_confirmed`, `class_corrected`, `false_positive`, `localization_corrected` ou `manual_positive`);
- item proposto, confirmado ou descartado, quando disponível;
- caixa anterior e caixa corrigida, em coordenadas normalizadas;
- `analysisId`, hash do PDF, `sheetId`, número da página e versão do catálogo;
- descrição neutra do candidato, montada com a mesma forma, cor e relações textuais usadas na comparação;
- atributos textuais e geométricos já disponíveis, incluindo saída/tentativas e nota do Jev quando existentes;
- referência ao registro de histórico para desfazer, refazer e descartar ramos substituídos.

O PostgreSQL persiste o evento em `review_feedback` na mesma transação do histórico. O repositório em memória implementa o mesmo contrato para desenvolvimento. A API `GET /api/v1/learning/feedback` devolve os eventos efetivos por padrão, com paginação de até 500 por chamada. `effectiveOnly=false` inclui eventos desfeitos ou substituídos para auditoria. Nenhuma imagem, caminho de arquivo, nem conteúdo do PDF é retornado.

### O que essa primeira entrega de aprendizado faz

Ela acumula decisões humanas limpas, liga correções de área à página e às caixas antiga/nova, e permite exportar exemplos de evidência estruturada para avaliação ou preparação de dados. Em análises seguintes, a recuperação consulta somente exemplos efetivos que uma pessoa confirmou para o mesmo ID de item, exclui a análise atual e escolhe até dois exemplos por item e até dois itens por candidato. A seleção considera código, ranking visual local e semelhança textual da descrição. Esses textos entram no critério da opção como variações observadas; continuam sendo evidência auxiliar, e o Jev pode se abster.

A descrição, o rótulo humano e os campos de confiança/probabilidade originais do Jev permanecem no evento para auditoria. A nota histórica não é reenviada ao Jev como apoio da classe: em uma reclassificação, aquela nota pode pertencer à classe errada que o modelo havia sugerido. O histórico do feedback continua ligado ao `review_feedback`; não foi criado um segundo banco de exemplos.

### O que ela ainda não faz

Não há fine-tuning do Jev, treino de detector visual, criação de crops, calibração de confiança nem alteração dos limiares após uma conferência. A única mudança automática entre análises é a recuperação contextual dos exemplos humanos descritos acima. Ela ainda precisa ser comparada com um conjunto de referência antes de ser tratada como ganho de acurácia. Para treinar visão, uma etapa offline deverá buscar o PDF pela análise, recortar a região com página/caixa, revisar/remover duplicatas e produzir partições por documento. Treino e aprovação de uma versão exigem conjunto de validação separado e métricas por classe; as amostras do mesmo PDF não podem vazar entre treino e validação.

## Banco e migrações

As migrações numeradas em `migrations/` rodam em ordem e são registradas em `schema_migrations`. A inicialização usa advisory lock para evitar dois processos aplicando o schema simultaneamente. `001_initial.sql` mantém compatibilidade com bancos existentes; `002_review_learning.sql` adiciona histórico e feedback supervisionado; `003_symbol_library.sql` adiciona imagens, versões e retratos imutáveis da biblioteca; `004_review_example_lookup.sql` indexa exemplos humanos efetivos para recuperação por item; `005_runtime_settings.sql` persiste as configurações editáveis; `006_visual_description_profiles.sql` registra os perfis visuais; `007_user_access.sql` acrescenta usuários, permissões, sessões, auditoria de acesso e vínculos iniciais de autoria; `008_review_discard_reasons.sql` persiste motivo/código de descarte; `009_analysis_dossier_events.sql` acrescenta eventos do dossiê separados do undo/redo; `010_dossier_ai_reflection.sql` permite persistir as reflexões como eventos append-only; `011_user_profile_settings.sql` audita alterações de perfil/senha e alinha as restrições de eventos do dossiê ao código atual; `012_superadmin_recovery.sql` registra a ação local de recuperação de senha. A existência do arquivo de migração não prova que ele já foi aplicado em cada banco.

## Próximas entregas técnicas

O corpus local foi inventariado em 03/10/2026 sem abrir arquivos de segredo: há **47 PDFs**, agrupados por hash em apenas **dois projetos/grupos de origem**. A contagem de arquivos não equivale à quantidade de projetos independentes. Esse corpus permite variar pranchas e documentos dentro dos grupos existentes, mas não oferece ainda diversidade suficiente para declarar generalização fora desses projetos.

| Release | Entrega | Critério para avançar |
|---|---|---|
| 0. Preparação e baseline | Registrar versão do código, banco, permissões, corpus e configuração; inventariar análises antigas sem presumir autoria; preparar casos de acesso e referência humana | Reprodutibilidade do inventário; riscos e cobertura conhecidos; nenhum dado histórico recebe autor inventado |
| 1. Identidade e isolamento | Validar login, sessões, hierarquia e delegação; cobrir rotas, documentos e artefatos; definir operação sem fallback compartilhado em produção e tratamento de registros sem dono; testar recuperação local do superadmin | Matriz autorizada/negada por usuário/equipe/admin; integração em PostgreSQL real; migração de banco existente revisada; recuperação auditada testada; falha de isolamento bloqueia release |
| 2. Dossiê factual | **Primeira versão:** proveniência segura, evidências estruturadas, diffs atômicos, memorial factual, última etapa antes de falha e durações parciais da execução/relatório. Completar percentis por etapa, custos/chamadas, hashes em toda a trilha e validação em banco persistente | Uma análise de ponta a ponta pode ser reaberta e auditada, inclusive depois de desfazer/refazer; versões, autoria, operação e artefatos liberados são rastreáveis |
| 3. Feedback de descarte | **Primeira versão:** motivo rápido e complemento opcional persistidos no estado e no feedback; três motivos explícitos voltam como contraexemplos separados | Validar o impacto em conjunto humano; manter rótulos ambíguos fora e não chamar recuperação contextual de treinamento |
| 4. Relatórios e reflexão | **Primeira versão:** reflexão sob demanda com contagens e ações categorizadas, persistida no dossiê e exibida no resultado | Validar o endpoint e a migration no PostgreSQL; acrescentar referências por afirmação a eventos/evidências; comparar a reflexão com um conjunto humano revisado; segredos e notas livres nunca são enviados |
| 5. Validação controlada | Usar o avaliador offline `src/application/evaluation/reference-benchmark.ts` e `npm run evaluate:references` com o protocolo em [`VALIDACAO_REFERENCIA_HUMANA.md`](VALIDACAO_REFERENCIA_HUMANA.md); anotar integralmente a Planta Exemplo e projetos separados | Referência humana adjudicada, relatório reproduzível por partição/classe/método e métricas de confiança/aprovação; sem promoção baseada apenas em totais operacionais |

Em paralelo à identidade/dossiê, manter as entregas de qualidade da análise: (a) conjunto de referência por planta; (b) métricas de recall, falsos positivos, duplicatas/localização, fidelidade da descrição, cobertura de opções, decisão/abstenção do Jev, precisão das aprovações automáticas e tempo por etapa; (c) melhorar área útil e cobertura dos detectores — incluindo luminárias de emergência — a partir dos erros medidos; (d) revisar catálogo e descrições contrastivas; (e) separar funções de delimitação, `detectCandidate` e `describeCandidate`; e (f) otimizar desempenho sem degradar a cobertura. Calibração ou treino com feedback só deve ser avaliado depois da referência humana e com partição por projeto/documento, evitando vazamento entre treino e validação.

### Priorização consultada ao Jev em 30/09/2026

O Jev `jev-1.13.0` recebeu somente o resumo do projeto e métricas operacionais da última análise de `PLANTA_EXEMPLO.pdf` (53 candidatos, 35,6 s de inspeção local, 3,6 s no Jev, 39,3 s total, 34 aceitos automaticamente e 19 conflitantes). O estado também dizia explicitamente que ainda não há referência humana e que esses totais não demonstram acurácia.

| Pergunta | Resposta do Jev | Como aplicar |
|---|---|---|
| Primeiro marco para melhorar a análise com confiança | Conjunto de referência (`benchmark`), confiança 0,99; probabilidade 0,99 | Começar pela anotação e avaliação. Ela mostra se o gargalo é detectar, descrever, cadastrar opções ou classificar. |
| Melhoria complementar em paralelo | Completar o catálogo (`catalog`), probabilidade 0,36; otimizar inspeção (`speed_profile`) veio logo depois com 0,31; confiança total 0,25 | Tratar como orientação fraca, não desempate. Começar descrições enquanto se instrumenta o tempo, sem aumentar aprovação automática. |
| Hipótese prioritária para investigar | Conjunto de referência e cobertura de detecção empataram em 0,43 cada; confiança 0,33 | Os dados atuais não isolam a causa. Comparar as mesmas ocorrências nas etapas de detecção, descrição, opções e decisão. |

Essa chamada foi uma consulta de planejamento em `Choice`: resultado estruturado do Jev para apoiar a ordem do trabalho, não uma validação independente da arquitetura ou das métricas. O restante do plano continua subordinado a resultados humanos medidos por documento.

Consulte também [`ESPECIFICACAO_FLUXO_ANALISE_PLANVISION.md`](ESPECIFICACAO_FLUXO_ANALISE_PLANVISION.md) para requisitos e estado por etapa.
