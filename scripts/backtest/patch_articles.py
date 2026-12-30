#!/usr/bin/env python3
"""One-time patch for the replay kit so a fix can add or rewrite help articles.

A lever may carry "articles": [{"title", "text"}]. build_setup.py then writes the setup's own
articles.jsonl (the real articles with these swapped in or added) and replay.py searches that file.
Setups without articles keep the same version code as before. Run from the harness folder.
"""
import io, shutil


def patch(path, pairs):
    s = io.open(path, encoding="utf8").read()
    if "lever articles" in s:
        return print(path, "already patched")
    for old, new in pairs:
        assert s.count(old) == 1, (path, old[:60])
        s = s.replace(old, new)
    shutil.copy(path, path + ".bak-articles")
    io.open(path, "w", encoding="utf8").write(s)
    print(path, "patched")


patch("build_setup.py", [
    ('    man["version"] = version\n',
     '    arts = lv.get("articles") or []  # lever articles: part of the version only when present\n'
     '    if arts:\n'
     '        man["articles"] = {a["title"]: h(a["text"]) for a in arts}\n'
     '        version = h(prefix + json.dumps(man["skills"], sort_keys=True) + json.dumps(man["articles"], sort_keys=True))\n'
     '    man["version"] = version\n'),
    ('    json.dump(man, open(os.path.join(d, "manifest.json"), "w"), indent=1)\n',
     '    json.dump(man, open(os.path.join(d, "manifest.json"), "w"), indent=1)\n'
     '    lv = json.load(open(a.lever)) if a.lever else {}\n'
     '    if lv.get("articles"):\n'
     '        data = os.environ.get("BACKTEST_DATA", os.path.join(HERE, "..", "backtest", "kiwi-2026-12"))\n'
     '        new = {x["title"].strip().lower(): x for x in lv["articles"]}\n'
     '        rows = [json.loads(l) for l in open(os.path.join(data, "articles.jsonl"))]\n'
     '        rows = [r for r in rows if r["title"].strip().lower() not in new]\n'
     '        rows += [{"id": "lever-" + h(x["title"]), "title": x["title"], "text": x["text"], "updated_at": 0, "url": ""} for x in new.values()]\n'
     '        with open(os.path.join(d, "articles.jsonl"), "w") as f:\n'
     '            for r in rows: f.write(json.dumps(r, ensure_ascii=False) + "\\n")\n'),
])
patch("replay.py", [
    ('index = Index(os.path.join(DATA, "articles.jsonl"))',
     'own = os.path.join(HERE, "setups", a.version, "articles.jsonl")  # lever articles\n'
     '            index = Index(own if os.path.exists(own) else os.path.join(DATA, "articles.jsonl"))'),
])
