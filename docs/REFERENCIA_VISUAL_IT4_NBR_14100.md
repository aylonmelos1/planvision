# Referência visual da biblioteca: IT4 e ABNT NBR 14100

## Fonte conferida

O PDF disponível em `~/Downloads/ABNT NBR 14110 - Proteção contra incêndio — Símbolos gráficos.pdf` tem um nome de arquivo divergente do documento: a capa e o número de referência identificam **ABNT NBR 14100:2022 — Proteção contra incêndio — Símbolos gráficos para projetos**, segunda edição de 21/03/2022. A norma cobre símbolos de extintores, sistemas fixos, hidrantes, detecção e alarme, ventilação, rotas e sinalização de emergência, entre outras famílias.

A NBR 14100 é uma referência complementar à IT4 usada no catálogo atual. Uma semelhança de função ou de forma não prova que dois códigos ou desenhos sejam equivalentes. Cada associação futura precisa registrar a fonte, o código/tabela de origem e a justificativa da correspondência. Quando não houver equivalência documentada, os símbolos ficam como entradas distintas.

## Como a referência informa as descrições

A norma organiza parte dos desenhos como formas geométricas básicas combinadas com marcas suplementares internas. Isso sustenta a descrição em camadas adotada pelo PlanVision:

1. **Grandes formas e composição:** silhueta externa, orientação e componentes principais.
2. **Aparência:** cores observadas, preenchimento, hachuras, textura e estilo de linha.
3. **Formas específicas e relações:** marcas internas, conexões, setas, traços e posição relativa entre as partes.
4. **Não observado:** características que o recorte não permite avaliar. Campo vazio não significa que a característica não exista.

Em símbolos reduzidos, a NBR 14100 admite representar a área pontilhada interna de alguns desenhos com hachuras ou preenchimento preto. **Inferência para o PlanVision:** o Jev deve comparar primeiro a organização geométrica e os detalhes distintivos; cor e preenchimento ajudam, mas não devem virar requisito absoluto quando variam ou não podem ser lidos.

## Estado da biblioteca nesta versão

- O catálogo IT4 tem 79 entradas; 72 já tinham uma descrição visual textual e 7 entradas de sinalização dependem do código/contexto da planta.
- A versão `it4-2016-curated-0.5` expõe os textos visuais existentes também como `visualProfile` estruturado. Essa conversão preserva o texto integral na camada de detalhes e só separa forma/aparência quando encontra evidência explícita; ela não afirma que cada perfil foi validado contra uma figura da NBR.
- Perfis gerados pelo Muse em candidatos são observações da imagem, não significado normativo. Jev recebe texto estruturado da observação e da biblioteca; nenhuma imagem é enviada a ele.
- Correções humanas na biblioteca ficam marcadas como `human_reviewed`. O campo de confiança visual descreve a observação, não a confiança de classificação do Jev.

## Próxima curadoria normativa

Para enriquecer a biblioteca com a NBR 14100 sem misturar fontes:

1. identificar a família e o código/tabela do símbolo no documento;
2. registrar o significado em texto próprio e resumido;
3. comparar com as entradas existentes da IT4 e marcar `equivalente`, `relacionado` ou `sem correspondência`; não deduzir equivalência só pela forma externa;
4. preencher as três camadas com a geometria realmente observada na fonte escolhida;
5. guardar edição, tabela/código, página, responsável e nota de revisão na origem da versão;
6. validar os pares visualmente semelhantes com recortes de plantas reais e registrar aceites/correções humanas como evidência de avaliação.

O PDF da ABNT permanece como referência local e não deve ser copiado para o repositório. O produto deve guardar descrições próprias e os metadados necessários para rastrear a fonte, sem reproduzir figuras ou trechos extensos da norma.
