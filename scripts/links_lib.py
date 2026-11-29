"""Shared by fetch_links.sh and reclassify_articles.py: which URLs each bookmark links to."""
import hashlib, json, os


def link_key(url):
    return hashlib.sha1(url.encode()).hexdigest()[:16]


def bookmark_links(b, threads):
    """The bookmark's own links, then the links in the rest of its author thread."""
    urls = list(b.get('links') or [])
    for p in ((threads.get(b['id']) or {}).get('thread') or []):
        urls += p.get('links') or []
    seen, out = set(), []
    for u in urls:
        if u not in seen:
            seen.add(u)
            out.append(u)
    return out


def load(path, default):
    return json.load(open(path)) if os.path.exists(path) else default
