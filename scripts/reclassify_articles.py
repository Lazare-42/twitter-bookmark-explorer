#!/usr/bin/env python3
"""Re-classify bookmarks whose X Article body has been fetched.

Usage: reclassify_articles.py prep  <run_dir>   # batches for articles not yet classified on their body
       reclassify_articles.py merge <run_dir>   # fold <run_dir>/cls/* back into enriched.json

At ingest time an article bookmark is classified on its title + preview only (or, for
bookmarks ingested before article support, on a bare t.co link). Once
exporter/articles.ts has stored the body in articles.json, this re-runs pass-1
classification on title + X's summary + the start of the body, and replaces
theme / summary / books. `article_cls` on the bookmark records which article it was
classified on, so each one is done once.
"""
import glob, json, os, sys

ENRICHED = os.environ.get('ENRICHED_PATH', 'frontend/data/enriched.json')
ARTICLES = os.environ.get('ARTICLES_PATH',
                          os.path.join(os.path.dirname(ENRICHED), 'articles.json'))
VALID = {'ai', 'dev', 'investing', 'business', 'geopolitics', 'france', 'health',
         'culture', 'humor', 'career', 'travel', 'science', 'books', 'other'}
BODY_CHARS = 6000
BATCH = 6

mode, run_dir = sys.argv[1], sys.argv[2]
enriched = json.load(open(ENRICHED))
articles = json.load(open(ARTICLES)) if os.path.exists(ARTICLES) else {}


def todo():
    for b in enriched:
        a = (articles.get(b['id']) or {}).get('article')
        if a and a.get('text') and b.get('article_cls') != a['id']:
            yield b, a


if mode == 'prep':
    os.makedirs(f'{run_dir}/batches', exist_ok=True)
    os.makedirs(f'{run_dir}/cls', exist_ok=True)
    items = []
    for b, a in todo():
        text = '\n\n'.join(x for x in (
            b.get('text', '')[:400],
            f"[X Article] {a['title']}",
            a.get('summary') or '',
            a['text'][:BODY_CHARS]) if x)
        items.append({'id': b['id'], 'author': b.get('screen_name'), 'text': text,
                      'images': [], 'links': b.get('links') or []})
    for n in range(0, len(items), BATCH):
        json.dump(items[n:n + BATCH], open(f'{run_dir}/batches/{n // BATCH:03d}.json', 'w'),
                  ensure_ascii=False)
    print(f'{len(items)} articles to re-classify')

elif mode == 'merge':
    cls = {}
    for f in sorted(glob.glob(f'{run_dir}/cls/*.json')):
        for x in json.load(open(f)):
            cls[x['id']] = x
    done = 0
    for b, a in list(todo()):
        c = cls.get(b['id'])
        if not c:
            continue  # batch failed — retried next run
        books = [bk for bk in (c.get('books') or []) if isinstance(bk, dict) and bk.get('title')]
        b['theme'] = c.get('theme') if c.get('theme') in VALID else b.get('theme', 'other')
        b['summary'] = c.get('summary') or b.get('summary', '')
        if books:
            b['books'] = books
        b['is_book'] = bool(c.get('is_book')) or bool(b.get('books'))
        if c.get('book_link'):
            b['book_link'] = c['book_link']
        b['article_cls'] = a['id']
        done += 1
    tmp = ENRICHED + '.tmp'
    json.dump(enriched, open(tmp, 'w'), ensure_ascii=False)
    os.replace(tmp, ENRICHED)
    print(f're-classified {done} article bookmarks')
