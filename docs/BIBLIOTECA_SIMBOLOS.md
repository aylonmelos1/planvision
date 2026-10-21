# Biblioteca versionada de símbolos

**Estado:** implementada na aplicação local em 30/09/2026. A criação e edição persistente precisam de PostgreSQL e `ADMIN_PASSWORD` configurado.

## Para que serve

A classificação deixa de depender de uma lista fixa no arquivo JSON da IT4 durante a análise. O PlanVision mantém uma biblioteca administrável no PostgreSQL. O arquivo `data/catalog/it4-items.json` é o seed inicial: na versão atual, `it4-2016-curated-0.4`, ele contém 79 itens baseados no documento IT4 e enriquecidos para uso do PlanVision. É um catálogo curado, não uma cópia bruta e integral do documento normativo.

Na primeira inicialização, os itens desse seed são inseridos na biblioteca como origem `IT4`, versão 1. A tela identifica cada registro como **Seed IT4 curado · original · v1**. Edições feitas pela administração mantêm a origem `IT4`, incrementam a versão e aparecem como **Seed IT4 curado · editado · vN**; a versão 1 permanece no histórico. Itens adicionados manualmente são identificados como **Cadastro próprio · original · v1** e suas alterações como **Cadastro próprio · editado · vN**.

O seed atual contém descrições visuais para 72 dos 79 itens. Os sete códigos de sinalização (S1, S2, S3, E1, E2, E9 e outra sinalização) ainda não têm descrição visual cadastrada. O campo semântico `description` está vazio nos 79 registros; por isso a tela separa **Significado** de **Descrição visual** e não usa uma descrição de forma como se fosse a definição normativa do item. Esses campos podem ser completados na administração conforme a equipe validar o significado.

Cada item tem:

- ID estável gerado pelo banco e exibido na tela;
- nome, categoria, significado textual e descrição visual opcional;
- unidade, tipo de medição e aliases/códigos;
- origem (`IT4` ou `Biblioteca`), número da versão e fotos de referência;
- estado ativo/desativado e datas de criação/alteração.

## Como usar

1. Configure `DATABASE_URL` e `ADMIN_PASSWORD` no `.env`.
2. Inicie o servidor; as migrações rodam na inicialização. O repositório verifica as tabelas essenciais mesmo quando o registro de migrações diz que elas já foram aplicadas e reaplica o SQL idempotente se alguma estiver faltando. A primeira execução importa os itens do catálogo curado atual para `catalog_items`, registra a versão inicial e cria o retrato do catálogo para as análises. Caso uma atualização do seed traga novos itens, eles são adicionados e o retrato ativo é atualizado. Registros com versões existentes não são sobrescritos nem reativados.
3. Abra `http://127.0.0.1:3000/admin.html` e entre com `ADMIN_PASSWORD`.
4. Cadastre um símbolo próprio ou edite um item IT4. Informe com palavras claras o que significa, os códigos alternativos e, se útil, uma descrição visual que diferencie símbolos parecidos.
5. Anexe fotos PNG, JPEG ou WebP de até 2 MB cada. A tela aceita até seis fotos por envio. Uma foto pode ser removida ao criar uma versão nova.
6. Desative itens que não devem entrar em análises novas. Eles podem ser reativados depois.

### Cadastro guiado e rascunho visual

O editor administrativo abre somente ao criar ou editar um item e apresenta o cadastro em quatro etapas curtas: imagens de referência, identificação, significado/descrição visual e quantificação/versão. A leitura das imagens é opcional. Depois de selecionar até seis fotos e pedir a leitura, o Muse pode sugerir nome, categoria, significado provável, descrição visual e códigos claramente legíveis.

Ao selecionar fotos, elas são enviadas ao Muse para leitura. As sugestões preenchem campos vazios como rascunho e não substituem texto já preenchido. A resposta não é gravada na biblioteca nem cria uma versão: a pessoa revisa os campos e salva quando estiver pronta. Unidade e tipo de medição permanecem escolhas explícitas da pessoa. O Jev continua recebendo os textos da biblioteca e não recebe as imagens.

Sem `DATABASE_URL`, a biblioteca não pode ser alterada de forma persistente. `ADMIN_PASSWORD` não vem preenchida no `.env.example`; defina uma senha própria no `.env`. O valor de exemplo `change-me` é tratado como não configurado, então reiniciar sem substituí-lo não libera o login. A sessão usa cookie assinado HttpOnly, SameSite Strict, expira em oito horas e limita cinco tentativas inválidas por IP a cada 15 minutos. Em exposição fora de localhost, use HTTPS e configure também `SINGLE_USER_PASSWORD`.

## Versionamento e análises antigas

O ID do item não muda quando o conteúdo é editado. Cada edição cria uma versão imutável e cada alteração que muda o conjunto ativo publica um novo retrato global do catálogo. Na criação de uma análise, o PlanVision grava o ID daquele retrato. O worker, os controles de revisão e os relatórios carregam esse mesmo retrato, mesmo que a biblioteca seja editada depois.

Desativar é uma retirada lógica: a próxima análise deixa de receber o item, enquanto análises anteriores, ocorrências, relatórios e versões continuam apontando para o mesmo ID e para os dados usados originalmente. Imagens antigas permanecem no banco porque versões antigas podem referenciá-las.

| Tabela | Conteúdo |
|---|---|
| `catalog_items` | Identidade estável, dados atuais, situação ativa e número da versão atual |
| `symbol_library_versions` | Cópia imutável dos dados de cada versão e IDs das fotos associadas |
| `symbol_library_images` | Foto original, tipo MIME validado, nome, hash SHA-256 e legenda |
| `symbol_library_catalog_releases` | Lista imutável de opções ativas usada por uma análise |
| `symbol_library_state` | Aponta para o retrato atualmente usado em análises novas |

Os arquivos de imagem são armazenados em `BYTEA` no PostgreSQL. A API administrativa entrega as imagens somente durante uma sessão válida; a resposta pública de catálogo nunca contém os bytes.

## Como a IA usa o conteúdo

### Jev

O Jev recebe texto estruturado, sem imagem. Para cada opção, o estado pode incluir nome, categoria, aliases, tipo de medição, significado e descrição visual. As opções vêm dos itens ativos no retrato da análise. O Jev escolhe um ID permitido ou `manual_review`; regras especiais de códigos vetoriais conhecidos continuam sendo evidência, não uma classificação independente.

Fotos não são convertidas automaticamente em uma descrição para o Jev e não alteram sua nota. O significado e a descrição visual precisam estar preenchidos em texto para que o Jev possa compará-los.

### Muse visual

Se `MUSE_ENABLED=true` e Jev não for o provedor selecionado, as fotos podem ser enviadas junto das fichas visuais ao Muse. O pipeline escolhe no máximo uma foto por item e até 12 itens com referência na análise, priorizando correspondências com textos/códigos observados e vetores locais. Cada imagem enviada vem identificada pelo ID do item. O conteúdo do PDF e essas referências saem da máquina neste caminho, conforme a configuração do serviço externo.

Essa integração amplia a evidência disponível para o caminho visual; não prova que a classificação melhorou. Se Jev estiver ativo, as fotos não são usadas por ele.

## O que mudou para a análise

O fluxo agora carrega o retrato de catálogo da análise antes da inspeção local e usa seus aliases e tipos no worker Python, suas classes permitidas no Jev/Muse, seus IDs na persistência e seus significados nos relatórios. Um item personalizado ativo pode ser proposto, selecionado ou confirmado manualmente usando o mesmo contrato de `itemId` dos itens da IT4.

Isso resolve o limite de fonte fixa para cadastrar classes e manter seus significados. Não resolve sozinho cobertura de detecção nem valida a acurácia. Em particular, uma luminária que não gere candidato continua sendo uma falha de detecção, mesmo que seu símbolo já esteja bem descrito na biblioteca.

Para afirmar melhoria, criar uma referência humana por planta e comparar, por classe, candidatos detectados, classificações corretas, erros, abstenções, aceitações automáticas e tempo. Redução de pendências ou confiança declarada pelo modelo não substituem essa comparação.

## Rotas administrativas

As rotas e corpos HTTP estão em [`API.md`](API.md). A tela é servida em [`/admin.html`](../public/admin.html). A chave da sessão vem de `ADMIN_PASSWORD`; não é a senha de acesso geral da análise.
