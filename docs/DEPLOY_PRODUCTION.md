# Publicação em produção

O PlanVision é executado na VPS pelo PM2. O arquivo [`ecosystem.config.cjs`](../ecosystem.config.cjs) declara o processo `PlanVision`; o workflow [`ci.yml`](../.github/workflows/ci.yml) usa esse arquivo para iniciar ou recarregar o processo existente depois de validar cada release.

O deploy não cria containers nem bancos. Ele mantém o `.env` em `~/planvision/.env` e os arquivos persistentes em `~/planvision/data`, cria uma pasta de código independente por release e faz esses dois caminhos apontarem para os dados que já existem. PostgreSQL, Redis, proxy HTTPS, DNS, firewall e backups continuam sob a configuração atual da VPS.

## O que precisa existir na VPS

- PM2 instalado na conta de `VPS_USER` e o processo atual chamado `PlanVision`.
- NVM em `~/.nvm`, para instalar/selecionar a versão indicada em `.nvmrc` (`22.23.2`).
- `~/planvision/.env` com a configuração de produção atual.
- `~/planvision/data` com os arquivos persistentes existentes.
- Permissão para instalar pacotes do sistema (`sudo` ou conta root) na primeira execução de `install:all`.
- Espaço em disco para releases, dependências Node e ambientes Python versionados. Releases e ambientes anteriores são mantidos para rollback.

O workflow exige os três secrets do ambiente GitHub `production`:

- `VPS_HOST`: IP ou nome DNS da VPS.
- `VPS_USER`: usuário SSH da VPS.
- `VPS_SSH_KEY`: chave privada OpenSSH sem passphrase, autorizada para esse usuário.

A porta é opcional: crie a variável `VPS_PORT` no ambiente `production`; sem ela, o workflow usa `22`. A chave pública do servidor já está fixada em [`deploy/production_known_hosts`](../deploy/production_known_hosts), então não é preciso criar um secret para `known_hosts`. O workflow valida a chave privada antes de abrir uma conexão e falha claramente se algum dado estiver ausente ou inválido.

## Etapas do workflow

1. Pull requests e pushes para `master` ou `development` executam `npm ci`, auditoria de dependências, compilação, testes com PostgreSQL temporário e validação do ecosystem/deploy.
2. Somente pushes para `master` ou execução manual no `master` publicam na VPS; pushes para `development` executam as verificações sem publicar.
3. No deploy de `master`, o workflow arquiva o commit aprovado e transfere-o por SSH para `~/planvision/releases/<commit>-<run>-<tentativa>`.
4. Na nova pasta, o servidor liga `data` e `.env` aos caminhos persistentes e executa `npm run install:all -- --production`. O script instala/seleciona o Node do `.nvmrc`, roda `npm ci`, compila o app, prepara Python 3.11 com o lock de `python_worker/requirements.txt` e instala Poppler, Tesseract em português e as bibliotecas do OpenCV. O ambiente Python é versionado em `~/planvision/python-envs` e fica ligado à release; o `ecosystem.config.cjs` passa seu interpretador absoluto ao processo PM2. Dependências de desenvolvimento do Node são removidas ao final.
5. O script carrega o ecosystem com `pm2 startOrReload ... --env production --update-env`. O nome do processo é sempre `PlanVision`; nenhum outro processo PM2 é alterado.
6. O deploy espera `/readyz`, salva a lista do PM2 e registra qual release está ativa. Em caso de falha, tenta recarregar a release anterior. Na primeira migração, pode retornar à instalação PM2 legada que já existia na pasta `~/planvision`.

O processo atual usa o worker embutido (`RUN_EMBEDDED_WORKER=true` no `.env`), portanto continua sendo um processo PM2 único. O `kill_timeout` de 31 minutos permite que o encerramento aguarde uma análise ativa. Não altere esse modo para API e worker separados sem planejar a migração da fila e a operação dos processos.

Para rollback manual, use o diretório da release anterior e salve a lista PM2:

```bash
cd ~/planvision
pm2 startOrReload "releases/<release-id-anterior>/ecosystem.config.cjs" --env production --update-env
pm2 save
```

Não remova nem substitua `~/planvision/.env` ou `~/planvision/data`. Os caminhos de banco e Redis no `.env` continuam sendo os que o serviço já usa. Migrações são executadas pelo próprio servidor ao iniciar; avalie compatibilidade do schema antes de fazer rollback de código após uma migração.

O `/readyz` confirma que API, banco e fila estão acessíveis; ele não comprova por si só a qualidade da leitura da planta. Após a primeira instalação, faça uma análise canário com um PDF conhecido e confira as ocorrências antes de considerar o fluxo de análise validado em produção. O `install:all` requer Ubuntu/Debian e permissão para instalar pacotes de sistema quando eles ainda não existem.

O staging local segue em containers e pode ser iniciado com [`compose.staging.yml`](../compose.staging.yml) e [`deploy/staging.env.example`](../deploy/staging.env.example). Isso não representa a topologia de produção.
