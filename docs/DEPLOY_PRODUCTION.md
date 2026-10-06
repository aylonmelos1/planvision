# Preparação para implantação

Este guia descreve os requisitos do release. A implantação em um ambiente real ainda precisa de um staging com PostgreSQL, Redis, armazenamento persistente e o provedor de e-mail do cliente; o repositório não contém uma stack Docker de produção.

## Arquitetura mínima

- API Node.js e worker PlanVision em processos separados, atrás de um proxy HTTPS.
- PostgreSQL privado com backup e recuperação testados; Redis privado para BullMQ.
- `STORAGE_ROOT` persistente e visível no mesmo caminho pela API e pelo worker. O PDF original, prévias e relatórios vivem nesse volume.
- Ambiente Python do worker com Poppler e as dependências de visão/OCR escolhidas para a instalação. Sem PyMuPDF, OpenCV ou Tesseract, partes da leitura visual e do OCR ficam indisponíveis e o resultado traz avisos.
- SMTP acessível pela API para OTP, recuperação de senha e e-mails da conta.

`docker-compose.yml` é apenas para desenvolvimento local e publica PostgreSQL/Redis no loopback. Não o use em produção. O PlanVision ainda não oferece uma imagem de container ou manifesto produtivo mantido pelo projeto.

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
2. Construa em CI com a versão de Node e Python escolhida, `npm ci`, `npm run build` e as dependências Python aprovadas. Publique o mesmo artefato para API e worker.
3. Aponte um staging isolado, rode `npm run db:migrate` e valide o login por e-mail, criação/gestão de usuários, permissões, TOTP, histórico, alteração/exclusão de análises, reprocessamento, memorial e relatórios.
4. Analise plantas de referência com inventário humano; compare candidatos, itens, áreas e quantidades, incluindo falsos positivos e itens ausentes. A conferência humana e o botão de aprovação continuam obrigatórios antes de liberar relatórios.
5. Só então promova o mesmo artefato. Mantenha API e worker na mesma versão e no mesmo volume. Verifique fila, logs narrativos, envio de e-mail, health da API, conclusão de jobs e disponibilidade dos relatórios.

## Limites conhecidos

A acurácia ainda não foi medida contra um conjunto de plantas anotadas por pessoas. As scores exibidas são sinais operacionais, não probabilidades calibradas; o PlanVision deve ser operado como ferramenta assistida, com revisão humana, até existir benchmark independente por classe e tipo de prancha. A integração MCP atual é local por stdio e herda os privilégios do processo; não a exponha como endpoint remoto multiusuário.

Nenhum ambiente produtivo foi alterado ou validado por este guia. A promoção depende do staging e dos critérios acima, além de um destino, proxy, política de backup e monitoramento definidos pela equipe.
