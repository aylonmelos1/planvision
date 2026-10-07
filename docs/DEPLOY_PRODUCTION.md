# Preparação para implantação

Este guia descreve o artefato e os critérios de implantação. O repositório inclui uma imagem OCI e uma stack de staging local (`compose.staging.yml`), mas não provisiona proxy TLS, backups, monitoramento nem infraestrutura de produção.

## Arquitetura mínima

- API Node.js e worker PlanVision em processos separados, atrás de um proxy HTTPS.
- PostgreSQL privado com backup e recuperação testados; Redis privado para BullMQ.
- `STORAGE_ROOT` persistente e visível no mesmo caminho pela API e pelo worker. O PDF original, prévias e relatórios vivem nesse volume.
- Ao encerrar ou atualizar o worker, pare de enviar jobs para ele e aguarde os jobs ativos terminarem. O limite de análise pode chegar a 30 minutos; configure o prazo de parada do orquestrador acima do timeout efetivo, com margem para fechar conexões e persistir o resultado. O staging local reserva 31 minutos.
- Ambiente Python do worker com Poppler e as dependências de visão/OCR escolhidas para a instalação. Sem PyMuPDF, OpenCV ou Tesseract, partes da leitura visual e do OCR ficam indisponíveis e o resultado traz avisos.
- SMTP acessível pela API para OTP, recuperação de senha e e-mails da conta.

`Dockerfile` constrói a mesma imagem para API e worker, inclui Node 22.23.2, Python 3.11, Poppler e dependências Python com hash, e executa como usuário sem privilégios. `compose.staging.yml` é somente para validação local; publica API e Mailpit no loopback e mantém PostgreSQL, Redis e arquivos sem portas públicas.

`docker-compose.yml` continua sendo a stack de desenvolvimento anterior. Não use nenhum dos arquivos Compose locais como configuração de produção.

## Segredos e variáveis

Defina os valores por secret manager do ambiente. Não copie credenciais locais nem o `.env` para a imagem ou para o Git.

- `NODE_ENV=production`, `HOST=0.0.0.0` quando a API estiver em container/rede privada, e `PORT` interno. Exponha somente o proxy com HTTPS; os cookies de sessão ficam `Secure` em produção.
- `DATABASE_URL` com usuário de aplicação e `REDIS_URL` privados. Prefira criar o banco previamente e apontar `POSTGRES_ADMIN_DATABASE` para esse banco para que a inicialização não precise de `CREATEDB`.
- `STORAGE_ROOT` no mesmo volume durável para API e worker. Não use diretórios efêmeros do container.
- `ADMIN_PASSWORD` aleatória com pelo menos 12 caracteres e `ADMIN_EMAIL` para a conta inicial. Após o primeiro acesso, troque a senha inicial e ative TOTP.
- `AUTH_CHALLENGE_SECRET` com ao menos 32 bytes aleatórios; `SETTINGS_ENCRYPTION_KEY` exclusiva para criptografar segredos administrativos gravados no banco.
- SMTP: `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM_EMAIL` e `SMTP_FROM_NAME`. Confirme entrega real de OTP e recuperação de senha antes de abrir acesso.
- Ative `MUSE_ENABLED`/`JEV_ENABLED` somente quando as credenciais e limites do provedor estiverem configurados. Não registre as chaves em logs ou eventos.
- Use `RUN_EMBEDDED_WORKER=false` na API. O processo separado inicia com `npm run start:worker`.

## Publicação do código

1. Faça backup do PostgreSQL e do volume `STORAGE_ROOT`; valide a restauração antes da primeira publicação.
2. Gere e publique a imagem com `docker build -t <registro>/planvision:<versao> .`; use a mesma imagem para API e worker. Fixe a imagem por digest no ambiente, mantenha tags reproduzíveis e execute as migrações com o release correspondente.
3. Valide primeiro o staging local: copie `deploy/staging.env.example` para `.env.staging`, substitua todos os valores de exemplo e execute `docker compose --env-file .env.staging -f compose.staging.yml up --build -d`. A API fica em `http://127.0.0.1:3000`, a caixa de e-mail de teste em `http://127.0.0.1:8025`; acompanhe `docker compose --env-file .env.staging -f compose.staging.yml ps` e os logs. Esse stack usa Mailpit, não envia e-mail externo, e começa com Muse/Jev desligados.
4. Em staging isolado, valide o login por e-mail, criação/gestão de usuários, permissões, TOTP, histórico, alteração/exclusão de análises, reprocessamento, memorial e relatórios. Confirme também `/healthz` (processo ativo) e `/readyz` (PostgreSQL, Redis e worker acessíveis).
5. Analise plantas de referência com inventário humano; compare candidatos, itens, áreas e quantidades, incluindo falsos positivos e itens ausentes. A conferência humana e o botão de aprovação continuam obrigatórios antes de liberar relatórios.
6. Só então promova o mesmo artefato. Mantenha API e worker na mesma versão e no mesmo volume. Verifique fila, logs narrativos, envio de e-mail, prontidão, conclusão de jobs e disponibilidade dos relatórios.

## Limites conhecidos

A acurácia ainda não foi medida contra um conjunto de plantas anotadas por pessoas. As scores exibidas são sinais operacionais, não probabilidades calibradas; o PlanVision deve ser operado como ferramenta assistida, com revisão humana, até existir benchmark independente por classe e tipo de prancha. A integração MCP atual é local por stdio e herda os privilégios do processo; não a exponha como endpoint remoto multiusuário.

O staging local não substitui a validação do SMTP real, TLS/proxy, persistência e restauração de backups, políticas de acesso à infraestrutura, limites de recursos nem monitoramento no destino. A imagem foi preparada para implantação, mas nenhuma infraestrutura produtiva foi alterada ou validada; a promoção depende desses controles e de um destino operacional definido.
