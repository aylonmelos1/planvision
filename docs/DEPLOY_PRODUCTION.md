# Publicação em produção

O PlanVision é executado na VPS pelo PM2 em dois processos: `planvision-web` serve a API e a interface; `planvision-worker` consome a fila BullMQ. O arquivo [`ecosystem.config.cjs`](../ecosystem.config.cjs) declara ambos e o workflow [`ci.yml`](../.github/workflows/ci.yml) publica apenas releases validadas de `master`.

Cada release tem sua própria pasta de código e dependências. O deploy liga `~/planvision/.env` e `~/planvision/data` a esses diretórios, compartilhados pelos dois processos. PostgreSQL, Redis, proxy HTTPS, DNS e firewall continuam sob a configuração atual da VPS. Backup está fora do fluxo enquanto o sistema estiver em desenvolvimento.

## O que precisa existir na VPS

- PM2 instalado na conta de `VPS_USER`.
- NVM em `~/.nvm`, para instalar a versão Node de `.nvmrc` (`22.23.2`).
- `~/planvision/.env` com `DATABASE_URL` e `REDIS_URL` de produção, além das demais configurações atuais.
- `~/planvision/data` com os arquivos persistentes existentes.
- Permissão para instalar pacotes do sistema (`sudo` ou conta root) na primeira execução de `install:all`.
- Espaço em disco para releases, dependências Node e ambientes Python versionados. Releases e ambientes anteriores são mantidos para rollback.

O workflow exige três secrets no ambiente GitHub `production`:

- `VPS_HOST`: IP ou nome DNS da VPS.
- `VPS_USER`: usuário SSH da VPS.
- `VPS_SSH_KEY`: chave privada OpenSSH sem passphrase, autorizada para esse usuário.

A porta SSH é opcional: crie a variável `VPS_PORT` no ambiente `production`; sem ela, o workflow usa `22`. A chave pública da VPS já está fixada em [`deploy/production_known_hosts`](../deploy/production_known_hosts). O workflow valida a chave privada e a identidade do servidor antes de abrir a conexão.

## STORAGE_ROOT absoluto

Em produção, defina `STORAGE_ROOT` com caminho absoluto (`/root/planvision/data`). Cada release roda em
`/root/planvision/releases/<id>/` e `data` ali é um symlink para `/root/planvision/data`. Com `./data`, a raiz
seria resolvida dentro da release e os caminhos salvos no banco (prévias, recortes, artefatos) ficariam presos a
uma release que pode ser trocada ou removida. O código também resolve a raiz com `realpath` ao iniciar e aceita
caminhos antigos que passam pelo symlink, mas o caminho absoluto evita a dependência.

## Métricas Prometheus

Os endpoints `/metrics` não fazem parte do servidor HTTP público. Cada processo PM2 expõe um listener separado vinculado a `127.0.0.1`: web em `METRICS_WEB_PORT` (padrão `9464`) e worker em `METRICS_WORKER_PORT` (padrão `9465`). O Prometheus deve rodar na mesma VPS e raspar os dois listeners:

```yaml
scrape_configs:
  - job_name: planvision-web
    static_configs:
      - targets: [127.0.0.1:9464]
  - job_name: planvision-worker
    static_configs:
      - targets: [127.0.0.1:9465]
```

Se `METRICS_TOKEN` estiver definido, inclua `authorization: { type: Bearer, credentials_file: /caminho/seguro/metrics-token }` em ambos os jobs; o arquivo deve conter apenas o token. O listener exige loopback e, quando configurado, também o token. O processo web expõe contagem e duração HTTP e estados de análise observados pela API. O worker expõe profundidade da fila, duração das análises e da inspeção Python, chamadas/latência/tokens de IA e estados finais que ele observa. Os dois registries são locais a cada processo e não são agregados entre si.

## Verificações do CI

Pull requests para `master` e pushes para `master` ou `development` executam lint, typecheck (`tsc --noEmit`), build, testes Node com PostgreSQL 16, verificam o serviço Redis 7 e executam testes Python. O job Python usa a versão de `.python-version`, instala Poppler, Tesseract em português e bibliotecas do OpenCV, e instala `python_worker/requirements.txt` com hashes. A suíte Node recebe `PLANVISION_TEST_DATABASE_URL` e `REDIS_URL`; não há teste de fila que hoje seja pulado por falta de Redis.

O lint usa ESLint flat config e `typescript-eslint` recomendado. As ocorrências atuais em regras recomendadas são avisos contados em [`eslint.config.mjs`](../eslint.config.mjs); o CI falha quando houver erros de lint. Os testes de integração PostgreSQL recebem um banco temporário dedicado. O deploy de produção só é iniciado após os jobs de verificação.

## Deploy e smoke test

1. Só pushes para `master` ou execução manual em `master` publicam; `development` e pull requests executam as verificações.
2. O workflow arquiva o commit validado e transfere-o para `~/planvision/releases/<commit>-<run>-<tentativa>` por SSH.
3. O script liga `.env` e `data` à release, instala Node e Python, sincroniza as dependências e compila a aplicação. O ambiente Python é versionado em `~/planvision/python-envs` e ligado à release.
4. O PM2 inicia ou recarrega `planvision-web` com `RUN_EMBEDDED_WORKER=false` e `planvision-worker` com `node dist/src/runtime/worker.js`. O worker recebe `kill_timeout` de 31 minutos para permitir a drenagem de uma análise ativa.
5. Depois de `/readyz`, [`deploy/smoke-test.sh`](../deploy/smoke-test.sh) verifica `/healthz` 200, `/readyz` 200, `/login` 200 com HTML, `GET /api/v1/analyses` sem sessão com 401 e `planvision-worker` online no PM2.
6. Só após o smoke test o script salva a lista PM2 e atualiza `~/planvision/.current_release`. Qualquer falha ao iniciar, ficar pronto ou passar no smoke test inicia o rollback.

### Primeira migração do processo único

O primeiro deploy após esta mudança, partindo do app PM2 antigo `PlanVision`, identifica a release ativa pelo marcador anterior ou pelo diretório do processo e guarda uma configuração de fallback. Como o processo antigo e `planvision-web` usam a mesma porta, o deploy encerra o app legado antes de iniciar `planvision-web` e `planvision-worker`. A web fica indisponível durante essa troca; se uma análise estiver em andamento, a drenagem pode manter a janela sem web por até cerca de 31 minutos. Faça esse primeiro deploy em horário sem uso.

Nos deploys seguintes, o PM2 não troca de release com `startOrReload`: ele recarrega pelo nome e mantém o diretório (`cwd`/script) da primeira release, de modo que a release nova não rodaria. Por isso, quando o diretório da release muda, o deploy executa `pm2 delete` e depois `pm2 start ... --only <app>` para cada app (lógica em `deploy/pm2-switch.sh`). O worker é recriado primeiro: o `delete` aguarda o encerramento gracioso (`kill_timeout` de até 31 minutos, drenando a análise em andamento) enquanto a web antiga segue atendendo. Só então a web é recriada, após confirmar que a porta está livre, com indisponibilidade de segundos. Se o app já roda no diretório da release (reexecução), é apenas recarregado.

Se o início ou smoke test da nova release falhar, o deploy remove `planvision-web` e `planvision-worker` e recarrega a configuração anterior. Quando a release anterior também era de processo único, o fallback mantém `RUN_EMBEDDED_WORKER=true` e valida o app `PlanVision` online junto com as rotas HTTP. Para releases já separadas, o rollback restaura e verifica os dois processos.

Em rollback manual para uma release separada:

```bash
cd ~/planvision
pm2 delete planvision-worker planvision-web
PLANVISION_BUILD_ID=<release-id-anterior> pm2 start "releases/<release-id-anterior>/ecosystem.config.cjs" --env production --update-env
pm2 save
```

Não remova nem substitua `~/planvision/.env` ou `~/planvision/data`. PostgreSQL e Redis continuam usando os caminhos definidos no `.env`. Migrações são executadas pelo servidor ao iniciar; avalie compatibilidade do schema antes de reverter código após uma migração.

O `/readyz` confirma que API, banco e fila estão acessíveis; não comprova a qualidade da leitura da planta. Após a implantação, confira uma análise canário com PDF conhecido e revise as ocorrências. `install:all` requer Ubuntu/Debian e permissão para instalar pacotes quando ainda estiverem ausentes.

## Staging

O staging local usa containers e pode ser iniciado com [`compose.staging.yml`](../compose.staging.yml) e [`deploy/staging.env.example`](../deploy/staging.env.example). Ele já mantém API e worker em serviços separados.
