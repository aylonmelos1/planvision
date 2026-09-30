# PlanVision

MVP interno para quantificação assistida de itens de segurança contra incêndio em plantas PPCI.

## Princípios

- PDF vetorial primeiro; raster e OCR como fallback.
- Elementos vermelhos são a pista principal e preenchimentos verdes saturados uma pista secundária da camada de segurança contra incêndio; a cor não identifica o item sozinha.
- A legenda da própria prancha define o escopo padrão e a IT4 fornece o catálogo.
- OCR recupera textos e códigos, mas a localização/classificação dos símbolos depende de evidência visual e, quando habilitado, do Muse Spark 1.3.
- O modelo multimodal sugere classificações de candidatos físicos. O servidor calcula as quantidades a partir de ocorrências revisáveis; candidatos ambíguos ou não classificados ficam fora do total até uma decisão.
- Legendas, detalhes, notas e carimbos não entram na contagem.
- O resultado é apoio interno, não laudo nem aprovação de conformidade.

## Executar localmente

```bash
npm install
cp .env.example .env
npm run dev
```

Abra `http://127.0.0.1:3000`. Sem PostgreSQL ou Redis configurados, o MVP usa armazenamento em memória e processamento local em segundo plano. Com `DATABASE_URL` e `REDIS_URL`, usa PostgreSQL e BullMQ. Se apenas Redis estiver configurado, ele é ignorado para evitar que a fila sobreviva a um cadastro que está somente na memória.

O padrão escuta somente em `127.0.0.1`. Se for exposto em outra interface, configure `SINGLE_USER_PASSWORD` antes de iniciar.

Para processar uma planta sem abrir a interface:

```bash
npm run analyze -- docs/PLANTA_EXEMPLO.pdf
```

O worker Python usa Poppler quando disponível. PyMuPDF, OpenCV e Tesseract são opcionais; quando ausentes, o sistema mantém a extração de metadados/texto e marca o resultado como necessitando revisão. Na tela de trabalho, “Continuar depois” deixa o job rodando no servidor; ao retornar, a análise é recuperada pelo histórico local do navegador. O painel opcional “Ver o processo da análise” mostra as etapas sem expor conteúdo do PDF ou credenciais.

## Acompanhamento e falhas

O servidor escreve logs estruturados em JSON no terminal, com o nome da etapa, análise, prancha, lote, duração e worker responsável. A trilha da análise também é gravada continuamente em `data/jobs/<analysis-id>/artifacts/analysis-trace.jsonl`; ela não espera o PDF inteiro terminar para aparecer. Durante uma chamada longa ao Muse, são emitidos heartbeats periódicos.

Se o Redis perder o job ou o worker deixar de renovar a comunicação, a análise é marcada como `failed` com um código como `QUEUE_JOB_STALLED` e o front mostra a causa, a última atividade e o histórico. Na inicialização, jobs que ficaram como falhos são reconciliados para não deixar a interface presa em “em andamento”.

Para análises longas, prefira o servidor sem watch e um worker separado, evitando que uma edição de código reinicie o worker no meio de um job:

```bash
RUN_EMBEDDED_WORKER=false npm run start
npm run worker
```

## Serviços opcionais

```bash
docker compose up -d postgres redis
```

Depois defina `DATABASE_URL` (por exemplo, `postgresql://planvision:planvision@127.0.0.1:5433/planvision`) e execute `npm run db:migrate`. Na primeira inicialização, o PlanVision verifica o banco administrativo `POSTGRES_ADMIN_DATABASE=postgres` e cria automaticamente o banco-alvo se ele não existir; o usuário PostgreSQL precisa ter a permissão `CREATEDB`. O servidor também inicializa o schema quando encontra um banco configurado.

Se quiser executar somente essa verificação/criação:

```bash
npm run db:ensure
```

## Modelo externo

O adaptador Muse é desligado por padrão. Para habilitá-lo, defina `MUSE_ENABLED=true`, `MUSE_BASE_URL=https://api.meta.ai/v1`, `MUSE_MODEL=muse-spark-1.3` e a chave da API. Se a chave ou a URL estiverem ausentes, o sistema avisa o motivo e mantém o baseline local disponível para conferência. A chave deve ficar somente no `.env`; nunca a coloque no `.env.example` ou no repositório.

Para conferir a configuração sem enviar imagens, execute `npm run muse:check`. Para testar também a autenticação e o endpoint da conta, use `npm run muse:check -- --network`; o comando não imprime a credencial nem o conteúdo da resposta.

As decisões do Muse são armazenadas em cache por hash do lote, modelo, catálogo e imagens (`MUSE_CACHE_DIR`, por padrão `data/cache/muse`). Repetir a mesma análise não refaz chamadas remotas; uma nova imagem, modelo ou conjunto de evidências produz outra chave. O cache guarda somente a resposta estruturada do provedor, sem credencial nem prompt; ao ler, o adaptador revalida IDs, candidatos e coordenadas.

Para melhorar a leitura local, crie um ambiente Python e instale as dependências opcionais de visão computacional e OCR:

```bash
uv venv .venv
uv pip install --python .venv/bin/python PyMuPDF opencv-python-headless pytesseract pypdf numpy Pillow
```

O worker mantém uma prévia leve para a interface, mas gera uma fonte de análise em alta resolução, linhas individuais da legenda visual do próprio projeto e candidatos separados pela camada colorida para o Muse e o OCR. Cada candidato enviado ao Muse possui uma imagem de contexto e uma aproximação do mesmo ponto, com a posição calculada localmente e presa ao detector; o modelo classifica o símbolo, mas não pode deslocar a marcação para um item vizinho. Os códigos próximos são enviados como pistas adicionais, sem transformar código ou cor em identidade automática. Componentes sem rótulo são agrupados quando formam uma mesma seta ou marcador linear, para não contar cada retângulo como um item. Se a planta não tiver uma camada colorida útil, ele usa quatro recortes sobrepostos como fallback. `VISION_DPI=180` é o padrão; aumente somente em máquinas com memória suficiente. O binário `tesseract-ocr` também precisa estar instalado no sistema para o OCR funcionar; sem ele, o texto vetorial continua sendo usado e o relatório registra o aviso. Quando instalado, o OCR faz uma passada na página e outra somente na camada vermelha para recuperar códigos pequenos.

Na conferência, a planta pode ser ampliada com `Ctrl` + rolagem e navegada arrastando o desenho. Clique diretamente numa marcação para ajustar sua área; as alças ficam presas à imagem e não se deslocam durante o pan/zoom. As ações de aceitar, descartar, reclassificar, corrigir posição/área e adicionar ocorrência possuem histórico: use os botões no topo ou `Ctrl+Z` para desfazer e `Ctrl+Y` (ou `Ctrl+Shift+Z`) para refazer.
