# PlanVision

MVP interno para quantificação assistida de itens de segurança contra incêndio em plantas PPCI.

## Princípios

- PDF vetorial primeiro; raster e OCR como fallback.
- A detecção combina caminhos vetoriais compactos, componentes rasterizados por cor e rótulos textuais; cor é evidência auxiliar e não é requisito para criar candidato.
- A planta é a fonte da busca; a legenda do projeto é evidência auxiliar. A biblioteca ativa fornece as opções de classificação.
- Os itens disponíveis vêm de uma biblioteca versionada no PostgreSQL. A IT4 entra como conteúdo inicial; a sessão administrativa também permite cadastrar símbolos próprios, significados e fotos de referência.
- Detectores locais encontram candidatos e extraem geometria/textos. Quando habilitado, o Jev recebe somente estado estruturado sem imagens e decide a correspondência IT4; Muse Spark e Gemini Flash são provedores multimodais selecionáveis para leitura visual.
- O classificador sugere rótulos para candidatos físicos. O servidor calcula as quantidades a partir de ocorrências revisáveis; candidatos ambíguos ou não classificados ficam fora do total até uma decisão.
- Legendas, detalhes, notas e carimbos não entram na contagem.
- As correções humanas são registradas como rótulos de aprendizado, ligadas à evidência e à página/área de origem. O registro cria um conjunto supervisionado auditável; não retreina nem publica pesos automaticamente.
- O resultado é apoio interno, não laudo nem aprovação de conformidade.

## Organização do código

O código de produto está separado por responsabilidade em [`src/`](src/):

- `domain/`: tipos, erros e regras centrais de confiança;
- `application/`: orquestração da análise, relatórios, avisos e captura de feedback;
- `adapters/ai/`: integração com Jev e Muse;
- `infrastructure/`: catálogo, fila, logs, arquivos e persistência em memória/PostgreSQL;
- `interfaces/http/`: API e servidor web;
- `runtime/`: pontos de entrada para servidor, worker, análise local e migrações.

Os limites e as regras de dependência estão em [`docs/ARQUITETURA.md`](docs/ARQUITETURA.md), incluindo a seção sobre biblioteca e versões de símbolos. O fluxo em etapas está em [`docs/fluxo-analise-planvision.html`](docs/fluxo-analise-planvision.html), e a especificação com o estado de implementação está em [`docs/ESPECIFICACAO_FLUXO_ANALISE_PLANVISION.md`](docs/ESPECIFICACAO_FLUXO_ANALISE_PLANVISION.md).

## Executar localmente

```bash
npm ci
cp .env.example .env
npm run dev
```

Use Node.js `22.23.2` (`.nvmrc`). The production image uses the same Node release.

Abra `http://127.0.0.1:3000`. Sem PostgreSQL ou Redis configurados, o MVP usa armazenamento em memória e processamento local em segundo plano. Com `DATABASE_URL` e `REDIS_URL`, usa PostgreSQL e BullMQ. Se apenas Redis estiver configurado, ele é ignorado para evitar que a fila sobreviva a um cadastro que está somente na memória.

O padrão escuta somente em `127.0.0.1`. Configure `ADMIN_PASSWORD` para abrir `/admin.html` e editar a biblioteca; as alterações precisam de PostgreSQL (`DATABASE_URL`). Se o serviço for exposto em outra interface, configure também `SINGLE_USER_PASSWORD` e use HTTPS.

Para processar uma planta sem abrir a interface:

```bash
npm run analyze -- docs/PLANTA_EXEMPLO.pdf
```

O worker Python precisa do Poppler (`pdfinfo`, `pdftohtml` e `pdftoppm`) para ler e rasterizar PDFs. PyMuPDF e OpenCV completam a detecção geométrica e visual; sem eles, o sistema marca o resultado como incompleto e exige revisão. Tesseract em português e RapidOCR habilitam os caminhos locais de OCR. O perfil de produção fixa essas dependências em [`python_worker/requirements.txt`](python_worker/requirements.txt); para instalação manual, use Python 3.11 (`.python-version`) e:

```bash
uv venv --python 3.11 .venv
uv pip sync --python .venv/bin/python python_worker/requirements.txt
```

Instale também `poppler-utils`, `tesseract-ocr` e `tesseract-ocr-por` no sistema. Na tela de trabalho, “Continuar depois” deixa o job rodando no servidor; ao retornar, a análise é recuperada pelo histórico local do navegador. O painel opcional “Ver o processo da análise” mostra as etapas sem expor conteúdo do PDF ou credenciais.

Em Ubuntu/Debian, `npm run install:all` instala os pacotes de sistema necessários, prepara Node e Python, sincroniza as dependências travadas e compila a aplicação. Na VPS, o deploy chama esse comando para cada release e conserva os ambientes Python versionados para permitir rollback.

## Acompanhamento e falhas

Os logs operacionais usam `tslog`. Configure `LOG_FORMAT=json` ou `LOG_FORMAT=pretty` no `.env` (o padrão continua sendo `json`) e defina o nível mínimo com `LOG_LEVEL` (`SILLY`, `TRACE`, `DEBUG`, `INFO`, `WARN`, `ERROR` ou `FATAL`; o padrão é `INFO`). Valores inválidos interrompem a inicialização com uma mensagem que lista as opções aceitas. No modo pretty, etapas conhecidas aparecem em português com contagens, prancha, lote, duração e códigos seguros quando disponíveis; heartbeats e atualizações repetidas são compactados. Nomes de arquivos, mensagens brutas de erro, prompts, conteúdo do PDF, credenciais e dados pessoais são mascarados. O modo JSON mantém códigos de evento e campos estruturados, com os mesmos dados sensíveis sanitizados. A trilha da análise continua em JSONL em `data/jobs/<analysis-id>/artifacts/analysis-trace.jsonl`; ela não espera o PDF inteiro terminar para aparecer.

Se o Redis perder o job ou o worker deixar de renovar a comunicação, a análise é marcada como `failed` com um código como `QUEUE_JOB_STALLED` e o front mostra a causa, a última atividade e o histórico. Na inicialização, jobs que ficaram como falhos são reconciliados para não deixar a interface presa em “em andamento”.

## MCP local

`npm run mcp` inicia o servidor stdio para clientes de IA locais. O guia de configuração e as ferramentas estão em [`docs/MCP_LOCAL.md`](docs/MCP_LOCAL.md). O processo herda os privilégios locais e ainda não aplica permissões por usuário MCP; não o exponha como serviço remoto multiusuário.

Se a equipe perder acesso à conta superadministradora, há um procedimento local de recuperação em [`docs/RECUPERACAO_SUPERADMIN.md`](docs/RECUPERACAO_SUPERADMIN.md). Ele não é um endpoint web e só redefine uma conta superadmin ativa que já existe.

Para análises longas, prefira o servidor sem watch e um worker separado, evitando que uma edição de código reinicie o worker no meio de um job:

```bash
RUN_EMBEDDED_WORKER=false npm run start
npm run start:worker
```

## Serviços locais opcionais

`docker-compose.yml` serve somente para desenvolvimento local. Ele limita as portas ao loopback, exige uma senha definida por você e mantém os dados do Redis em volume. Não use esse arquivo como stack de produção.

Defina `PLANVISION_LOCAL_POSTGRES_PASSWORD` no `.env`; use a mesma senha, codificada para URL se necessário, em `DATABASE_URL`. Configure `REDIS_URL=redis://127.0.0.1:6379`:

```bash
docker compose up -d postgres redis
```

Depois de compilar, execute `npm run build` e `npm run db:migrate:dist`. Na primeira inicialização, o PlanVision verifica o banco administrativo `POSTGRES_ADMIN_DATABASE=postgres` e cria automaticamente o banco-alvo se ele não existir; o usuário PostgreSQL precisa ter a permissão `CREATEDB`. O servidor também inicializa o schema quando encontra um banco configurado. Para implantação na VPS e configuração do workflow GitHub Actions, consulte [`docs/DEPLOY_PRODUCTION.md`](docs/DEPLOY_PRODUCTION.md).

O workflow [`CI/CD`](.github/workflows/ci.yml) executa lint, typecheck, build, testes Node com PostgreSQL, verifica o serviço Redis e executa os testes Python; somente `master` envia releases para a VPS. Em produção, o PM2 mantém `planvision-web` e `planvision-worker` separados usando [`ecosystem.config.cjs`](ecosystem.config.cjs). O deploy confirma `/healthz`, `/readyz`, `/login`, uma API protegida e o worker online; falhas acionam rollback. O `.env` e os dados persistentes permanecem na VPS, fora das releases. Os detalhes e os três secrets SSH estão em [`docs/DEPLOY_PRODUCTION.md`](docs/DEPLOY_PRODUCTION.md).

As migrações também criam a biblioteca versionada de símbolos. Ela importa o catálogo inicial da IT4 uma vez; alterações feitas em `/admin.html` ficam no banco e são usadas em análises novas. Desativar um item o retira das próximas decisões sem apagar versões ou afetar análises já criadas.

Se quiser executar somente essa verificação/criação:

```bash
npm run db:ensure
```

## Modelo externo

Para usar o Jev como classificador principal, configure `JEV_ENABLED=true`, `TYPESAFE_API_KEY` e, se necessário, `JEV_ENDPOINT`/`JEV_MODEL`. A lista da legenda não restringe mais a decisão: o Jev recebe opções compatíveis da biblioteca ativa. Por padrão, a autoaprovação exige confiança da decisão e probabilidade da classe de pelo menos 0,75 cada; configure `JEV_AUTO_ACCEPT_MIN_CONFIDENCE` e `JEV_AUTO_ACCEPT_MIN_PROBABILITY` para ajustar. As respostas continuam sujeitas à validação e à revisão humana. Scores locais e notas do modelo não são acurácia calibrada.

O Jev recebe somente evidência textual por padrão. `JEV_IMAGES_ENABLED=true` também envia o recorte local de cada candidato, seu detalhe ampliado quando disponível e as referências visuais correspondentes da legenda da própria prancha em multipart para o System One. Isso ativa o recurso experimental de imagens da TypeSafe e adiciona `TypeSafe-Danger-Zone-Images: true`; use Jev 1.13 ou posterior. A preparação aplica rotação EXIF, reduz cada imagem para no máximo 1568 px por lado e adiciona margem branca para cumprir as dimensões mínimas. Os lotes permanecem abaixo de um teto conservador de 24 MiB, contando imagens repetidas nos critérios, e mantêm a caixa do detector local como posição oficial. Deixe desligado até testar com imagens revisadas. O provedor visual pode continuar fazendo a segmentação de páginas e servir como sugestão de fallback; a descrição textual separada dos candidatos é pulada quando imagens do Jev estão ativas.

`VECTOR_LEGEND_MATCH_ENABLED=true` ativa, de forma experimental, a detecção determinística guiada pela legenda: para PDFs gerados por CAD, o worker compara a geometria vetorial da planta com cada símbolo da legenda da própria prancha e entrega os candidatos já agrupados por linha da legenda. O Jev classifica cada linha da legenda uma única vez (somente texto) e as detecções herdam essa classe. Começa desativado; sem dados vetoriais na página, o fluxo habitual por imagens continua valendo.

As descrições de ocorrências confirmadas por pessoas podem ser recuperadas como contexto textual em análises seguintes. Isso vem ativado por padrão com `JEV_USE_REVIEWED_EXAMPLES=true`; defina `false` para comparar execuções sem essa memória. É necessário PostgreSQL para preservar o histórico entre reinicializações.

O provedor visual padrão é Muse Spark, desligado por padrão. Para usar o Gemini Flash, configure `VISION_PROVIDER=gemini`, `GEMINI_API_KEY` e, opcionalmente, `GEMINI_MODEL` (padrão `gemini-3.8-flash`) e `GEMINI_LAYOUT_RETRIES`. O Gemini recebe as imagens das páginas e dos candidatos pelo SDK oficial `@google/genai`; respostas de classificação e delimitação são validadas antes de entrar na análise. Também é possível escolher o provedor e salvar a chave em `/settings.html`. Se Jev estiver ativo, ele continua sendo o decisor principal; o provedor visual escolhido pode delimitar as páginas, produzir descrições visuais e sugerir fallback. Sem Jev, Muse ou Gemini ativo e configurado, o baseline local continua disponível para conferência. Fotos da biblioteca podem acompanhar os candidatos. As credenciais podem ficar no `.env` ou ser salvas pela sessão administrativa depois de configurar a chave mestra descrita abaixo; nunca coloque chaves no `.env.example` ou no repositório.

As configurações operacionais de análise, Jev, Muse, Gemini e autenticação por e-mail também podem ser editadas em `/settings.html`, na sessão administrativa. O envio de códigos prioriza SMTP (`SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM_EMAIL` e `SMTP_FROM_NAME`); a API HTTP compatível com Resend permanece como fallback. Com PostgreSQL ativo, os valores salvos no banco substituem os valores correspondentes do `.env` e são consultados pela API e pelo worker a cada nova operação; novos desafios de login e cadastro já usam o provedor atualizado. Análises já iniciadas mantêm a configuração capturada no início. As configurações de infraestrutura que iniciam a conexão — como `DATABASE_URL`, `REDIS_URL`, `PORT`, caminhos de armazenamento e credenciais de bootstrap — continuam no ambiente.

Contas também podem ativar TOTP em `/security/totp`, com qualquer app compatível com Authenticator, Authy ou Microsoft Authenticator. O segredo fica cifrado com `SETTINGS_ENCRYPTION_KEY`; os códigos de recuperação são de uso único e ficam armazenados como hashes. A migração `016_totp_authentication.sql` é aplicada pelo inicializador do PostgreSQL junto das demais migrações. O cadastro exige confirmar um código atual antes de ativar o fator.

Na tela de login, `/esqueci-senha` inicia a recuperação por e-mail com código de uso único válido por 10 minutos. A resposta não confirma se o endereço está cadastrado; a senha nova segue os mesmos requisitos do cadastro, as sessões anteriores são revogadas e a alteração entra na auditoria. A migração `017_password_reset.sql` amplia os desafios de autenticação usados pelo fluxo.

Antes de salvar chaves de API pela tela, defina `SETTINGS_ENCRYPTION_KEY` no `.env` usando uma chave própria gerada por `openssl rand -base64 32`. O banco guarda essas chaves criptografadas com AES-256-GCM; a chave mestra fica fora do banco e precisa ser preservada para reiniciar o sistema. A tela nunca devolve o conteúdo secreto: deixe o campo vazio para manter a chave, desative-a para impedir seu uso ou marque “Voltar a usar o valor do ambiente” para remover a substituição do banco. Bcrypt é apropriado para senhas que só precisam ser verificadas; não serve para credenciais de API que o PlanVision precisa recuperar para fazer chamadas.

As imagens enviadas ao Jev são recortes de candidatos, não a folha inteira. O modelo não pode deslocar a ocorrência: coordenadas, deduplicação, contagem e revisão continuam locais. A ativação não muda por si só os limiares de confiança; valide-os novamente antes de usar autoaprovação com imagens.

Para conferir a configuração sem enviar imagens, execute `npm run muse:check`. Para testar também a autenticação e o endpoint da conta, use `npm run muse:check -- --network`; o comando não imprime a credencial nem o conteúdo da resposta.

As respostas visuais são armazenadas em cache por hash do lote, modelo, catálogo e imagens (`MUSE_CACHE_DIR` ou `GEMINI_CACHE_DIR`). Repetir a mesma análise não refaz chamadas remotas; uma nova imagem, modelo ou conjunto de evidências produz outra chave. O cache guarda somente a resposta estruturada do provedor, sem credencial nem prompt; ao ler, o adaptador revalida IDs, candidatos e coordenadas.

O worker mantém uma prévia leve para a interface e gera uma fonte de análise em alta resolução. A detecção de candidatos combina rótulos de texto, componentes vermelho/verde e formas vetoriais compactas independentes de cor, como curvas circulares, quadriláteros e grupos de contornos próximos. O recorte, a descrição geométrica e a origem da detecção ficam associados ao mesmo candidato; o log de inspeção mostra quantos vieram de cada pista. Essa primeira busca vetorial é limitada e ainda precisa ser medida contra ocorrências marcadas por uma pessoa. Cada candidato enviado ao Muse possui uma imagem de contexto e uma aproximação do mesmo ponto, com a posição calculada localmente e presa ao detector; o modelo classifica o símbolo, mas não pode deslocar a marcação para um item vizinho. Os códigos próximos são enviados como pistas adicionais, sem transformar código ou cor em identidade automática. Se nenhuma pista local gerar candidatos, o sistema usa quatro recortes sobrepostos como fallback. `VISION_DPI=180` é o padrão; aumente somente em máquinas com memória suficiente. O OCR tenta Tesseract em toda a página e na camada vermelha; se o binário não estiver disponível, RapidOCR é usado quando instalado. A imagem OCI de produção instala ambos, além do Poppler obrigatório.

Na conferência, a planta pode ser ampliada com `Ctrl` + rolagem e navegada arrastando o desenho. Clique diretamente numa marcação para ajustar sua área; as alças ficam presas à imagem e não se deslocam durante o pan/zoom. As ações de aceitar, descartar, reclassificar, corrigir posição/área e adicionar ocorrência possuem histórico: use os botões no topo ou `Ctrl+Z` para desfazer e `Ctrl+Y` (ou `Ctrl+Shift+Z`) para refazer.

Cada conferência efetiva também cria um evento em `review_feedback`, preservando rótulo humano, classe proposta/corrigida, caixa anterior/ajustada, página, hash do PDF, versão do catálogo e atributos textuais/geométricos disponíveis. Consulte exemplos efetivos em `GET /api/v1/learning/feedback?effectiveOnly=true`; a resposta não inclui imagem, caminho local ou conteúdo do PDF. A API exige a mesma autenticação da aplicação quando `SINGLE_USER_PASSWORD` está definida. Para transformar esses eventos em aprendizado de modelo ainda faltam construir exemplos visuais recuperáveis de forma controlada, separar treino/validação, medir precisão e revocação por classe, versionar o modelo e só então decidir se uma versão pode ser usada. Uma correção individual não altera o comportamento do Jev nem os limiares.
