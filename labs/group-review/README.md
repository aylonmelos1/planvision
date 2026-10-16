# Revisão por grupos

Protótipo isolado de revisão de detecções por grupo. Gere os dados com:

```bash
/home/aylons1/planvision/.venv/bin/python -I labs/group-review/prepare.py
cd labs/group-review
python3 -m http.server 8000
```

Abra `http://localhost:8000/`. As decisões ficam no localStorage do navegador; use “Desfazer” ou Ctrl+Z para voltar a última ação. Ao fechar a prancha, exporte o quantitativo em CSV ou JSON.
