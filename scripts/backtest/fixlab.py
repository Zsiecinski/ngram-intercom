#!/usr/bin/env python3
"""Backtest page jobs: propose the next fix, or run one proposed fix on the practice chats.

Started by the web app (src/server/replay-routes.ts), one job at a time, only from a button press.
Runs inside the replay harness (BACKTEST_HARNESS) and uses its own code for model calls and setups.
Sandbox only: it reads the redacted pull and writes under the harness. Nothing goes to Intercom.

  fixlab.py suggest --base <baseline version>
  fixlab.py run --name <proposal> --base <baseline version>
"""
import argparse, datetime, glob, json, os, re, subprocess, sys

HARNESS = os.environ.get("BACKTEST_HARNESS") or os.getcwd()
sys.path.insert(0, HARNESS)
os.chdir(HARNESS)
os.umask(0o077)

BAD = ("avoidable_handoff", "weak", "wrong", "loop")
NAME = re.compile(r"^[a-z0-9][a-z0-9-]{2,40}$")
STATE = os.path.join(HARNESS, "jobs", "state.json")


def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")


def set_state(**changes):
    state = {}
    if os.path.exists(STATE):
        state = json.load(open(STATE))
    state.update(changes)
    os.makedirs(os.path.dirname(STATE), exist_ok=True)
    tmp = STATE + ".tmp"
    json.dump(state, open(tmp, "w"), indent=1)
    os.replace(tmp, STATE)


def scores(version):
    out = {}
    for path in sorted(glob.glob(os.path.join("results", version, "run*", "*.json"))):
        d = json.load(open(path))
        if "score" in d:
            out.setdefault(os.path.basename(os.path.dirname(path)), {})[d["id"]] = d
    return out


def closed(run):
    return sum(1 for d in run.values() if d["score"].get("intercom_resolved"))


def ask(replay, system, user):
    """One Sonnet call, no tools, plain text back."""
    args = [replay.CMD, "-p", "--model", "sonnet", "--output-format", "json", "--max-turns", "1", "--system-prompt", system,
            "--tools", "", "--strict-mcp-config", "--disable-slash-commands", "--safe-mode", "--no-session-persistence"]
    r = subprocess.run(args, input=user, capture_output=True, text=True, timeout=1200)
    if r.returncode:
        raise RuntimeError("the model call failed")
    d = json.loads(r.stdout)
    replay._usage(d, "sonnet")
    return str(d.get("result", ""))


clean = lambda v: str(v or "").replace("\u2014", ", ").strip()
PART = re.compile(r"^--- (GUIDANCE|ARTICLE) (.+?) ---[ \t]*$", re.M)


def review(replay, rows, live, prefix):
    """Step 1: go through every fixable chat and say which guidance was in play and where it went wrong."""
    system = (
        "You audit Hannah, a customer support AI agent for a Shopify size chart app. You get her guidance in full and replayed chats, "
        "each with a reviewer's note, whether it closed without a person (with no fix and with each fix tried), and the help articles she was shown. "
        "For every chat write exactly one line, and nothing else, in this layout:\n"
        "<chat id> | applied: <keys of the guidance items that should have shaped her replies, such as guidance:3, guidance:13> | "
        "wrong: <keys of the applied items she did not follow, or that steered her the wrong way, or none> | "
        "gap: <what the help articles shown did not cover that she needed, in a few words, or none> | "
        "cause: <the main reason the chat went the way it did, at most 20 plain words>\n"
        "Write no merchant names, shop names or quotes. Never use em dashes. Be strict: mark an item wrong only when the chat shows it."
    )
    user = "\n\n".join([
        "GUIDANCE ITEMS (key: title):\n" + "\n".join(f"guidance:{g['i']}: {g['title']}" for g in live),
        "CURRENT GUIDANCE IN FULL:\n" + prefix,
        f"CHATS ({len(rows)}):\n" + json.dumps(rows, ensure_ascii=False, indent=1),
    ])
    keys = {f"guidance:{g['i']}": g["title"] for g in live}
    ids = {r["id"] for r in rows}
    chats = {}
    for line in ask(replay, system, user).splitlines():
        cols = [c.strip() for c in line.split("|")]
        if len(cols) < 5 or cols[0] not in ids:
            continue
        get = lambda col, name: col.partition(":")[2].strip() if col.lower().startswith(name) else ""
        pick = lambda text: [k for k in re.findall(r"guidance:\d+", text) if k in keys]
        gap = clean(get(cols[3], "gap"))[:160]
        chats[cols[0]] = {"applied": pick(cols[1]), "wrong": pick(cols[2]), "gap": "" if gap.lower() in ("none", "none.") else gap, "cause": clean(get(cols[4], "cause"))[:200]}
    if len(chats) < len(rows) * 0.8:
        raise RuntimeError("the guidance review came back incomplete")
    bad = {r["id"] for r in rows if r["went_badly"]}
    table = []
    for k, title in keys.items():
        applied = [c for c, v in chats.items() if k in v["applied"] or k in v["wrong"]]
        wrong = [c for c, v in chats.items() if k in v["wrong"]]
        if applied:
            table.append({"key": k, "title": title, "applied": len(applied), "wrong": len(wrong), "wrong_and_went_badly": len([c for c in wrong if c in bad]),
                          "wrong_chats": wrong, "causes": [chats[c]["cause"] for c in wrong][:8]})
    table.sort(key=lambda t: (-t["wrong_and_went_badly"], -t["wrong"], -t["applied"]))
    out = {"at": now(), "chats_read": len(chats), "guidance": table, "gaps": [{"id": c, "gap": v["gap"]} for c, v in chats.items() if v["gap"]], "chats": chats}
    json.dump(out, open(os.path.join("results", "review.json"), "w"), ensure_ascii=False, indent=1)
    return out


def ground(replay, prop):
    """Rewrite a proposal's articles so every step comes from an existing help article or a real agent's fix. Unsupported steps are dropped and listed."""
    if not prop.get("articles"):
        return prop
    from retrieve import Index
    index = Index(os.path.join(replay.DATA, "articles.jsonl"))
    found = {}
    for a in prop["articles"]:
        for d in index.search(a["title"] + " " + a["text"][:800], k=6):
            found[d["title"]] = d
    keys = []
    for cid, c in sorted(replay.load_chats().items()):
        if c.get("set") == "A" and c.get("answer_key"):
            keys.append({"chat": cid, "what_settled_it": c["answer_key"][:900]})
    system = (
        "You check draft help articles for a Shopify size chart app against the only two sources allowed: the existing help articles given below, "
        "and notes on what real support agents did to settle real chats. Rewrite each draft so that every step, menu name, button, setting and fact is stated in one of those sources. "
        "After each step or fact put its source in square brackets, as [source: exact article title] or [source: agent fix in chat <id>]. "
        "If a step or fact in the draft is not supported by any source, leave it out of the article and list it under GAPS in a few plain words. Never guess and never fill a gap from general knowledge. "
        "Write no merchant names or shop names. Never use em dashes. Reply in exactly this layout and nothing else, with one ARTICLE block per draft:\n"
        "=== ARTICLE exact draft title ===\nthe rewritten article\n=== GAPS ===\n- one line per thing left out, or the single word none\n=== END ==="
    )
    user = "\n\n".join([
        "DRAFTS:\n" + "\n\n".join(f"### {a['title']}\n{a['text']}" for a in prop["articles"]),
        "EXISTING HELP ARTICLES:\n" + "\n\n".join(f"### {d['title']}\n{d['text'][:3500]}" for d in found.values()),
        "WHAT REAL AGENTS DID:\n" + json.dumps(keys, ensure_ascii=False, indent=1),
    ])
    text = ask(replay, system, user)
    body, _, tail = text.partition("=== GAPS ===")
    gaps = [clean(l.lstrip("-* ").strip())[:200] for l in tail.split("=== END ===")[0].splitlines() if l.strip() and l.strip().lower().strip("-* .") != "none"]
    got = {}
    cut = re.split(r"^=== ARTICLE (.+?) ===[ \t]*$", body, flags=re.M)
    for title, art in zip(cut[1::2], cut[2::2]):
        got[title.strip().lower()] = clean(art)
    kept = []
    for a in prop["articles"]:
        cited = got.get(a["title"].strip().lower(), "")
        plain = re.sub(r"[ \t]*\[source:[^\]]*\]", "", cited).strip()
        if len(plain) >= 200 and "[source:" in cited:
            kept.append({**a, "text": plain, "cited": cited})
        else:
            gaps.append(f"The article \"{a['title']}\" was dropped: too little of it was supported.")
    prop = {**prop, "articles": kept, "gaps": gaps, "grounded": True}
    if not kept and not prop.get("replace"):
        prop.update(testable=False, needs="Nothing in the help articles or in what agents did supports these steps, so someone who knows the app has to write them first.")
    return prop


def suggest(base, dry=False):
    import build_setup, replay

    G, _, _ = build_setup.load()
    live = [g for g in G if build_setup.guidance_applies(g)]
    _, prefix, _, _ = build_setup.build()
    topics = json.load(open(os.path.join(replay.DATA, "topics.json")))
    try:
        articles = [json.loads(l) for l in open(os.path.join(replay.DATA, "articles.jsonl"))]
    except OSError:
        articles = []
    by_title = {a["title"].strip().lower(): a for a in articles}

    base_runs = scores(base)
    base_closed = [closed(r) for r in base_runs.values()]
    gp = os.path.join("results", "groups.json")
    fix = json.load(open(gp)) if os.path.exists(gp) else {}
    fixable = lambda cid: fix.get(cid, {}).get("group", "fixable") == "fixable"
    was = lambda runs, cid: [bool(r[cid]["score"].get("intercom_resolved")) for r in runs.values() if cid in r]
    ids = sorted({cid for r in base_runs.values() for cid in r if fixable(cid)})
    # The log: for every tested fix, which fixable chats it clearly moved against both runs without a fix.
    tried, levers, with_fix = [], {}, {}
    for path in sorted(glob.glob(os.path.join("levers", "*.json"))):
        lv = json.load(open(path))
        key = os.path.basename(path)[:-5]
        levers[key] = lv
        version = build_setup.build(path)[0]
        runs = scores(version)
        row = {"name": key, "what_it_tried": lv.get("summary"), "rewrote": list((lv.get("replace") or {}).keys()) + [f"article: {a['title']}" for a in lv.get("articles") or []], "combines": lv.get("combines") or []}
        if runs:
            got = {cid: was(runs, cid) for cid in ids}
            with_fix[key] = got
            row["closed_without_a_person_of_fixable"] = sum(1 for v in got.values() if v and all(v))
            row["chats_it_newly_closed"] = [c for c in ids if got[c] and all(got[c]) and not any(was(base_runs, c))]
            row["chats_it_lost"] = [c for c in ids if got[c] and not any(got[c]) and all(was(base_runs, c))]
        else:
            row["result"] = "not run yet"
        tried.append(row)

    # Every fixable chat, from a run without a fix; "cases" are the ones that went badly in any such run.
    bad_ids = {cid for r in base_runs.values() for cid, d in r.items() if d["score"].get("label") in BAD and fixable(cid)}
    rows, shown = [], {}
    for cid in ids:
        d = next((r[cid] for r in base_runs.values() if cid in r and (cid not in bad_ids or r[cid]["score"].get("label") in BAD)), None)
        if not d:
            continue
        arts = sorted({t for step in d.get("log") or [] for t in step.get("articles") or []})
        if cid in bad_ids:
            for t in arts:
                shown[t] = shown.get(t, 0) + 1
        rows.append({"id": cid, "went_badly": cid in bad_ids, "closed_without_a_person": {"no fix": was(base_runs, cid), **{k: v[cid] for k, v in with_fix.items() if v.get(cid)}},
                     "topic": topics.get(cid, "other"), "result": d["score"].get("label"), "reviewer_note": d["score"].get("reason"), "articles_shown": arts[:8],
                     "chat": json.dumps(d.get("convo"), ensure_ascii=False)[:3500]})
    cases = [r for r in rows if r["went_badly"]][:40]
    top_articles = [by_title[t.strip().lower()] for t, _ in sorted(shown.items(), key=lambda kv: -kv[1]) if t.strip().lower() in by_title][:8]

    system = (
        "You improve Hannah, a customer support AI agent for a Shopify size chart app. She answers from written guidance and from help articles that are searched for each chat. "
        "You get her guidance in full, a review of every guidance item (how many chats it applied in, where it went wrong and why), gaps found in the help articles, "
        "the replayed chats that went badly with a reviewer's note on each, and a log of every fix already tested: which chats it newly closed and which it lost. "
        "Find the biggest opportunities. Think widely first: write TEN candidate fixes, each aimed at a different cause or a clearly different approach. The best five will be kept, ranked by likely impact. "
        "A fix may be any of these, and may have up to three parts, because changing too much at once makes the result impossible to read: "
        "a full rewrite of a guidance item into a clearer step by step procedure; a new help article or a full rewrite of an existing one, when the content Hannah was shown lacked what she needed (an article may only state steps and facts found in the existing help articles or in what real agents did in the chats; if you do not have the steps, do not make them up: say in the summary what is missing); "
        "a mix of guidance and articles; or a combo that merges tested fixes that newly closed different chats, so their gains may add up (propose a combo only when the log supports it). "
        "You may also propose a change that is not guidance or an article, such as a data lookup, if it is truly the bigger opportunity: mark it kind other and say what it would need. It cannot be tested yet. "
        "Rules: fix causes, not single chats; never switch anything off or remove a duty; no one line patches; do not repeat or lightly reword a fix already tested; "
        "Hannah cannot look up billing or charges; a merchant who asks for a person must still be passed on; articles must state only what the current guidance and articles already support, never invented menus, buttons or features; "
        "write no merchant names, shop names or quotes from chats; never use em dashes. "
        "For each fix, count honestly how many of the chats that went badly it would likely have turned around; do not inflate it, and a chat may count for more than one fix. "
        "Do not reply in JSON. Write each fix as a block in exactly this layout, with nothing before the first block or after the last:\n"
        "=== FIX ===\nname: 2 to 4 lowercase words joined by hyphens\ntitle: 2 to 4 plain words\nkind: guidance, article, mixed, combo or other\n"
        "likely_chats: a whole number\n"
        "combine: only for a combo, the exact names of the tested fixes joined by commas\n"
        "needs: only for kind other, one plain sentence on what would have to be built before it could be tested\n"
        "summary: 2 to 3 short sentences on one line, in plain English for a non technical reader, on what changes for the merchant\n"
        "why: one or two short plain sentences on one line, on what went wrong in the chats and what in the review or log points to this fix\n"
        "--- GUIDANCE guidance:13 ---\nthe complete new text of that guidance item\n"
        "--- ARTICLE exact title of the article ---\nthe complete text of the new or rewritten article\n=== END ===\n"
        "Use one part header per part and only the parts the fix needs. A combo whose fixes rewrote different items needs no parts: their tested texts are used as they are."
    )
    user_parts = lambda rv: "\n\n".join([
        "GUIDANCE ITEMS YOU MAY REWRITE (key: title):\n" + "\n".join(f"guidance:{g['i']}: {g['title']}" for g in live),
        "CURRENT GUIDANCE IN FULL:\n" + prefix,
        "REVIEW OF EACH GUIDANCE ITEM over all the fixable chats:\n" + json.dumps(rv.get("guidance", []), ensure_ascii=False, indent=1),
        "GAPS IN THE HELP ARTICLES SHOWN:\n" + json.dumps(rv.get("gaps", []), ensure_ascii=False, indent=1),
        f"WITHOUT ANY FIX, chats closed without a person out of 50, per run: {base_closed}",
        "LOG OF FIXES ALREADY TESTED:\n" + json.dumps(tried, ensure_ascii=False, indent=1),
        "ALL HELP ARTICLE TITLES:\n" + "\n".join(a["title"] for a in articles),
        "THE ARTICLES SHOWN MOST OFTEN IN THE CHATS THAT WENT BADLY, IN FULL:\n" + "\n\n".join(f"### {a['title']}\n{a['text'][:3000]}" for a in top_articles),
        "The chats below are only ones guidance or help content could fix. Billing questions that need account data, requests the product cannot do, and work only a person can do are left out.",
        f"CHATS THAT WENT BADLY ({len(cases)}):\n" + json.dumps(cases, ensure_ascii=False, indent=1),
    ])
    if dry:  # sizes only, no model call, no chat text
        print(json.dumps({"chats": len(rows), "cases": len(cases), "review_chars": len(json.dumps(rows)) + len(prefix), "suggest_chars": len(system) + len(user_parts({})), "items": len(live),
                          "articles": len(articles), "top_articles": len(top_articles), "tried": [t["name"] for t in tried], "base_closed": base_closed}))
        sys.exit(0)
    set_state(phase="reviewing")
    rv = review(replay, rows, live, prefix)
    set_state(phase="proposing")
    text = ask(replay, system, user_parts(rv))

    keys = {f"guidance:{g['i']}": g for g in live}
    taken = {os.path.basename(p)[:-5] for p in glob.glob("levers/*.json")}
    good = []
    for block in text.split("=== FIX ===")[1:]:
        block = block.split("=== END ===")[0]
        cut = PART.split(block)
        fx = {}
        for line in cut[0].strip().splitlines():
            k, sep, v = line.partition(":")
            if sep and k.strip() in ("name", "title", "kind", "likely_chats", "combine", "needs", "summary", "why"):
                fx[k.strip()] = v.strip()
        replace, arts, ok, clash = {}, {}, True, set()
        parts = sorted({p.strip() for p in fx.get("combine", "").split(",") if p.strip() and p.strip().lower() != "none"})
        if parts:
            if len(parts) < 2 or any(p not in with_fix for p in parts) or any(sorted(lv.get("combines") or []) == parts for lv in levers.values()):
                continue
            for p in parts:
                for k, v in (levers[p].get("replace") or {}).items():
                    if k in replace and replace[k] != v:
                        clash.add(k)
                    replace[k] = v
                for a in levers[p].get("articles") or []:
                    arts[a["title"].strip().lower()] = a
        for kind, head, body in zip(cut[1::3], cut[2::3], cut[3::3]):
            body = clean(body)
            if len(body) < 300:
                ok = False
            elif kind == "GUIDANCE":
                key = (re.findall(r"guidance:\d+", head) or [""])[0]
                replace[key] = body
                clash.discard(key)
            else:
                title = clean(head)[:120]
                old = by_title.get(title.lower())
                arts[title.lower()] = {"title": old["title"] if old else title, "text": body, "replaces": bool(old), "before": old["text"] if old else ""}
        testable = fx.get("kind", "").lower() != "other"
        if not ok or clash or any(k not in keys for k in replace) or len(replace) + len(arts) > (6 if parts else 3) or (testable and not replace and not arts):
            continue
        name = re.sub(r"[^a-z0-9]+", "-", fx.get("name", "").lower()).strip("-")[:36] or "fix"
        base_name, n = name, 2
        while name in taken or not NAME.match(name):
            name, n = f"{base_name}-{n}", n + 1
        taken.add(name)
        likely = max(0, min(len(cases), int(re.sub(r"[^0-9]", "", fx.get("likely_chats", "0")) or 0)))
        good.append({"name": name, "title": clean(fx.get("title")) or name.replace("-", " "), "summary": clean(fx.get("summary")), "why": clean(fx.get("why")),
                     "replace": replace if testable else {}, "articles": list(arts.values()) if testable else [], "combines": parts, "testable": testable, "needs": "" if testable else clean(fx.get("needs")),
                     "likely": likely, "cases_read": len(cases)})
    if not good:
        raise RuntimeError("no usable proposal came back")
    # A new batch replaces proposals that were never run.
    os.makedirs(os.path.join("proposals", "discarded"), exist_ok=True)
    for old in glob.glob(os.path.join("proposals", "*.json")):
        os.replace(old, os.path.join("proposals", "discarded", os.path.basename(old)))
    considered = len(good)
    good.sort(key=lambda g: -g["likely"])
    good = good[:5]
    set_state(phase="checking articles")
    good = [ground(replay, g) for g in good]
    stamp = now()
    for rank, g in enumerate(good, 1):
        json.dump({**g, "rank": rank, "of": len(good), "considered": considered, "proposed_at": stamp}, open(os.path.join("proposals", g["name"] + ".json"), "w"), ensure_ascii=False, indent=1)
    return {"name": good[0]["name"], "count": len(good)}


GROUPS = ("fixable", "billing", "product", "team", "unsettled")   # unsettled is set by hand after a close read, never by the sorter


def groups(ids=None):
    """Sort chats by what it would take to close them without a person. One model call, from the answer keys.
    With no ids: all practice chats, saved to results/groups.json. With ids: only those, returned and not saved."""
    import replay

    chats = {i: c for i, c in replay.load_chats().items() if (i in ids if ids is not None else c.get("set") == "A")}
    topics = json.load(open(os.path.join(replay.DATA, "topics.json")))
    rows = [{"id": i, "topic": topics.get(i, "other"), "answer_key": c.get("answer_key", "")[:1200]} for i, c in sorted(chats.items())]
    system = (
        "Each item is one real support chat for a Shopify size chart app, with its topic and an answer key saying what the merchant needed and what settled it. "
        "Hannah is the AI agent. She can only talk: she answers from help articles and guidance. Sort every chat into exactly one group. "
        '"fixable": better guidance or help content alone could let Hannah settle it (how-to, setup, placement, explaining how something works, including general pricing or plan questions answered by public information). '
        '"billing": about this merchant\'s own charges, invoices, plan, trial, refund or cancellation, where settling it needs their account data or a billing action. '
        '"product": the merchant wants something the product has no self-serve way to do, so the team must do it by hand (for example an export of their data, a bulk import or migration done for them, a setting only staff can change). '
        '"team": anything else only a person can settle (a bug, work inside the merchant\'s store or theme code, a judgment call). '
        'For "billing" also give "needs": "lookup" if seeing the merchant\'s charges or plan would have been enough for Hannah to answer, or "person" if a person had to act (refund, cancel, change a charge). For other groups set "needs" to "". '
        "Give a reason of at most 15 plain words with no names, shop names or quotes. Never use em dashes. "
        'Reply with one JSON object only: {"chats": [{"id": "...", "group": "...", "needs": "...", "reason": "..."}]} with every id exactly once.'
    )
    out = replay.call("sonnet", system, json.dumps(rows, ensure_ascii=False))
    got = {str(r.get("id")): r for r in out.get("chats", [])}
    missing = [i for i in chats if i not in got or got[i].get("group") not in GROUPS]
    if missing:
        raise RuntimeError(f"{len(missing)} chats came back unsorted")
    res = {i: {"group": got[i]["group"], "needs": got[i].get("needs") if got[i].get("needs") in ("lookup", "person") else "", "reason": str(got[i].get("reason", "")).replace("\u2014", ", ")[:160]} for i in chats}
    if ids is not None:
        return res
    json.dump(res, open(os.path.join("results", "groups.json"), "w"), ensure_ascii=False, indent=1)
    return {}


def run(name, base):
    if not NAME.match(name):
        raise RuntimeError("bad proposal name")
    src = os.path.join("proposals", name + ".json")
    lever = os.path.join("levers", name + ".json")
    if os.path.exists(src):
        os.replace(src, lever)
    if not os.path.exists(lever):
        raise RuntimeError("no such proposal")
    if json.load(open(lever)).get("testable") is False:
        os.replace(lever, src)
        raise RuntimeError("this idea cannot be tested yet")
    py = sys.executable

    def step(*args):
        r = subprocess.run([py, *args], capture_output=True, text=True)
        if r.returncode:
            raise RuntimeError(f"{args[0]} {args[1] if len(args) > 1 else ''} failed: {r.stderr[-300:]}")
        return r.stdout

    version = step("build_setup.py", "--lever", lever).split()[0]
    set_state(version=version)
    step("replay.py", "run", "--version", version, "--run", "1", "--parallel", "4")
    set_state(phase="scoring")
    step("replay.py", "score", "--version", version, "--run", "1", "--parallel", "4")
    for r in sorted(scores(base)):
        n = r.replace("run", "")
        step("stats.py", "compare", "--a", f"{base}:{n}", "--b", f"{version}:1", "--json", f"results/compare_{version}_vs_base{n}.json")
    return {"version": version}


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["suggest", "run", "groups", "ground"])
    ap.add_argument("--base")
    ap.add_argument("--name")
    ap.add_argument("--dry", action="store_true")
    a = ap.parse_args()
    try:
        if a.cmd == "groups":
            groups()
            print(json.dumps(__import__("collections").Counter(v["group"] + (":" + v["needs"] if v["needs"] else "") for v in json.load(open("results/groups.json")).values())))
            sys.exit(0)
        if a.cmd == "ground":  # recheck the articles of the proposals already waiting
            import replay
            for path in sorted(glob.glob(os.path.join("proposals", "*.json"))):
                prop = json.load(open(path))
                if prop.get("articles") and not prop.get("grounded"):
                    prop = ground(replay, prop)
                    json.dump(prop, open(path, "w"), ensure_ascii=False, indent=1)
                    print(os.path.basename(path), "articles kept", len(prop["articles"]), "left out", len(prop["gaps"]), "testable", prop.get("testable"))
            sys.exit(0)
        result = suggest(a.base, a.dry) if a.cmd == "suggest" else run(a.name, a.base)
        set_state(status="done", finished=now(), **result)
    except Exception as e:  # the page shows this line, so keep it short and free of chat text
        set_state(status="failed", finished=now(), error=str(e)[:300])
        sys.exit(1)
