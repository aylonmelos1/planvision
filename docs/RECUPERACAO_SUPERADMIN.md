# Recuperação local da conta superadministradora

Use este procedimento somente quando a equipe não puder mais entrar na conta superadministradora. Ele exige acesso ao terminal confiável onde o PlanVision está configurado e ao banco PostgreSQL. Não existe endpoint HTTP de recuperação.

## O que o procedimento faz

- Altera a senha de uma conta **já existente, ativa e marcada como superadmin** cujo nome de usuário foi informado.
- Não cria conta, não promove usuário e não muda permissões ou estado da conta.
- Revoga todas as sessões dessa conta na mesma transação e grava o evento `superadmin_recovered` na auditoria, sem incluir senha ou hash no evento.
- Exige terminal interativo; a senha e sua confirmação não aparecem na tela nem na linha de comando.

## Execução

1. Confirme que `DATABASE_URL` aponta para o banco certo e siga o procedimento normal de backup/revisão das migrations pendentes. O comando de recuperação não executa migrations automaticamente.
2. No diretório do projeto, rode:

   ```sh
   npm run admin:recover -- --confirm-superadmin-recovery
   ```

3. Informe o nome de usuário da conta superadministradora existente, escolha uma senha entre 12 e 200 caracteres e confirme-a.
4. Entre novamente com a nova senha. Todas as sessões anteriores dessa conta terão sido revogadas.

O comando requer a migration `012_superadmin_recovery.sql`. Ele não imprime `DATABASE_URL` e falha sem alterar dados se a conta informada não for um superadmin ativo. Execute-o apenas em uma estação/terminal operacional confiável, pois esse processo tem acesso administrativo ao banco.
