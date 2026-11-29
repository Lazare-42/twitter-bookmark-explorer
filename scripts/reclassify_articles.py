#!/usr/bin/env python3
"""Re-classify bookmarks on the long text they point to: their X Article, or else
the longest article among the pages they link to (exporter/links.ts).

Usage: reclassify_articles.py prep  <run_dir>   # batches for articles not yet classified on their body
       reclassify_articles.py merge <run_dir>   # fold <run_dir>/cls/* back into enriched.json

At ingest time an article bookmark is classified on its title + preview only (or, for
bookmarks ingested before article support, on a bare t.co link). Once
exporter/articles.ts has stored the body in articles.json, this re-runs pass-1
classification on title + X's summary + the start of the body, and replaces
theme / summary / books. `article_cls` on the bookmark records which article it was
classified on (the X article id, or `link:<key>`), so each one is done once.
"""
import glob, json, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from links_lib import bookmark_links, link_key, load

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
DATA = os.path.dirname(ARTICLES)
links = load(os.path.join(DATA, 'links.json'), {})
threads = load(os.path.join(DATA, 'threads.json'), {})
MIN_LINK = 1500  # shorter linked pages don't say more than the tweet


def source(b):
    """(marker, label, title, summary, text) of the long text a bookmark points to."""
    a = (articles.get(b['id']) or {}).get('article')
    if a and a.get('text'):
        return a['id'], 'X Article', a['title'], a.get('summary') or '', a['text']
    best = None
    for u in bookmark_links(b, threads):
        m = links.get(link_key(u))
        if m and m.get('chars', 0) >= MIN_LINK and (not best or m['chars'] > best[1]['chars']):
            best = (link_key(u), m)
    if best:
        key, m = best
        body = load(os.path.join(DATA, 'links', f'{key}.json'), None)
        if body:
            return f'link:{key}', f"Linked article, {m.get('site') or ''}", m.get('title') or body.get('title') or '', m.get('description') or '', body['text']
    return None


def todo():
    for b in enriched:
        s = source(b)
        if s and b.get('article_cls') != s[0]:
            yield b, s


if mode == 'prep':
    os.makedirs(f'{run_dir}/batches', exist_ok=True)
    os.makedirs(f'{run_dir}/cls', exist_ok=True)
    items = []
    for b, (_, label, title, summary, body) in todo():
        text = '\n\n'.join(x for x in (
            b.get('text', '')[:400],
            f"[{label}] {title}",
            summary,
            body[:BODY_CHARS]) if x)
        items.append({'id': b['id'], 'author': b.get('screen_name'), 'text': text,
                      'images': [], 'links': b.get('links') or []})
    for n in range(0, len(items), BATCH):
        json.dump(items[n:n + BATCH], open(f'{run_dir}/batches/{n // BATCH:03d}.json', 'w'),
                  ensure_ascii=False)
    print(f'{len(items)} bookmarks to re-classify on their article')

elif mode == 'merge':
    cls = {}
    for f in sorted(glob.glob(f'{run_dir}/cls/*.json')):
        for x in json.load(open(f)):
            cls[x['id']] = x
    done = 0
    for b, (marker, *_rest) in list(todo()):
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
        b['article_cls'] = marker
        done += 1
    tmp = ENRICHED + '.tmp'
    json.dump(enriched, open(tmp, 'w'), ensure_ascii=False)
    os.replace(tmp, ENRICHED)
    print(f're-classified {done} bookmarks on their article')
