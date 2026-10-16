#!/usr/bin/env python3
"""Prepara grupos de revisão humana a partir do resultado vector-match."""
import json
import re
import shutil
import unicodedata
from collections import defaultdict
from difflib import SequenceMatcher
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / 'labs/vector-match/out/PLANTA_EXEMPLO'
OUT = Path(__file__).resolve().parent / 'data'


def norm(s):
    s = unicodedata.normalize('NFKD', str(s)).encode('ascii', 'ignore').decode().lower()
    return re.sub(r'[^a-z0-9]+', ' ', s).strip()


def load_catalog():
    catalog = ROOT / 'data/catalog/it4-items.json'
    if catalog.exists():
        return json.loads(catalog.read_text())['items']
    session = ROOT / 'labs/annotate/sessions/PLANTA_EXEMPLO/session.json'
    obj = json.loads(session.read_text())
    return obj.get('catalog', obj).get('items', [])


def similarity(a, b):
    aa, bb = norm(a), norm(b)
    if not aa or not bb:
        return 0
    wa, wb = set(aa.split()), set(bb.split())
    token = len(wa & wb) / max(1, len(wa | wb))
    return max(SequenceMatcher(None, aa, bb).ratio(), token)


def main():
    detections = json.loads((SOURCE / 'detections.json').read_text())
    page = detections['pages'][0]
    legends = {x['legendId']: x for x in page.get('legend', [])}
    items = load_catalog()
    byid = {x['id']: x for x in items}
    other_signage = byid.get('sinalizacao_outro')
    fire_safety_categories = {
        'Extintores', 'Detecção e alarme', 'Hidrantes e mangotinhos',
        'Chuveiros automáticos', 'Sinalizações do projeto', 'Alarme',
        'Iluminação de emergência', 'Controle de fumaça',
        'Saídas de emergência',
    }
    groups = []

    def suggestions_for_text(text, limit=3):
        ranked = sorted(((similarity(text, x['name'] + ' ' + ' '.join(x.get('aliases', []))), x) for x in items), key=lambda y: (-y[0], y[1]['name']))
        return [{'itemId': x['id'], 'name': x['name'], 'category': x.get('category'), 'score': round(score, 3)} for score, x in ranked[:limit] if score > 0]

    def add(key, kind, title, members, suggestions, confidence='baixa'):
        groups.append({'id': key, 'tipo': kind, 'titulo': title, 'contagem': len(members), 'membros': [{'id': d['id'], 'bbox': d['bbox']} for d in members], 'confiancaSugestao': confidence, 'sugestoes': suggestions[:3]})

    buckets = defaultdict(list)
    for d in page.get('detections', []):
        if d.get('singleton'):
            buckets[('singleton', d['id'])].append(d)
        elif d.get('method') == 'red-text-code' and d.get('code'):
            buckets[('code', d['code'])].append(d)
        elif d.get('legendId'):
            buckets[('legend', d['legendId'])].append(d)
        elif d.get('clusterGroup'):
            buckets[('cluster', d['clusterGroup'])].append(d)
        else:
            buckets[('other', d['id'])].append(d)

    for (kind, key), members in buckets.items():
        if kind == 'legend':
            legend = legends.get(key, {})
            sugg = suggestions_for_text(legend.get('text', ''))
            exact = bool(sugg and similarity(legend.get('text', ''), byid[sugg[0]['itemId']]['name']) >= .72)
            title = f"{key} · {legend.get('text', 'Legenda')} ×{len(members)}"
            add(f'leg-{key}', 'legenda', title, members, sugg, 'alta' if exact else 'baixa')
        elif kind == 'code':
            code = key.upper()
            exact = [x for x in items if code == x['id'].upper() or code == x['name'].strip().upper() or code in [str(a).upper() for a in x.get('aliases', [])]]
            sugg = [{'itemId': x['id'], 'name': x['name'], 'category': x.get('category'), 'score': 1.0} for x in exact[:3]]
            confidence = 'alta' if exact else 'baixa'
            if not exact and other_signage:
                sugg = [{'itemId': other_signage['id'], 'name': other_signage['name'], 'category': other_signage.get('category'), 'score': 0.0}]
            add(f'cod-{code}', 'codigo', f'{code} ×{len(members)}', members, sugg, confidence)
        elif kind == 'cluster':
            d = members[0]
            rows = d.get('suggestions', [])
            sugg = []
            for row in rows:
                legend = legends.get(row.get('legendId'))
                if not legend: continue
                for suggestion in suggestions_for_text(legend.get('text', ''), 1):
                    if suggestion.get('category') not in fire_safety_categories:
                        continue
                    suggestion['score'] = min(suggestion['score'], row.get('score', 0))
                    if suggestion['itemId'] not in [x['itemId'] for x in sugg]: sugg.append(suggestion)
            sugg.sort(key=lambda x: -x['score'])
            add(f'cluster-{key}', 'cluster', f'{key} · grupo sem legenda ×{len(members)}', members, sugg, 'baixa')
        else:
            add(f'avulso-{key}', 'avulso', 'Itens isolados · 1 item', members, [], 'baixa')

    def group_order(group):
        high = group['confiancaSugestao'] == 'alta'
        if high:
            return (0, 0, group['id'])
        if group['tipo'] == 'legenda':
            return (1, 0, group['id'])
        if group['tipo'] == 'codigo':
            return (1, 1, group['id'])
        if group['tipo'] == 'cluster':
            return (1, 2, -group['contagem'], group['id'])
        if group['tipo'] == 'avulso':
            return (2, 0, group['id'])
        return (1, 3, group['id'])

    groups.sort(key=group_order)
    result = {'schema': 'planvision.group-review.v1', 'planta': 'PLANTA_EXEMPLO', 'page': {'width': page.get('imageWidth'), 'height': page.get('imageHeight'), 'image': 'PLANTA_EXEMPLO.png'}, 'catalogo': [{'id': x['id'], 'name': x['name'], 'category': x.get('category')} for x in items], 'grupos': groups}
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / 'PLANTA_EXEMPLO.json').write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
    shutil.copy2(SOURCE / 'page.png', OUT / 'PLANTA_EXEMPLO.png')
    print(f"{len(groups)} grupos; {sum(g['contagem'] for g in groups)} detecções; {sum(g['tipo'] == 'avulso' for g in groups)} avulso(s)")


if __name__ == '__main__':
    main()
