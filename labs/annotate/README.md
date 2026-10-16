# Anotação humana (ground truth) do PlanVision

Ferramenta independente para criar o conjunto `planvision.reference-set.v1` descrito em `docs/VALIDACAO_REFERENCIA_HUMANA.md`, avaliado por `npm run evaluate:references`. Não altera nada em `src/`, `python_worker/` ou `public/`.

## Fluxo

```bash
cd /home/aylons1/planvision

# 1. (opcional) gerar propostas com o matcher vetorial
#    -> labs/vector-match/out/PLANTA_EXEMPLO/detections.json

# 2. preparar a sessão (renderiza as páginas a 150 dpi com a rotação aplicada)
.venv/bin/python -I labs/annotate/prepare.py docs/PLANTA_EXEMPLO.pdf \
    [--proposals labs/vector-match/out/PLANTA_EXEMPLO/detections.json] [--dpi 150] [--catalog <catalog-snapshot.json>]

# 3. servir e abrir
cd labs/annotate && python3 -m http.server 8765
#    http://localhost:8765/index.html?session=sessions/PLANTA_EXEMPLO/session.json

# 4. anotar na página, marcar "Revisei toda a área contável" e "Adjudicada", e exportar
#    (baixa PLANTA_EXEMPLO.reference.v1.json e, opcionalmente, o manifesto)

# 5. validar contra o esquema real
cd /home/aylons1/planvision
npx tsx labs/annotate/validate_export.ts ~/Downloads/PLANTA_EXEMPLO.reference.v1.json \
    --session labs/annotate/sessions/PLANTA_EXEMPLO/session.json

# 6. avaliar (referenceFile e dossierFile são relativos ao manifesto)
npm run evaluate:references -- caminho/manifesto.json --output caminho/relatorio
```

Sem `--proposals`, a sessão começa vazia e você desenha todas as caixas. O catálogo vem do `catalog-snapshot.json` mais recente em `data/jobs/*/artifacts/`; o `catalogVersion` e os `itemId` exportados vêm dele. Para avaliar, o dossiê precisa ter sido gerado com o mesmo PDF (SHA-256) e o mesmo snapshot de catálogo.

## Uso da interface

- Arrastar no fundo = pan; Ctrl+roda = zoom; roda = rolar; botão do meio = pan.
- Arrastar uma caixa move; as alças redimensionam. Ferramentas: Selecionar (V), Nova caixa (D), Região excluída (X).
- Teclas: A aceitar, R rejeitar, N próxima pendente, C buscar classe, Del apagar (propostas viram "rejeitadas"), Ctrl+Z desfazer, F ajustar, setas movem 1 px (Shift = 10 px).
- Caixas desenhadas por você entram como "adicionadas" e já aceitas; falta escolher a classe.
- A classe sugerida (casamento simples do texto da legenda com o nome do catálogo) é só sugestão: use "Usar sugestão" ou escolha outra.
- Autosave no `localStorage` (por sessão + SHA do PDF). "Salvar rascunho" baixa o estado completo; "Limpar autosave" recomeça.
- A exportação é bloqueada, com mensagem, se houver caixa aceita sem classe, caixa pendente, página sem "Revisei toda a área contável", referência não marcada como adjudicada ou caixa aceita com centro numa região excluída. Regiões excluídas são só apoio de anotação: não existem no esquema v1.

## Sistema de coordenadas (importante)

O avaliador (`reference-benchmark.ts`) compara a caixa da referência com a caixa do dossiê por IoU, sem nenhuma transformação de rotação. O pipeline gera as imagens com `pdftoppm`, que aplica a rotação da página (a `PLANTA_EXEMPLO.pdf` tem `/Rotate 270`: 2384x3370 pt sem rotação, 3370x2384 pt como é exibida) e grava `rotation: 0`. Portanto as caixas do dossiê são normalizadas sobre a página **exibida**, e o padrão desta ferramenta é exportar nesse referencial ("exibida (igual ao pipeline)"). A opção "original sem rotação" existe (usa a `derotation_matrix` do PyMuPDF, guardada em `displayedToOriginal` no `session.json`), mas só deve ser usada se o pipeline passar a emitir caixas nesse referencial; caso contrário o IoU falha sistematicamente.

## Fixture sintética

`fixtures/SINTETICO-nao-e-ground-truth.reference.v1.json` tem 2 ocorrências inventadas, só para provar o validador. Não é anotação de planta real, usa SHA zerado e não deve entrar em manifesto de avaliação.

As imagens em `sessions/` são grandes (PNG a 150 dpi); não versione.
