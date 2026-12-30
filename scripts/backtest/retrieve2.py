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


RERANK_SYSTEM = (
    "You rank help articles of the Kiwi Size Chart & Recommender Shopify app for a support conversation. The merchant may write in any language and may not use the app's terms; "
    "the articles are in English. Read the conversation, work out what the merchant needs NOW, then pick the articles most likely to hold the answer, best first. "
    "Prefer the article whose main subject is the thing the merchant asks about over articles that only touch it. Pick at most 7 and leave out ones that would not help. "
    'Reply with JSON on one line only: {"order": [3, 11, ...]} using the numbers in the list.'
)
POOL = 25   # how many fused candidates the second pass reads


class Queries(list):
    """The search queries, plus how to rank with them. mode comes from ARTICLE_RANK:
    "" = one fused list (the results-v3 search); "each" = every query also gets its own best articles shown;
    "rerank" = a model orders the best candidates; "rerank+each" = both, and the model cannot drop the first pass's
    best article or any query's best article."""
    mode = ""
    ctx = None


def queries(call, model, convo_text):
    """Up to three English search queries for the conversation so far. An empty list if the model call fails."""
    out = Queries()
    out.mode = os.environ.get("ARTICLE_RANK", "")
    out.ctx = (call, model, convo_text)
    try:
        got = call(model, QUERY_SYSTEM, "CONVERSATION SO FAR\n\n" + convo_text[-5000:])
        out.extend([str(q)[:200] for q in (got.get("queries") or []) if str(q).strip()][:3])
    except Exception:
        pass
    return out


def rerank(ctx, docs):
    """Second pass, the way Fin's search works: a model reads the conversation and the candidate articles and orders them.
    Returns positions into docs, best first. The fused order is kept for anything it does not name, and if the call fails."""
    call, model, convo_text = ctx
    listing = "\n".join(f"{n + 1}. {d['title']} :: {' '.join(d['text'][:260].split())}" for n, d in enumerate(docs))
    try:
        got = call(model, RERANK_SYSTEM, "CONVERSATION SO FAR\n\n" + convo_text[-4000:] + "\n\nARTICLES\n" + listing)
        picked = []
        for n in got.get("order") or []:
            n = int(n) - 1
            if 0 <= n < len(docs) and n not in picked: picked.append(n)
    except Exception:
        picked = []
    return picked + [n for n in range(len(docs)) if n not in picked]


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
        order = sorted(score, key=score.get, reverse=True)
        mode = getattr(queries, "mode", "") if qs else ""   # without queries the merchant has not said what they need
        per = []   # each query's own ranking (its meaning list and its keyword list fused)
        for j in range(len(qs)):
            sc = {}
            for r in (ranks[j], ranks[len(vecs) + j]):
                for pos, i in enumerate(r): sc[i] = sc.get(i, 0) + 1 / (K_FUSE + pos + 1)
            per.append(sorted(sc, key=sc.get, reverse=True))
        first = order[:1]   # the first pass's best article
        if "rerank" in mode:   # second pass: a model reads the chat and the best candidates
            pool = order[:POOL]
            for p in per:   # a query's best articles are always among the candidates
                pool += [i for i in p[:3] if i not in pool]
            order = [pool[n] for n in rerank(queries.ctx, [self.docs[i] for i in pool])] + [i for i in order if i not in pool]
        if "each" in mode:
            if "rerank" in mode:   # keep the model's order, but the first pass's best and each query's best are never left out of the k shown
                keep = first + [p[0] for p in per if p and p[0] not in first]
                top = order[:k]
                for i in keep:
                    if i not in top:
                        drop = next((x for x in reversed(top) if x not in keep), None)
                        if drop is not None: top[top.index(drop)] = i
                order = top + [i for i in order if i not in top]
            else:   # take turns: the fused list, then each query's own list, until k are picked
                lists, out, pos = [order] + per, [], 0
                while len(out) < k and pos < 40:
                    for l in lists:
                        if pos < len(l) and l[pos] not in out: out.append(l[pos])
                    pos += 1
                order = out + [i for i in order if i not in out]
        res = []
        for i in order[:k]:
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


def rankcheck():
    """Every ranking mode on the merchant's words only (check() also feeds Hannah's real replies to the query
    writer, and those can name the answer). Same queries for every mode, so only the ranking differs.
    Rank of the answer article among the 7 shown, at each merchant message. No replay."""
    import replay, concurrent.futures as cf
    MODES = ["", "each", "rerank", "rerank+each"]
    chats = replay.load_chats()
    idx = HybridIndex(os.path.join(replay.DATA, "articles.jsonl"))
    titles = {d["title"] for d in idx.docs}
    dig = [d for d in json.load(open(os.path.join("results", "dig.json"))) if d.get("article_with_answer") in titles]

    def one(d):
        turns = chats[d["id"]]["turns"]; want = d["article_with_answer"]
        said_all = [t["text"] for t in turns if t["role"] == "merchant"][:8]
        got = {m: [] for m in MODES}
        for n in range(1, len(said_all) + 1):
            said = said_all[:n]
            qs = queries(replay.call, replay.M_MERCHANT, "\n\n".join("MERCHANT: " + s[:900] for s in said))
            for m in MODES:
                qs.mode = m
                ts = [a["title"] for a in idx.search_convo(said, k=7, queries=qs)]
                got[m].append(ts.index(want) + 1 if want in ts else None)
        return {"id": d["id"], "language": chats[d["id"]].get("language"), "article": want[:60], **{m or "fused": v for m, v in got.items()}}
    with cf.ThreadPoolExecutor(4) as ex:
        rows = list(ex.map(one, dig))
    for row in rows: print(json.dumps(row, ensure_ascii=False), flush=True)
    for m in MODES:
        m = m or "fused"
        print(m, "| shown at some point:", sum(any(r[m]) for r in rows), "of", len(rows), "| shown at the first message:", sum(bool(r[m][0]) for r in rows),
              "| messages where it was shown:", sum(bool(x) for r in rows for x in r[m]), "of", sum(len(r[m]) for r in rows),
              "| chats shown at fewer messages than fused:", sum(sum(map(bool, r[m])) < sum(map(bool, r["fused"])) for r in rows))
    json.dump(rows, open(os.path.join("results", "rank_check.json"), "w"), ensure_ascii=False, indent=1)


if __name__ == "__main__":
    sys.path.insert(0, os.getcwd())
    {"patch": patch, "rankcheck": rankcheck}.get(sys.argv[1], check)()
