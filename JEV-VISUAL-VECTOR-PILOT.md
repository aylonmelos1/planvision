# Protótipo de classificação visual com Jev

## Caminho dos dados

1. O worker local mantém a detecção de candidatos da planta.
2. Para cada item ativo, a legenda da própria planta fornece o recorte do símbolo associado ao texto já vinculado ao catálogo IT4.
3. O worker extrai um vetor HOG local de cada símbolo e de cada candidato e guarda as três maiores similaridades de cosseno.
4. A inspeção local descreve círculos e traços centrais que confirmar por geometria e associa textos vetoriais/OCR próximos por posição (acima, abaixo, esquerda ou direita).
5. O adapter transforma essas descrições, os códigos próximos, os itens ativos e as similaridades em `state` estruturado.
6. Jev recebe uma questão `Choice` por candidato, em lotes, e devolve item escolhido, probabilidades e confiança.
7. Se a primeira resposta não atingir os limiares automáticos, a aplicação reavalia o candidato uma única vez. Essa segunda chamada recebe contornos do recorte ampliado, textos alinhados ao candidato e a saída anterior como hipótese.
8. A aplicação compara as duas saídas e mantém a melhor sugestão para revisão. Só promove uma ocorrência automaticamente se uma resposta passar pelos dois limiares configurados; não existe uma terceira tentativa semântica.

O request TypeSafe contém JSON e números; imagens, base64 e caminhos de arquivos não entram no `state`. Cada candidato pode carregar `shapeDescription` e `spatialTextRelations`, por exemplo, círculo vermelho com traço horizontal central, texto `E5` acima e `200` abaixo. As relações usam coordenadas locais extraídas da planta, e cada texto mantém a indicação se veio do PDF vetorial ou de OCR. Cada opção carrega o nome e a categoria IT4, aliases, tipo de medição, definição visual textual e o rótulo pareado na legenda do projeto.

Na segunda avaliação, a geometria adicional é extraída localmente dos contornos vermelhos próximos ao candidato; o contexto textual ignora códigos E/S/HID vizinhos e prioriza textos alinhados. O Jev recebe também a escolha, a confiança, a probabilidade e as alternativas da primeira resposta. A análise registra ambas as tentativas e qual delas venceu. A pontuação usada para comparar sugestões não é calibrada e nunca libera uma ocorrência por si só.

Exemplo da representação textual enviada:

```json
{
  "candidates": [
    {
      "id": "p001-c024",
      "anchorText": "E5",
      "colorSignal": "red",
      "shapeDescription": "círculo vermelho; traço horizontal no centro",
      "spatialTextRelations": [
        { "text": "E5", "position": "above", "source": "vector" },
        { "text": "200", "position": "below", "source": "vector" }
      ],
      "visualEvidence": { "imageSent": false }
    }
  ]
}
```

## Limites da primeira versão

- HOG é um descritor visual vetorial local e barato, não um embedding neural CLIP. Ele compara bordas e formas; sua similaridade serve apenas para ordenar opções.
- A descrição geométrica automática é deliberadamente limitada a círculos e traços centrais confirmados por CV; um símbolo sem geometria confirmada continua sem essa afirmação no contexto enviado ao Jev.
- A leitura ampliada também é conservadora: descreve contornos próximos, sem reconhecer sozinha o significado do pictograma. A segunda chamada pode acrescentar latência e ainda terminar em revisão manual.
- Os escores não são probabilidades. A confiança devolvida pelo Jev é uma medida da distribuição de escolhas, não uma taxa de acerto medida neste projeto.
- A interface mostra a nota operacional de confiança em uma escala de 0 a 10. Para Jev, a nota usa o menor valor entre a confiança informada e a probabilidade da classe escolhida; para códigos vetoriais, usa uma regra explícita de evidências. Essas notas e probabilidades ainda não foram calibradas como taxa de acerto.
- Uma ocorrência só é aceita automaticamente quando tem nível `alta` e nota de pelo menos 75% (exibida na faixa 7/10). No Jev, isso exige confiança de pelo menos 0.8 e probabilidade da classe de pelo menos 0.75. Um código vetorial S/E isolado fica em 6/10 até que uma classificação visual do Jev confirme essa classe, pois a descrição geométrica genérica pode não separar S1 de S2. As decisões ainda devem ser comparadas com pranchas revisadas.
- Embeddings classificam candidatos que o detector já encontrou. Ainda não corrigem símbolos que o detector deixou de propor.
- Itens lineares/área continuam fora da decisão visual automática.

## Teste com a planta exemplo

Em 30/09/2026, `docs/PLANTA_EXEMPLO.pdf` produziu 53 candidatos; a inspeção local levou 24,7 s e o Jev avaliou 52 candidatos em 2,9 s, incluindo a segunda tentativa. O Jev não liberou nenhum candidato para contagem. Com a regra conservadora, códigos vetoriais desacompanhados de confirmação visual ficam em 6/10; 42 ocorrências precisam de conferência, com 14 candidatos ambíguos e 1 sem classificação. O total da análise foi cerca de 28 s. A nota é operacional, ainda não calibrada contra um conjunto de plantas conferidas.

## Ativação

Configure no ambiente:

```ini
JEV_ENABLED=true
TYPESAFE_API_KEY=...
JEV_ENDPOINT=https://api.typesafe.ai/v1/systemone
JEV_MODEL=jev-latest
JEV_BATCH_SIZE=32
JEV_AUTO_ACCEPT_MIN_CONFIDENCE=0.8
JEV_AUTO_ACCEPT_MIN_PROBABILITY=0.75
JEV_TIMEOUT_MS=120000
```

Quando Jev está ativo, ele tem precedência sobre Muse. O worker local continua sendo responsável por encontrar candidatos e vincular a legenda ao catálogo.
