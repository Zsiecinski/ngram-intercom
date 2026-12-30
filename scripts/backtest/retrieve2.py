"""Article search for the replay that is closer to how Fin finds content: meaning as well as keywords, and the
merchant's latest message as well as the whole chat.

The old search (retrieve.py) is keyword-only over every merchant message joined together, top 5. That misses
articles worded differently from the merchant, and it gets stuck on the first topic when a chat moves on.
This one first has a cheap model write up to three short English search queries for what the merchant needs
now (merchants write in many languages, the articles are in English), then ranks by keywords and by meaning
for each query, plus meaning for the merchant's own latest words, and fuses the rankings.
Meaning comes from the site's local embedding model (embed_helper.mjs); that part never leaves the server.

In the harness this file sits next to retrieve.py. replay.py uses it when ARTICLE_SEARCH=hybrid.
Check it without a replay: python3 retrieve2.py check
"""
import hashlib, json, os, subprocess, sys, threading
from retrieve import Index

HERE = os.path.dirname(os.path.abspath(__file__))
CACHE = os.path.join(os.environ.get("BACKTEST_DATA", "."), "articles.vec.json")
CHUNK, MAX_CHUNKS, K_FUSE = 900, 6, 60


class Embedder:
    """One helper process, shared by the replay's threads."""
    def __init__(self):
        self.lock = threading.Lock(); self.p = None

    def embed(self, kind, texts):
        with self.lock:
            if self.p is None:
                self.p = subprocess.Popen(["node", os.path.join(HERE, "embed_helper.mjs")], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, cwd="/opt/ngram-intercom")
                assert self.p.stdout.readline().strip() == "ready"
            self.p.stdin.write(json.dumps({"p": kind, "t": texts}) + "\n"); self.p.stdin.flush()
            return json.loads(self.p.stdout.readline())


EMB = Embedder()


QUERY_SYSTEM = (
    "You write search queries for a help center of the Kiwi Size Chart & Recommender Shopify app. Read the support conversation so far and write up to 3 short search queries, "
    "in English whatever language the merchant writes in, for the help articles that would answer what the merchant needs NOW (their latest messages matter most; drop topics already settled). "
    "Use the app's own terms where they fit: size chart, recommender, placement, link or button text, float button, translations, unit conversion, layout, tabs, matching charts to products, plans. "
    'If the merchant has not said what they need yet, give an empty list. Reply with JSON on one line only: {"queries": ["...", "..."]}'
)


def queries(call, model, convo_text):
    """Up to three English search queries for the conversation so far. An empty list if the model call fails."""
    try:
        got = call(model, QUERY_SYSTEM, "CONVERSATION SO FAR\n\n" + convo_text[-5000:])
        return [str(q)[:200] for q in (got.get("queries") or []) if str(q).strip()][:3]
    except Exception:
        return []


def chunks(d):
    t = d["text"]
    parts = [t[i:i + CHUNK] for i in range(0, max(1, len(t)), CHUNK)][:MAX_CHUNKS]
    return [d["title"] + "\n" + p for p in parts]


def dot(a, b):
    return sum(x * y for x, y in zip(a, b))


class HybridIndex(Index):
    def __init__(self, path):
        super().__init__(path)
        cache = json.load(open(CACHE)) if os.path.exists(CACHE) else {}
        keys = [hashlib.sha1((d["title"] + "\n" + d["text"]).encode()).hexdigest() for d in self.docs]
        todo = [i for i, k in enumerate(keys) if k not in cache]
        for i in todo:   # embed new or changed articles once, then reuse
            cache[keys[i]] = EMB.embed("passage", chunks(self.docs[i]))
        if todo:
            tmp = CACHE + f".{os.getpid()}.tmp"
            json.dump(cache, open(tmp, "w")); os.replace(tmp, CACHE)
        self.vecs = [cache[k] for k in keys]

    def _keyword_rank(self, q):
        qs = __import__("retrieve").toks(q); out = []
        for i, c in enumerate(self.tf):
            s = sum(self.idf.get(t, 0) * c[t] * 2.2 / (c[t] + 1.2 * (.25 + .75 * self.len[i] / self.avg)) for t in qs if t in c)
            if s > 0: out.append((s, i))
        return [i for _, i in sorted(out, reverse=True)[:40]]

    def _meaning_rank(self, v):
        return [i for _, i in sorted(((max(dot(v, c) for c in cs), i) for i, cs in enumerate(self.vecs)), reverse=True)[:40]]

    def search_convo(self, merchant_msgs, k=5, before=None, queries=None):
        msgs = [m for m in merchant_msgs if m and m.strip()]
        if not msgs: return []
        last = msgs[-1]
        qs = [q for q in (queries or []) if q.strip()]
        texts = qs + [last[:1200]] + ([(msgs[0] + "\n" + last)[:1200]] if len(msgs) > 1 else [])
        vecs = EMB.embed("query", texts)
        ranks = [self._meaning_rank(v) for v in vecs] + [self._keyword_rank(q) for q in qs]
        if not qs: ranks += [self._keyword_rank(" ".join(msgs)), self._keyword_rank(last)]   # no query writer: fall back to the merchant's own words
        score = {}
        for r in ranks:
            for pos, i in enumerate(r): score[i] = score.get(i, 0) + 1 / (K_FUSE + pos + 1)
        res = []
        for i in sorted(score, key=score.get, reverse=True)[:k]:
            d = dict(self.docs[i]); d["edited_after_chat"] = bool(before and d.get("updated_at", 0) > before); res.append(d)
        return res

    def search(self, q, k=5, before=None):
        return self.search_convo([q], k, before)


def patch():
    p = os.path.join(os.environ["BACKTEST_HARNESS"], "replay.py")
    s = open(p).read()
    if "ARTICLE_SEARCH" in s:
        print("already patched"); return
    open(p + ".bak-search", "w").write(s)

    def sub(old, new):
        nonlocal s
        assert s.count(old) == 1, (old[:50], s.count(old))
        s = s.replace(old, new)
    sub('arts = index.search(" ".join(t for r, t in convo if r == "merchant"), k=5, before=c["created_at"]) if index else []',
        'arts = (index.search_convo([t for r, t in convo if r == "merchant"], k=ARTICLES_K, before=c["created_at"], queries=__import__("retrieve2").queries(call, M_MERCHANT, ctext)) if hasattr(index, "search_convo") else index.search(" ".join(t for r, t in convo if r == "merchant"), k=5, before=c["created_at"])) if index else []')
    sub('            index = Index(own if os.path.exists(own) else os.path.join(DATA, "articles.jsonl"))',
        '            if os.environ.get("ARTICLE_SEARCH") == "hybrid":   # meaning plus keywords, see retrieve2.py\n'
        '                from retrieve2 import HybridIndex as Index\n'
        '            index = Index(own if os.path.exists(own) else os.path.join(DATA, "articles.jsonl"))')
    sub("MAX_TURNS = 8", 'MAX_TURNS = 8\nARTICLES_K = int(os.environ.get("ARTICLES_K", "5"))')
    import ast; ast.parse(s)
    open(p, "w").write(s)
    print("patched")


def check():
    """For chats where a close read named the article that has the answer: was it shown, old search against new?"""
    import replay
    chats = replay.load_chats()
    path = os.path.join(replay.DATA, "articles.jsonl")
    old, new = Index(path), HybridIndex(path)
    titles = {d["title"] for d in old.docs}
    dig = [d for d in json.load(open(os.path.join("results", "dig.json"))) if d.get("article_with_answer") in titles]
    rows = []
    import concurrent.futures as cf

    def one(d):
        turns = chats[d["id"]]["turns"]; want = d["article_with_answer"]
        at = [n for n, t in enumerate(turns) if t["role"] == "merchant"][:8]   # each point where Hannah would answer
        best = {"old_top5": None, "new_top5": None, "new_top7": None}; first_q = []
        for n in at:
            said = [t["text"] for t in turns[:n + 1] if t["role"] == "merchant"]
            ctext = "\n\n".join(f"{t['role'].upper()}: {t['text'][:900]}" for t in turns[:n + 1] if t["role"] in ("merchant", "hannah"))
            qs = queries(replay.call, replay.M_MERCHANT, ctext); first_q = first_q or qs
            for name, got in (("old_top5", old.search(" ".join(said), k=5)), ("new_top7", new.search_convo(said, k=7, queries=qs))):
                ts = [a["title"] for a in got]
                for key, cut in ((name, len(ts)),) + ((("new_top5", 5),) if name == "new_top7" else ()):
                    if want in ts[:cut]:
                        r = ts.index(want) + 1; best[key] = r if best[key] is None else min(best[key], r)
        return {"id": d["id"], "missing": d["missing"], "settled_by": d.get("settled_by"), "language": chats[d["id"]].get("language"), "article": want[:60], "example_queries": first_q, **best}
    with cf.ThreadPoolExecutor(4) as ex:
        rows = list(ex.map(one, dig))
    for row in rows: print(json.dumps(row, ensure_ascii=False), flush=True)
    for name in ("old_top5", "new_top5", "new_top7"):
        print(name, "shown in", sum(r[name] is not None for r in rows), "of", len(rows), "| of the wrong_article chats:", sum(r[name] is not None for r in rows if r["missing"] == "wrong_article"), "of", sum(r["missing"] == "wrong_article" for r in rows))
    json.dump(rows, open(os.path.join("results", "search_check.json"), "w"), ensure_ascii=False, indent=1)


if __name__ == "__main__":
    sys.path.insert(0, os.getcwd())
    patch() if sys.argv[1] == "patch" else check()
