# Aprendizado por exemplos revisados

## Objetivo

Usar decisões de conferência para dar ao Jev descrições reais de como um item da biblioteca aparece nas plantas, sem enviar imagens ao Jev e sem transformar uma confiança antiga em rótulo de verdade.

## Plano aplicado

1. **Registrar a amostra humana.** Ao aceitar, corrigir, reposicionar, redimensionar, classificar ou incluir uma ocorrência, manter no evento de revisão a descrição neutra usada na análise, os sinais disponíveis, o item confirmado, o item sugerido pelo modelo e as notas/tentativas originais do Jev.
2. **Respeitar o histórico.** Recuperar apenas rótulos positivos ainda efetivos. Ações desfeitas, ramos substituídos, itens descartados e correções sem classe final não viram exemplos positivos.
3. **Buscar pouco e perto.** Na análise seguinte, buscar no máximo dois exemplos recentes por item ativo, sem consultar exemplos da própria análise. Para cada candidato, priorizar até duas classes com base em código vetorial, similaridade visual local e sobreposição textual da descrição. No máximo quatro descrições curtas podem acompanhar um candidato.
4. **Entregar texto contextual ao Jev.** Apresentar cada descrição como ocorrência anterior confirmada por uma pessoa, apenas como variação possível daquela classe. A evidência atual continua sendo a base da decisão e `manual_review` continua permitido.
5. **Medir antes de aumentar autonomia.** Preservar as notas históricas para comparação com o rótulo humano. Não alterar limiares, nota exibida ou aprovação automática por causa do número de exemplos.

## O que fica salvo

O evento existente em `review_feedback` mantém a descrição observada, família/tipo do candidato, código ou texto âncora, relações posicionais, geometria, caixa, item proposto/confirmado, origem, versão do catálogo e decisão humana. Quando há Jev, mantém também sua escolha, tentativa selecionada, confiança da resposta, probabilidade da classe sugerida e nota registrada.

Nesta primeira versão, essa descrição é montada localmente a partir da geometria, cor e textos extraídos que já alimentam o Jev. Não adicionamos uma chamada do Muse para narrar cada ocorrência; isso evita custo e latência novos e deixa a etapa de descrição isolada para uma evolução posterior.

A confiança é guardada como diagnóstico do que o Jev respondeu naquele momento. Em um item reclassificado, ela pertence à sugestão antiga e não à classe que a pessoa confirmou. Por isso as notas não são colocadas no contexto das decisões futuras. As imagens e o PDF também não são enviados nesta memória textual.

## Recuperação e limites atuais

- Só entram exemplos com classe confirmada por uma pessoa e evento efetivo.
- O ID do item precisa continuar ativo no retrato da nova análise.
- A análise atual é excluída da consulta para não usar resultados incompletos durante o próprio processamento.
- A busca usa sinais locais de código, forma visual e texto; não usa embedding semântico nem adiciona chamada de IA.
- O Jev recebe no máximo dois exemplos de cada uma das duas classes mais relevantes para o candidato.
- O Jev não recebe a nota histórica; ela permanece no feedback exportável para avaliação.
- `JEV_USE_REVIEWED_EXAMPLES=false` desativa a recuperação para comparar análises com e sem exemplos; o padrão é `true`.
- A recuperação contextual não treina o Jev, não recalibra confiança e não muda os critérios de aprovação automática.
- O repositório em memória serve apenas ao desenvolvimento e perde o histórico ao reiniciar. Persistência entre execuções depende do PostgreSQL.

## Como avaliar se melhorou

Comparar, nas mesmas ocorrências anotadas por pessoas, uma execução sem exemplos e outra com exemplos. Separar os PDFs por documento para evitar que ocorrências da mesma planta apareçam em treino e validação quando a avaliação for de generalização. Medir, por classe:

- acerto da classe entre previsões decididas;
- precisão, revocação e falsos positivos;
- frequência de `manual_review` e conflito;
- concordância entre confiança/probabilidade do Jev e rótulo humano;
- tokens, tempo por lote e falhas do provedor.

Só considerar mudança de autonomia depois de observar ganho de acerto e de precisão sem esconder perda de revocação. Até lá, os exemplos ajudam o Jev a comparar variações, mas não provam que uma classificação está correta.

## Implementação no código

- `src/domain/candidate-observation.ts`: descrição neutra e imagem-free da ocorrência.
- `src/application/learning/review-feedback.ts`: captura da descrição junto do rótulo humano.
- `src/domain/review-learning.ts`: conversão de eventos efetivos em exemplos positivos e extração das notas Jev para auditoria.
- `src/infrastructure/persistence/postgres-repository.ts` e `src/infrastructure/persistence/memory-repository.ts`: recuperação por IDs ativos, excluindo a análise atual.
- `src/adapters/ai/jev-context.ts` e `src/adapters/ai/jev.ts`: recuperação das variações mais próximas e inclusão delas apenas como contexto textual.
- `migrations/004_review_example_lookup.sql`: índice parcial para localizar decisões humanas efetivas por item.
