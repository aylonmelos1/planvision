# Arquitetura do PlanVision

**Estado:** camadas principais e biblioteca administrativa versionada aplicadas em 30/09/2026. É uma organização incremental: os módulos existentes foram movidos e as dependências redirecionadas; ainda não há fronteiras impostas por lint nem todos os processos do PDF foram extraídos em serviços pequenos.

## Mapa de pastas

```text
src/
├── domain/                 tipos, erros e regras sem dependência de I/O
├── application/
│   ├── analysis/           coordenação das etapas de análise e relatórios
│   └── learning/           transformação das conferências em rótulos
├── adapters/ai/            contratos de integração Jev e Muse
├── infrastructure/
│   ├── persistence/        repositórios, catálogo por análise e biblioteca versionada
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
| `npm run analyze -- <arquivo.pdf>` | `runtime/analyze.ts` |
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

`/admin.html` é a interface administrativa. A autenticação usa `ADMIN_PASSWORD` e um cookie assinado de oito horas; a alteração persistente requer PostgreSQL. A lista inicial IT4 é semeada uma vez do JSON curado atual. Os itens personalizados usam os mesmos IDs estáveis e contratos de classificação dos itens IT4.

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

As migrações numeradas em `migrations/` rodam em ordem e são registradas em `schema_migrations`. A inicialização usa advisory lock para evitar dois processos aplicando o schema simultaneamente. `001_initial.sql` mantém compatibilidade com bancos existentes; `002_review_learning.sql` adiciona o histórico necessário ao feedback supervisionado; `003_symbol_library.sql` adiciona imagens, versões e retratos imutáveis da biblioteca; `004_review_example_lookup.sql` indexa os exemplos humanos efetivos para recuperação por item.

## Próximas entregas técnicas

1. Criar um conjunto de referência anotado por planta, usando as correções humanas existentes como ponto de partida e revisão explícita das caixas e classes.
2. Publicar métricas separadas por etapa e classe: recall e falsos positivos da detecção, duplicatas/localização, fidelidade da descrição, cobertura das opções, acerto e abstenção do Jev, precisão das aprovações automáticas e tempo por etapa.
3. Com essa linha de base, melhorar delimitação da região útil e cobertura dos detectores, priorizando classes que não viram candidatos (incluindo luminárias de emergência) sem piorar os falsos positivos.
4. Completar e revisar os significados em texto e as sete descrições visuais ausentes na biblioteca; escrever definições contrastivas para símbolos parecidos e medir se isso muda o acerto humano-validado.
5. Extrair contratos e funções próprios para delimitação da planta, `detectCandidate` e `describeCandidate` no worker Python. Manter posição e proveniência separadas da descrição neutra.
6. Otimizar a inspeção local, hoje a parcela maior do tempo observado na planta exemplo. Medir p50/p95 de renderização, OCR e detectores em vários PDFs; qualquer redução de DPI precisa passar pela mesma avaliação de cobertura.
7. Só depois da avaliação testar calibração ou treinamento offline com feedback humano. Separar treino e validação por documento, manter uma versão anterior para comparação e publicar somente se atingir os limites registrados.

### Priorização consultada ao Jev em 30/09/2026

O Jev `jev-1.13.0` recebeu somente o resumo do projeto e métricas operacionais da última análise de `PLANTA_EXEMPLO.pdf` (53 candidatos, 35,6 s de inspeção local, 3,6 s no Jev, 39,3 s total, 34 aceitos automaticamente e 19 conflitantes). O estado também dizia explicitamente que ainda não há referência humana e que esses totais não demonstram acurácia.

| Pergunta | Resposta do Jev | Como aplicar |
|---|---|---|
| Primeiro marco para melhorar a análise com confiança | Conjunto de referência (`benchmark`), confiança 0,99; probabilidade 0,99 | Começar pela anotação e avaliação. Ela mostra se o gargalo é detectar, descrever, cadastrar opções ou classificar. |
| Melhoria complementar em paralelo | Completar o catálogo (`catalog`), probabilidade 0,36; otimizar inspeção (`speed_profile`) veio logo depois com 0,31; confiança total 0,25 | Tratar como orientação fraca, não desempate. Começar descrições enquanto se instrumenta o tempo, sem aumentar aprovação automática. |
| Hipótese prioritária para investigar | Conjunto de referência e cobertura de detecção empataram em 0,43 cada; confiança 0,33 | Os dados atuais não isolam a causa. Comparar as mesmas ocorrências nas etapas de detecção, descrição, opções e decisão. |

Essa chamada foi uma consulta de planejamento em `Choice`: resultado estruturado do Jev para apoiar a ordem do trabalho, não uma validação independente da arquitetura ou das métricas. O restante do plano continua subordinado a resultados humanos medidos por documento.

Consulte também [`ESPECIFICACAO_FLUXO_ANALISE_PLANVISION.md`](ESPECIFICACAO_FLUXO_ANALISE_PLANVISION.md) para requisitos e estado por etapa.
