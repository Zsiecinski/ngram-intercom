"""Read chats that stand-in Hannah never solved: what settled each in real life, and what she was missing.

Diagnosis only, no replay. One Sonnet call per chat. Run from the harness folder:
  python3 dig.py <version> <ids.json> <runs> [results root]
Writes results/dig.json and prints model-written summaries only (no message text).
"""
import collections, concurrent.futures as cf, json, os, sys

SYSTEM = (
    "You diagnose one support chat for the Kiwi Size Chart & Recommender Shopify app. The AI agent Hannah was replayed on it several times with a stand-in merchant and never solved it. "
    "You get: the real chat (merchant, hannah and teammate turns), a short answer key of what settled it in real life, the skill and lookups the replay had, each replay transcript with the help articles Hannah was shown, "
    "and the help articles that best match the answer key.\n"
    "Work out what settled it in real life (the reply or action that did it, and who did it), compare that with what Hannah said in the replays, and name the ONE main thing she was missing, from this list only:\n"
    "fact_not_in_articles: a fact or step that settled it is in no article she was shown and none of the best matching articles.\n"
    "wrong_article: an article that has the answer exists (it is among the best matches) but she was not shown it or was shown the wrong ones.\n"
    "store_data: she needed to see the merchant's store, theme, page or app setup and could not.\n"
    "account_data: she needed billing, plan or account data she could not see.\n"
    "skill: a skill should have guided her and was not in force, or the skill in force sent her to a handoff or down the wrong path.\n"
    "behaviour: she had the content and data needed, but stalled, repeated herself, asked instead of answering, or gave up.\n"
    "person_work: it was settled by work only a person can do (editing the theme or store, a change on the account, a custom build).\n"
    "not_settled: it was never settled in real life either, so there is no known answer.\n"
    "other.\n"
    "Judge fact_not_in_articles and wrong_article only from the articles given. Do not invent facts.\n"
    'Reply with JSON on one line only: {"settled_by": "hannah|teammate|merchant|nobody", "what_settled_it": "<at most 22 plain words>", "missing": "<one of the list>", "second": "<one of the list or none>", '
    '"detail": "<what exactly she lacked, at most 28 plain words>", "article_with_answer": "<exact title from the best matching articles, or none>", "confidence": "high|medium|low"}\n'
    "No names of people, no shop names, no web addresses, no quotes from the chat. Never use the long dash."
)


def main(version, ids_path, runs, root="results"):
    import replay
    from retrieve import Index
    chats = replay.load_chats()
    index = Index(os.path.join(replay.DATA, "articles.jsonl"))
    topics = json.load(open(os.path.join(replay.DATA, "topics.json")))
    ids = [str(i) for i in json.load(open(ids_path))]

    def one(i):
        c = chats[i]
        key = c.get("answer_key") or ""
        plays = []
        for r in range(1, runs + 1):
            g = json.load(open(os.path.join(root, version, f"run{r}", f"{i}.json")))
            plays.append({"run": r, "ended": g.get("end"), "label": g["score"].get("label"), "reviewer_note": g["score"].get("reason"),
                          "articles_shown": sorted({t for step in g.get("log") or [] for t in step.get("articles") or []}),
                          "transcript": [f"{role.upper()}: {text[:900]}" for role, text in g["convo"]]})
        best = [{"title": a["title"], "text": a["text"][:1800]} for a in index.search(key or c["turns"][0]["text"], k=5)]
        user = json.dumps({"topic": topics.get(i, "other"), "skill_in_force_in_replay": (c.get("skills_loaded") or ["none"])[0], "lookups_in_replay": replay.lookups_text(i, "")[:1500],
                           "real_chat": [f"{t['role'].upper()}: {t['text'][:1200]}" for t in c["turns"]], "answer_key": key, "replays": plays, "best_matching_articles": best}, ensure_ascii=False)
        try:
            d = replay.call(replay.M_SCORE, SYSTEM, user)
        except Exception as e:   # keep going; a failed read is reported, not guessed
            d = {"missing": "read_failed", "detail": str(e)[:80]}
        d.update({"id": i, "topic": topics.get(i, "other"), "skill": (c.get("skills_loaded") or ["none"])[0], "real_closed": bool(c["metrics"].get("intercom_resolved")),
                  "teammate_replied": bool(c["metrics"].get("teammate_replied")), "closed_in_runs": sum(p["ended"] != "handed_off" and p["label"] != "diverged" for p in plays)})
        return d
    with cf.ThreadPoolExecutor(4) as ex:
        out = list(ex.map(one, ids))
    path = os.path.join("results", "dig.json")   # keep earlier reads of other chats
    old = [d for d in (json.load(open(path)) if os.path.exists(path) else []) if d.get("id") not in ids]
    json.dump(old + out, open(path, "w"), ensure_ascii=False, indent=1)
    print(collections.Counter(d.get("missing") for d in out).most_common())
    for d in sorted(out, key=lambda d: str(d.get("missing"))):
        print(json.dumps({k: d.get(k) for k in ("id", "missing", "second", "settled_by", "what_settled_it", "detail", "article_with_answer", "confidence", "topic", "skill", "real_closed", "teammate_replied")}, ensure_ascii=False))


if __name__ == "__main__":
    sys.path.insert(0, os.getcwd())
    main(sys.argv[1], sys.argv[2], int(sys.argv[3]), sys.argv[4] if len(sys.argv) > 4 else "results")
