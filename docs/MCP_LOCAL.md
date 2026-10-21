# MCP local do PlanVision

O PlanVision expõe três ferramentas MCP em um processo local por stdio. O pacote cliente inicia `npm run mcp` no diretório do projeto; a configuração de comando/caminho varia entre clientes MCP. O processo carrega `.env`, catálogo e configurações runtime atuais uma vez ao iniciar. Reinicie o processo MCP para carregar uma nova versão do catálogo ou configuração.

Exemplo de configuração conceitual para um cliente que aceite processos locais:

```json
{
  "mcpServers": {
    "planvision": {
      "command": "npm",
      "args": ["run", "mcp"],
      "cwd": "/caminho/local/planvision"
    }
  }
}
```

O cliente precisa poder executar Node.js/npm e ler o `.env` local. Não copie chaves de API para a configuração do cliente; o processo usa a configuração local do PlanVision. O MCP não aplica migrations. Antes de iniciá-lo, o banco local deve já ter o schema instalado. Em um ambiente apenas em memória, ele usa o catálogo local e configurações carregadas do processo.

## Ferramentas

| Ferramenta | Entrada | Resultado e limites |
|---|---|---|
| `planvision_list_library` | Busca opcional, categoria, tipo de medição e limite | Lista nome, ID, categoria, aliases e descrições do catálogo ativo. Não retorna imagem, caminho ou chave. |
| `planvision_compare_candidate` | Evidências textuais estruturadas: forma, código, perfil visual, cor e relações espaciais | Envia texto ao Jev configurado. Retorna sugestão ou abstenção. Sempre exige decisão humana; nota e confiança são estimativas não calibradas. Não aceita arquivo, imagem ou caminho. |
| `planvision_describe_candidate_image` | PNG, JPEG ou WebP base64 canônico, até 4 MiB | Disponível somente quando Muse está habilitado. Descreve o recorte sem classificar, mantém bytes em memória durante a chamada e os envia ao provedor Muse configurado. Não salva imagem nem resultado no dossiê. |

Uma chamada ao Jev/Muse envia as evidências ao endpoint configurado para aquele provedor. Não forneça PDFs completos, imagens fora do escopo ou dados pessoais. O MCP não produz uma aprovação, não altera a biblioteca e não salva resultados no histórico de uma análise.

## Fronteira de acesso

Este transporte é local e herda os privilégios do processo/usuário que o iniciou. Chamadas MCP não têm uma sessão PlanVision própria nem autorização por usuário; a leitura da biblioteca e a chamada dos provedores usam a configuração da máquina. Use somente com clientes locais confiáveis. Não publique um proxy remoto ou compartilhe o processo como serviço multiusuário até implementar autenticação, escopo de permissões por chamada, limites operacionais e auditoria.

Consulte a [arquitetura e as lacunas de release](ARQUITETURA.md#identidade-acesso-e-autoria) antes de expor qualquer integração fora da máquina de desenvolvimento.
