#!/usr/bin/env python3
"""A sharper replay test: the stand-in merchant can answer Hannah's questions from a sheet of situation facts
instead of ending the replay, and the no-fix setup is played several times to measure the wobble.

One-time on the server: python3 sharpen.py patch   (as root: patches the harness replay.py, keeps a backup)
Then as the service user, from the harness: python3 sharpen.py run <version> <runs> [ids.json]
Results go to results-v2/ so the page and the earlier results are untouched.
"""
import json, os, subprocess, sys

HERE = os.path.dirname(os.path.abspath(__file__))
# results-v2: sharper stand-in merchant, old keyword article search. results-v3: the same with the closer article search (retrieve2.py).
SEARCH = os.environ.get("ARTICLE_SEARCH", "")
RERANK = bool(os.environ.get("ARTICLE_RANK"))   # a ranking mode of retrieve2.py other than the first one; its runs get their own folder
OUT = os.environ.get("SHARP_OUT") or (("results-v4" if RERANK else "results-v3") if SEARCH == "hybrid" else "results-v2")
FACTS_PROMPT = (
    "You read one real support chat for a Shopify size chart app (merchant, the AI agent Hannah, sometimes a teammate). "
    "Write SITUATION FACTS: short lines stating what was true of the merchant's own store and setup during this chat, that the merchant knew or would have seen if asked to look. "
    "Include: what they wanted, where and what they see on their store or in the app, their theme, the state of any setting, toggle, chart or page that the chat shows (also when a teammate was the one who found it), what a screenshot they sent showed, and what they had already tried. "
    "State each as the thing as it was before it was fixed, for example 'The app embed is switched off in the theme editor'. "
    "Do NOT include the fix, any instruction, what anyone changed to solve it, or how it ended. Do not guess: leave out anything the chat does not show. "
    "No person names, shop names, emails or links. At most 12 lines, each starting with '- '. Never use em dashes."
)


def patch():
    p = os.path.join(os.environ["BACKTEST_HARNESS"], "replay.py")
    s = open(p).read()
    if "BACKTEST_RESULTS" in s:
        print("already patched"); return
    open(p + ".bak-sharper", "w").write(s)
    a = 'os.path.join(HERE, "results", version, f"run{run}"'
    assert s.count(a) == 2, s.count(a)
    s = s.replace(a, 'os.path.join(HERE, os.environ.get("BACKTEST_RESULTS", "results"), version, f"run{run}"')
    b = 'merchant_sys = P("merchant.md")'
    assert s.count(b) == 1
    s = s.replace(b, 'merchant_sys = P(os.environ.get("MERCHANT_PROMPT", "merchant.md"))\n'
                     '    fp = os.path.join(DATA, "facts", f"{c[\'id\']}.txt")\n'
                     '    facts = ("SITUATION FACTS\\n" + open(fp).read() + "\\n\\n") if os.environ.get("MERCHANT_PROMPT") and os.path.exists(fp) else ""')
    c = 'f"REAL MESSAGES\\n{reals}\\n\\nANSWER KEY'
    assert s.count(c) == 1
    s = s.replace(c, 'facts + f"REAL MESSAGES\\n{reals}\\n\\nANSWER KEY')
    open(p, "w").write(s)
    import ast; ast.parse(s)
    print("patched")


def facts(ids):
    sys.path.insert(0, HERE)
    import fixlab, replay
    import concurrent.futures as cf
    chats = replay.load_chats()
    os.makedirs(os.path.join(replay.DATA, "facts"), exist_ok=True)

    def one(i):
        p = os.path.join(replay.DATA, "facts", f"{i}.txt")
        if os.path.exists(p):
            return
        c = chats[i]
        text = "\n\n".join(f"{t['role'].upper()}: {t['text']}" for t in c["turns"])
        out = fixlab.clean(fixlab.ask(replay, FACTS_PROMPT, text))
        lines = [l for l in out.splitlines() if l.strip().startswith("- ")][:12]
        open(p, "w").write("\n".join(lines) or "- nothing known")
    with cf.ThreadPoolExecutor(4) as ex:
        list(ex.map(one, ids))


def run(version, runs, ids_path):
    ids = [str(i) for i in json.load(open(ids_path))]
    facts(ids)
    env = dict(os.environ, BACKTEST_RESULTS=OUT, MERCHANT_PROMPT="merchant2.md")
    if SEARCH == "hybrid": env.setdefault("ARTICLES_K", "7")
    for r in range(1, runs + 1):
        for cmd in ("run", "score"):
            out = subprocess.run([sys.executable, "replay.py", cmd, "--version", version, "--run", str(r), "--ids", ids_path, "--parallel", "4"], capture_output=True, text=True, env=env)
            print(cmd, r, out.stdout.strip()[-200:], out.stderr.strip()[-200:], flush=True)
    print(json.dumps(tally(version, ids)), flush=True)


def tally(version, ids, root=OUT):
    import collections
    res = {}
    for r in sorted(os.listdir(os.path.join(root, version))):
        got = [json.load(open(os.path.join(root, version, r, f"{i}.json"))) for i in ids if os.path.exists(os.path.join(root, version, r, f"{i}.json"))]
        got = [g for g in got if "score" in g]
        res[r] = {"n": len(got), "closed": sum(bool(g["score"].get("intercom_resolved")) for g in got), "solved": sum(g["score"].get("label") == "resolved" for g in got),
                  "ends": dict(collections.Counter(g.get("end") for g in got)), "labels": dict(collections.Counter(g["score"].get("label") for g in got)),
                  "turns": sum(len(g["convo"]) for g in got)}
    return res


if __name__ == "__main__":
    if sys.argv[1] == "patch":
        patch()
    elif sys.argv[1] == "tally":
        print(json.dumps(tally(sys.argv[2], [str(i) for i in json.load(open(sys.argv[3]))], sys.argv[4] if len(sys.argv) > 4 else OUT), indent=1))
    else:
        run(sys.argv[2], int(sys.argv[3]), sys.argv[4])
