# PlanVision

MVP interno para quantificação assistida de itens de segurança contra incêndio em plantas PPCI.

## Princípios

- PDF vetorial primeiro; raster e OCR como fallback.
- Elementos vermelhos são a pista principal e preenchimentos verdes saturados uma pista secundária da camada de segurança contra incêndio; a cor não identifica o item sozinha.
- A legenda da própria prancha define o escopo padrão e a IT4 fornece o catálogo.
- OCR recupera textos e códigos, mas a localização/classificação dos símbolos depende de evidência visual e, quando habilitado, do Muse Spark 1.3.
- O modelo multimodal sugere ocorrências. O servidor calcula as quantidades a partir de ocorrências revisáveis.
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

O worker Python usa Poppler quando disponível. PyMuPDF, OpenCV e Tesseract são opcionais; quando ausentes, o sistema mantém a extração de metadados/texto e marca o resultado como necessitando revisão. Na tela de trabalho, “Continuar depois” deixa o job rodando no servidor; ao retornar, a análise é recuperada pelo histórico local do navegador.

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

O adaptador Muse é desligado por padrão. Para habilitá-lo, defina `MUSE_ENABLED=true`, `MUSE_BASE_URL=https://api.meta.ai/v1`, `MUSE_MODEL=muse-spark-1.3` (ou a variante `-contributor`) e a chave da API. O pipeline continua funcionando sem o provedor externo. A chave deve ficar somente no `.env`; nunca a coloque no `.env.example` ou no repositório.

Para melhorar a leitura local, crie um ambiente Python e instale as dependências opcionais de visão computacional e OCR:

```bash
uv venv .venv
uv pip install --python .venv/bin/python PyMuPDF opencv-python-headless pytesseract pypdf numpy Pillow
```

O worker mantém uma prévia leve para a interface, mas gera uma fonte de análise em alta resolução, linhas individuais da legenda visual do próprio projeto e candidatos separados pela camada colorida para o Muse e o OCR. Cada candidato enviado ao Muse possui uma imagem de contexto e uma aproximação do mesmo ponto, com a posição calculada localmente e presa ao detector; o modelo classifica o símbolo, mas não pode deslocar a marcação para um item vizinho. Os códigos próximos são enviados como pistas adicionais, sem transformar código ou cor em identidade automática. Componentes sem rótulo são agrupados quando formam uma mesma seta ou marcador linear, para não contar cada retângulo como um item. Se a planta não tiver uma camada colorida útil, ele usa quatro recortes sobrepostos como fallback. `VISION_DPI=180` é o padrão; aumente somente em máquinas com memória suficiente. O binário `tesseract-ocr` também precisa estar instalado no sistema para o OCR funcionar; sem ele, o texto vetorial continua sendo usado e o relatório registra o aviso. Quando instalado, o OCR faz uma passada na página e outra somente na camada vermelha para recuperar códigos pequenos.
