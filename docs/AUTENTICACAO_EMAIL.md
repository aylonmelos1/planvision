# Autenticação por e-mail e aprovação de contas

O acesso por senha cria apenas um desafio. Uma sessão autenticada só é emitida depois que o código de uso único enviado ao e-mail correto for validado. O código vence em 10 minutos, aceita até cinco tentativas e é armazenado como HMAC; o banco guarda também limites persistentes de solicitações para que reiniciar a API não os apague.

## Configuração do servidor

No primeiro acesso, configure estas variáveis no ambiente da API para habilitar o login inicial:

| Variável | Uso |
| --- | --- |
| `AUTH_CHALLENGE_SECRET` | Segredo dedicado usado para HMAC dos códigos e identificadores de rate limit. Gere pelo menos 32 bytes aleatórios com `openssl rand -hex 32`. |
| `AUTH_EMAIL_API_URL` | Endpoint de envio compatível com o formato da API Resend. O padrão é `https://api.resend.com/emails`. |
| `AUTH_EMAIL_API_KEY` | Credencial do provedor de e-mail. |
| `AUTH_EMAIL_FROM` | Remetente autorizado no provedor. |
| `ADMIN_EMAIL` | Endereço de bootstrap do superadministrador. |

Sem o segredo de HMAC ou sem remetente e credencial de e-mail, cadastro e login por código falham com erro `503`; não há autenticação alternativa por senha.

Depois do primeiro login administrativo, os quatro valores de autenticação podem ser mantidos em `/settings.html`. Com PostgreSQL e `SETTINGS_ENCRYPTION_KEY` configurados, segredos salvos ficam criptografados no banco e têm precedência sobre o ambiente. A API relê essa configuração a cada desafio; mudanças não exigem reiniciar servidor ou worker. Mantenha `SETTINGS_ENCRYPTION_KEY` no ambiente, pois ela protege os segredos persistidos. Trocar `AUTH_CHALLENGE_SECRET` invalida códigos de uso único que ainda estejam pendentes.

O primeiro superadministrador recebe `ADMIN_EMAIL` e esse endereço é tratado como configuração de identidade declarada pelo operador. Em uma instalação existente, a API só usa `ADMIN_EMAIL` para preencher ou corrigir o e-mail do superadministrador indicado por `PLANVISION_ADMIN_USERNAME` quando o endereço ainda não foi verificado. Um endereço já verificado não é substituído pelo ambiente.

## Estados e regras

- Cadastro público cria o desafio antes da conta. O código válido cria uma conta com `registrationStatus: "pending"`, sem sessão, gestor ou permissões.
- A primeira autenticação de uma conta criada pela administração envia um código ao endereço informado. Validar o código marca o endereço como verificado e cria a sessão.
- Conta sem endereço retorna `ACCOUNT_EMAIL_REQUIRED`. O cadastro administrativo exige e-mail; o endereço só é persistido como verificado depois do OTP.
- Conta pendente não pode iniciar login. A aprovação define `registrationStatus: "approved"`, ativa a conta e grava gestor e permissões iniciais numa única transação. Recusar define `registrationStatus: "rejected"`.
- Para corrigir um endereço antigo, um administrador autorizado pode solicitar um desafio para o novo endereço e confirmá-lo. A alteração só é persistida após o código correto.
- `active` continua representando habilitação administrativa. Ele não é usado para distinguir cadastro pendente, aprovado e recusado.

## Endpoints

| Método e rota | Acesso | Resultado |
| --- | --- | --- |
| `POST /api/v1/auth/register` | Público | `{challengeId, deliveryHint}` |
| `POST /api/v1/auth/register/verify` | Público | `{registered: true, pendingApproval: true}` |
| `POST /api/v1/auth/login/challenge` | Público | `{challengeId, deliveryHint}` após usuário e senha válidos |
| `POST /api/v1/auth/login/verify` | Público | Valida o OTP, cria cookie `HttpOnly` e responde `{authenticated: true, principal, expiresAt}` |
| `GET /api/v1/auth/session` | Sessão | Consulta o usuário autenticado |
| `DELETE /api/v1/auth/session` | Sessão | Revoga a sessão atual |
| `GET /api/v1/admin/access/registrations/pending` | Superadministrador | Lista cadastros verificados aguardando decisão |
| `POST /api/v1/admin/access/registrations/:userId/approve` | Superadministrador | Aprova com `managerUserId` opcional e lista `permissions` |
| `POST /api/v1/admin/access/registrations/:userId/reject` | Superadministrador | Recusa o cadastro pendente |
| `POST /api/v1/admin/access/users/:userId/email/challenge` | Gestor autorizado | Envia código para o novo e-mail |
| `POST /api/v1/admin/access/users/:userId/email/verify` | Gestor autorizado | Valida código e atualiza/verifica o e-mail |

O antigo `POST /api/v1/auth/session` não cria mais sessões por senha. Em modo com controle de contas ele responde `410 EMAIL_OTP_REQUIRED`; mantenha `GET` e `DELETE` para consultar e encerrar a sessão.

## Migração

`migrations/013_email_authentication.sql` adiciona e-mail único, verificação, estado explícito de aprovação, desafios e rate limits. Usuários anteriores ficam com `email` vazio e não recebem acesso alternativo: o superadministrador deve configurar `ADMIN_EMAIL` no ambiente para preencher a identidade do admin legado sem endereço, ou usar a rota administrativa segura para atualizar outro usuário. A migration deve ser executada pelo fluxo normal de inicialização/migração do projeto; esta entrega não executou alterações no banco.
