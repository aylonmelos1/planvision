# Publicação em produção

O PlanVision é executado na VPS pelo PM2. O arquivo [`ecosystem.config.cjs`](../ecosystem.config.cjs) declara o processo `PlanVision`; o workflow [`ci.yml`](../.github/workflows/ci.yml) usa esse arquivo para iniciar ou recarregar o processo existente depois de validar cada release.

O deploy não cria containers nem bancos. Ele mantém o `.env` em `~/planvision/.env` e os arquivos persistentes em `~/planvision/data`, cria uma pasta de código independente por release e faz esses dois caminhos apontarem para os dados que já existem. PostgreSQL, Redis, proxy HTTPS, DNS, firewall e backups continuam sob a configuração atual da VPS.

## O que precisa existir na VPS

- PM2 instalado na conta de `VPS_USER` e o processo atual chamado `PlanVision`.
- NVM em `~/.nvm`, para instalar/selecionar a versão indicada em `.nvmrc` (`22.23.2`).
- `~/planvision/.env` com a configuração de produção atual.
- `~/planvision/data` com os arquivos persistentes existentes.
- Espaço em disco para releases e dependências Node. Releases anteriores são mantidas para rollback.

O workflow exige os três secrets do ambiente GitHub `production`:

- `VPS_HOST`: IP ou nome DNS da VPS.
- `VPS_USER`: usuário SSH da VPS.
- `VPS_SSH_KEY`: chave privada OpenSSH sem passphrase, autorizada para esse usuário.

A porta é opcional: crie a variável `VPS_PORT` no ambiente `production`; sem ela, o workflow usa `22`. A chave pública do servidor já está fixada em [`deploy/production_known_hosts`](../deploy/production_known_hosts), então não é preciso criar um secret para `known_hosts`. O workflow valida a chave privada antes de abrir uma conexão e falha claramente se algum dado estiver ausente ou inválido.

## Etapas do workflow

1. Pull requests e pushes executam `npm ci`, auditoria de dependências, compilação, testes com PostgreSQL temporário e validação do ecosystem/deploy.
2. Em push para `master` ou execução manual no `master`, o workflow arquiva o commit aprovado e transfere-o por SSH para `~/planvision/releases/<commit>-<run>-<tentativa>`.
3. Na nova pasta, o servidor liga `data` e `.env` aos caminhos persistentes; se `~/planvision/.venv` existir, também liga esse ambiente Python para preservar caminhos relativos como `./.venv/bin/python`. Em seguida instala dependências Node, compila e remove dependências de desenvolvimento.
4. O script carrega o ecosystem com `pm2 startOrReload ... --env production --update-env`. O nome do processo é sempre `PlanVision`; nenhum outro processo PM2 é alterado.
5. O deploy espera `/readyz`, salva a lista do PM2 e registra qual release está ativa. Em caso de falha, tenta recarregar a release anterior. Na primeira migração, pode retornar à instalação PM2 legada que já existia na pasta `~/planvision`.

O processo atual usa o worker embutido (`RUN_EMBEDDED_WORKER=true` no `.env`), portanto continua sendo um processo PM2 único. O `kill_timeout` de 31 minutos permite que o encerramento aguarde uma análise ativa. Não altere esse modo para API e worker separados sem planejar a migração da fila e a operação dos processos.

Para rollback manual, use o diretório da release anterior e salve a lista PM2:

```bash
cd ~/planvision
pm2 startOrReload "releases/<release-id-anterior>/ecosystem.config.cjs" --env production --update-env
pm2 save
```

Não remova nem substitua `~/planvision/.env` ou `~/planvision/data`. Os caminhos de banco e Redis no `.env` continuam sendo os que o serviço já usa. Migrações são executadas pelo próprio servidor ao iniciar; avalie compatibilidade do schema antes de fazer rollback de código após uma migração.

## Limite operacional conhecido

O deploy PM2 mantém o runtime Node e a topologia que já existem, mas não instala pacotes de sistema nem prepara o ambiente Python. Na inspeção da VPS em 07/10/2026, o `.env` indicava `./.venv/bin/python`, essa instalação não existia, e também faltavam dependências locais do leitor de PDF (Poppler, Tesseract e módulos Python usados pela análise). O deploy agora emite um aviso se o ambiente Python persistente não existir, sem trocar silenciosamente para outro interpretador. Assim, `/readyz` confirma que API, banco e fila estão acessíveis; ele não comprova que a leitura/análise de PDF está operacional. Antes de considerar a análise validada em produção, provisionar Python 3.11 com `python_worker/requirements.txt`, `poppler-utils`, `tesseract-ocr` e `tesseract-ocr-por`, e executar uma análise canário com uma planta conhecida.

O staging local segue em containers e pode ser iniciado com [`compose.staging.yml`](../compose.staging.yml) e [`deploy/staging.env.example`](../deploy/staging.env.example). Isso não representa a topologia de produção.
