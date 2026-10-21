# API HTTP do PlanVision

Base local: `http://127.0.0.1:3000`.

## Erros

```json
{"error":{"code":"REVIEW_REQUIRED","message":"Ainda há ocorrências que precisam de conferência"}}
```

O cliente deve usar `error.code` para mensagens específicas e `message` para exibição ao usuário.

## Operações

| Método | Rota | Uso |
|---|---|---|
| `GET` | `/healthz` | Verifica se o processo está respondendo |
| `GET` | `/api/v1/catalog/items` | Retorna itens do catálogo ativo |
| `GET` | `/api/v1/analyses/:id/catalog` | Retorna o retrato do catálogo usado naquela análise |
| `POST` | `/api/v1/analyses` | Recebe multipart `file` PDF e `name` opcional; retorna `202` |
| `GET` | `/api/v1/analyses/:id` | Consulta status, progresso e resumo |
| `GET` | `/api/v1/analyses/:id/events` | Consulta a trilha operacional resumida da análise |
| `GET` | `/api/v1/analyses/:id/sheets` | Lista pranchas e URLs de prévia |
| `GET` | `/api/v1/analyses/:id/findings` | Lista ocorrências, opcionalmente filtradas |
| `GET` | `/api/v1/analyses/:id/candidates` | Lista candidatos físicos classificados, ambíguos ou não classificados |
| `PATCH` | `/api/v1/analyses/:id/candidates/:candidateId` | Classifica (`classify` + `itemId`) ou descarta um candidato |
| `PATCH` | `/api/v1/analyses/:id/findings/:findingId` | `accept`, `reject`, `move`, `resize` ou `reclassify` |
| `POST` | `/api/v1/analyses/:id/findings` | Inclui ocorrência manual com prancha, item e bbox normalizada |
| `GET` | `/api/v1/analyses/:id/history` | Consulta se há ações de conferência para desfazer ou refazer |
| `POST` | `/api/v1/analyses/:id/history/undo` | Desfaz a última alteração de conferência |
| `POST` | `/api/v1/analyses/:id/history/redo` | Refaz a próxima alteração desfeita |
| `POST` | `/api/v1/analyses/:id/approve` | Aprova depois que não há pendências de baixa/média confiança |
| `GET` | `/api/v1/analyses/:id/artifacts/csv` | Baixa a planilha após aprovação |
| `GET` | `/api/v1/analyses/:id/artifacts/md` | Baixa o relatório após aprovação |
| `POST` | `/api/v1/admin/session` | Abre sessão administrativa com `ADMIN_PASSWORD`; define cookie assinado HttpOnly por 8 horas |
| `GET` | `/api/v1/admin/session` | Confere se a sessão administrativa está válida |
| `DELETE` | `/api/v1/admin/session` | Encerra a sessão administrativa |
| `GET` | `/api/v1/admin/symbols?includeInactive=true` | Lista a biblioteca; itens desativados são opcionais |
| `POST` | `/api/v1/admin/symbols` | Cadastra multipart: nome, significado, descrição visual, categoria, unidade, medição, aliases e fotos |
| `PUT` | `/api/v1/admin/symbols/:itemId` | Cria nova versão dos dados do item e associa ou remove fotos |
| `PATCH` | `/api/v1/admin/symbols/:itemId/active` | Ativa ou desativa o item para análises futuras |
| `GET` | `/api/v1/admin/symbols/:itemId/versions` | Lista versões imutáveis do item |
| `GET` | `/api/v1/admin/symbols/images/:imageId` | Entrega foto de referência dentro da sessão administrativa |

As coordenadas `bbox` usam `{x,y,width,height,coordinateSpace:"normalized"}` entre `0` e `1`, sempre relativas à imagem inteira da prancha. Cada alteração de ocorrência, candidato ou inclusão manual registra um estado anterior e posterior; uma nova alteração depois de um desfazer elimina somente a trilha de refazer.

Quando `SINGLE_USER_PASSWORD` é configurada, as chamadas `/api` precisam do header `x-planvision-password`. O frontend pede a senha somente quando a API solicitar.

As rotas `/api/v1/admin/*` usam a sessão assinada independente do header da aplicação. Ela exige `ADMIN_PASSWORD`; editar a biblioteca também exige PostgreSQL. As fotos aceitam PNG, JPEG e WebP de até 2 MB por arquivo, com até seis arquivos enviados por alteração. Os bytes ficam em `symbol_library_images`; nome, significado, origem, unidade, tipo de medição, aliases e IDs de foto ficam associados à versão do item. O banco registra um retrato global do catálogo em cada mudança; uma análise guarda o ID desse retrato na criação.

O Jev recebe o significado e as descrições textuais no estado. Ele não recebe fotos. Quando o Muse visual estiver habilitado, o pipeline poderá enviar fotos de referência dos itens mais relacionados aos códigos e sinais da planta; o limite atual é uma foto por item e até 12 itens com referência por análise. A resposta do Jev continua sendo uma decisão textual estruturada.
