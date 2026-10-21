# PlanVision — arquitetura do MVP

## Objetivo

Receber uma planta em PDF, identificar o escopo da legenda da própria prancha, sugerir ocorrências de itens de segurança contra incêndio e entregar uma planilha CSV mais um relatório Markdown auditável.

O resultado é apoio interno. Não substitui a conferência de um profissional nem atesta conformidade do PPCI.

## Fluxo implementado

```text
PDF
  -> upload validado + hash SHA-256
  -> fila local ou BullMQ
  -> Poppler/Python: metadados, texto vetorial, OCR em duas passadas, prévia leve, fonte de alta resolução, legenda do projeto e candidatos individuais
  -> baseline vetorial/CV com pista de cor vermelha + adaptador opcional Muse Spark 1.3
  -> candidatos físicos separados de classificações e ocorrências
  -> ocorrências individuais com bbox, fonte e confiança
  -> revisão no navegador
  -> servidor recalcula total
  -> aprovação
  -> CSV + relatório Markdown
```

O modelo nunca é a fonte do total. Ele pode fornecer candidatos; o total é uma contagem dos registros aceitos ou corrigidos no banco. Uma sugestão exclusiva do Muse fica no máximo com confiança média até passar pela conferência humana ou ser corroborada por outra fonte.

Cada candidato visual é persistido separadamente. `bbox` é a caixa compacta do
símbolo; a caixa de contexto usada no recorte não é desenhada nem contabilizada.
Se duas classificações disputam o mesmo candidato físico, o estado vira
`ambiguous`. Se o modelo não classifica um candidato, o estado vira
`unclassified`. Ambos aparecem na revisão e ficam fora do total até o usuário
classificar ou descartar.

## Decisões de produto

- O primeiro formato é PDF. DWG fica para uma etapa posterior.
- O usuário não escolhe modelo, threshold, OCR ou regiões técnicas no primeiro uso.
- A tela mostra apenas as decisões que uma pessoa precisa tomar: aceitar, descartar, reclassificar, mover ou adicionar.
- Itens pontuais são quantificados em unidades.
- Itens lineares ou de área ficam marcados para medição/revisão; não são convertidos automaticamente em metros ou m².
- Legenda, detalhes, notas e carimbo são excluídos quando identificados pelo pipeline.
- O catálogo é uma versão curada da IT4 e é cruzado com a legenda da planta.

## Provedores

O baseline local usa extração vetorial do Poppler e visão computacional quando OpenCV está instalado. Se o PDF for escaneado ou vier sem texto suficiente, Tesseract recupera rótulos como apoio; quando disponível, ele examina a página inteira e também uma versão isolada da camada vermelha para aumentar a chance de recuperar códigos pequenos. OCR não é usado como classificador de símbolos. O vermelho é a pista principal da máscara visual e o verde saturado é uma pista secundária para preenchimentos de sinalização; nenhum dos dois identifica o item sozinho. O caso inequívoco `HID-17`/`HID-20` é tratado como rótulo vetorial de hidrante; famílias de códigos ambíguas, como `E...` e `S...`, geram candidatos próprios e alerta em vez de um palpite silencioso. Esses prefixos são códigos do projeto, não páginas da IT4: nunca são usados para eliminar classes do catálogo. Quando o projeto usa um símbolo complementar que não aparece na legenda ativa nem tem item correspondente no catálogo, o candidato continua visível para classificação manual, mas não é convertido artificialmente em um item IT4.

O adaptador Muse fica desligado por padrão. Quando habilitado, ele recebe lotes limitados de recortes ampliados de candidatos individuais: uma visão de contexto e uma aproximação do mesmo símbolo, além de linhas separadas da legenda visual da própria planta, uma lista fechada dos itens ativos e somente as páginas da IT4 relevantes para cada família. O detector local enumera componentes coloridos (vermelho e, quando presente, verde saturado) com limite de alta cobertura e fixa a caixa normalizada de cada candidato; códigos diferentes próximos não são colapsados por NMS global. O Muse devolve `candidateId`, classe principal opcional, alternativas, confiança e justificativa. Assim, um bbox impreciso do modelo não desloca a marcação na interface e uma dúvida não desaparece. A antiga busca por template na página inteira não participa do caminho de produção porque era custosa e podia associar um símbolo de outra área à posição atual. Se a camada colorida não permitir candidatos confiáveis, quatro recortes ampliados e sobrepostos continuam sendo usados como fallback. A URL configurável permite adequar o adaptador ao contrato de API disponível no ambiente. Antes de produção, deve-se validar endpoint, autenticação, limites, custo e política de retenção do provedor.

Como a legenda do laboratório usa códigos próprios sem descrever o significado de `S1`, `S2`, `S3`, `E1`, `E2` e `E9`, esses códigos também ficam no catálogo como opções genéricas de conferência manual. O sistema preserva o código observado e não inventa uma equivalência normativa; depois que o responsável escolhe a opção, ela entra no escopo dos relatórios mesmo que não tenha sido encontrada automaticamente na legenda.

## Persistência

Sem `DATABASE_URL`, o servidor usa memória e armazenamento local para facilitar o laboratório. Com PostgreSQL, o bootstrap cria o banco-alvo se necessário (via `POSTGRES_ADMIN_DATABASE`) e persiste análises, pranchas, ocorrências, eventos de revisão e artefatos. Com `REDIS_URL`, BullMQ pode executar as análises em worker.

O PDF original, as prévias e os relatórios ficam em `STORAGE_ROOT/jobs/<analysisId>`. A análise também guarda `artifacts/analysis-trace.jsonl`, com duração, etapa, prancha, lote e contagens; a API expõe esses eventos para diagnóstico. Logs não devem incluir PDF, prompt, token ou chave de API.

## Critério para evoluir o baseline

Antes de liberar o uso operacional, manter uma amostra anotada manualmente com as pranchas reais da empresa e medir, por item e por prancha:

- precisão das ocorrências;
- cobertura/recall;
- falsos positivos vindos de legenda, detalhe ou carimbo;
- erro de contagem final;
- proporção de itens que exigem revisão.

Uma melhoria só deve ser promovida quando reduzir o erro de contagem sem esconder incertezas na interface.
