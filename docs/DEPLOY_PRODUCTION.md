# Publicação em produção

Este guia descreve a implantação na VPS usada pelo `calc-risco`. O workflow [`ci.yml`](../.github/workflows/ci.yml) valida o commit, constrói uma imagem OCI, publica uma tag imutável no GitHub Container Registry e, no `master`, atualiza a stack por SSH. A stack está em [`compose.production.yml`](../compose.production.yml).

A automação instala API, worker, PostgreSQL e Redis em `~/planvision`, preserva dados em volumes nomeados e publica a API somente em `127.0.0.1:3100` por padrão. Configure o proxy HTTPS já existente na VPS para encaminhar o domínio do PlanVision a esse endereço. A automação não altera DNS, proxy/TLS, firewall, backups ou monitoramento.

Se os secrets do ambiente GitHub `production` ainda não estiverem cadastrados, CI e publicação da imagem continuam, e o job de deploy é ignorado. Depois de cadastrá-los, execute **Actions → CI/CD → Run workflow** no `master`; os próximos pushes aprovados ao `master` farão deploy automaticamente.

## Requisitos no servidor

- Docker Engine e Docker Compose v2 instalados.
- Um usuário SSH com acesso ao Docker e ao seu diretório pessoal. O acesso ao socket Docker equivale a privilégio administrativo no host; limite a chave e a conta usadas pelo workflow.
- Acesso de saída ao GitHub Container Registry (`ghcr.io`) e aos registries das imagens Postgres/Redis.
- Proxy HTTPS existente apontado para a porta local configurada em `PLANVISION_HTTP_PORT` (padrão `3100`). O workflow não abre portas públicas.
- Espaço para imagens/releases e volumes persistentes de banco, Redis e arquivos.

## Configuração do GitHub Actions

Crie o ambiente `production` em **Settings → Environments** e cadastre estes secrets nesse ambiente:

- `VPS_HOST`: endereço IP ou DNS acessível pelo runner do GitHub.
- `VPS_USER`: usuário SSH do servidor.
- `VPS_SSH_KEY`: chave privada dedicada para o deploy.
- `VPS_KNOWN_HOSTS`: linha(s) de host key confirmada(s) por um canal confiável. O workflow não consulta nem confia automaticamente em `ssh-keyscan` durante o deploy.
- `PLANVISION_ENV_FILE`: conteúdo completo do arquivo [`production.env.example`](../deploy/production.env.example), com todos os valores ilustrativos trocados pelos valores reais.

Opcionalmente, defina `VPS_PORT` como uma variável do ambiente; o padrão é `22`. O `GITHUB_TOKEN` do próprio workflow publica e baixa a imagem privada, então não é preciso criar um token separado do GHCR.

O secret `PLANVISION_ENV_FILE` é enviado por SSH e salvo em `~/planvision/shared/.env.production` com permissão `0600`. Ele não entra no checkout, na imagem ou nos logs. Para alterar configuração, atualize o secret e execute **Run workflow**; cada publicação seguinte sincroniza o valor atualizado.

## Como ocorre o deploy

1. Em pull requests para `master`, o workflow instala dependências, audita pacotes de produção, compila, roda testes com um PostgreSQL de teste e constrói a imagem. Não publica nem acessa a VPS.
2. Em push para `master`, após os mesmos gates, publica `ghcr.io/<owner>/planvision:sha-<commit>`.
3. Com os secrets configurados, transfere os arquivos do commit para `~/planvision/releases/<commit>`, atualiza `~/planvision/shared/.env.production`, baixa a imagem exata do commit e inicia API e worker na mesma versão.
4. O deploy espera a API ficar saudável em `/readyz`. Se falhar, o job informa erro para diagnóstico e mantém volumes e releases anteriores; ele não tenta rollback automático de schema.

O worker tem um prazo de parada de 31 minutos para concluir uma análise ativa antes de ser substituído. Não remova nem renomeie os volumes `planvision-production-postgres`, `planvision-production-redis` e `planvision-production-storage`: contêm dados persistentes. Releases anteriores também ficam no host para inspeção e rollback deliberado após avaliar compatibilidade das migrações.

## Verificações antes de abrir acesso

1. Faça backup de banco e arquivos e valide restauração antes da primeira publicação.
2. Valide o staging local: copie `deploy/staging.env.example` para `.env.staging`, substitua os valores e execute `docker compose --env-file .env.staging -f compose.staging.yml up --build -d`. A API fica em `http://127.0.0.1:3000`, a caixa de e-mail de teste em `http://127.0.0.1:8025`. Esse stack usa Mailpit e começa com Muse/Jev desligados.
3. Em staging isolado, valide login por e-mail, criação e gestão de usuários, permissões, TOTP, histórico, edição/exclusão de análises, reprocessamento, memorial e relatórios.
4. Analise plantas de referência com inventário humano; compare candidatos, itens, áreas e quantidades, incluindo falsos positivos e itens ausentes. A conferência humana e a aprovação continuam obrigatórias antes de liberar relatórios.
5. Depois do primeiro deploy, confirme proxy/TLS, entrega real de e-mails, fila, conclusão de jobs, relatórios, monitoramento e restauração dos backups no destino.

Um workflow verde comprova os gates de código e a prontidão básica da stack, não a acurácia da análise nem os controles operacionais do servidor. A acurácia ainda depende de benchmark independente por classe e tipo de prancha. O MCP atual é local por stdio e herda os privilégios do processo; não o exponha como endpoint remoto multiusuário.
