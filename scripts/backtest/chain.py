#!/usr/bin/env python3
"""Top up the practice set with fixable chats from the held-back set, then test the waiting proposals one after
another, keeping (stacking) each one that beats the run-to-run wobble. Sandbox only: nothing is written to Intercom.

python3 chain.py            (both stages; safe to start again, finished work is kept)
Run it from the harness as the service user with a clean environment, like fixlab.py.
"""
import json, os, random, re, subprocess, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import fixlab  # noqa: E402  (also moves into the harness folder)
import replay  # noqa: E402

WANT = 20
SEED = 20261230
SKIP_TOPICS = ("pricing_billing", "refund_cancel", "export")   # almost never fixable by guidance
LIMIT = 18_000_000                                              # tokens; stop and say so past this
LINK = re.compile(r"/products/")
TOPUP = os.path.join("results", "topup.json")
CHAIN = os.path.join("results", "chain.json")
COMPACT = os.path.join(replay.DATA, "compact.jsonl")
USAGE = os.path.join("results", "usage.jsonl")


def usage_lines():
    return sum(1 for _ in open(USAGE)) if os.path.exists(USAGE) else 0


def tokens_since(line):
    n = 0
    for i, l in enumerate(open(USAGE)):
        if i >= line:
            r = json.loads(l)
            n += sum(int(r.get(k, 0) or 0) for k in ("in", "cw", "cr", "out"))
    return n


def step(*args):
    r = subprocess.run([sys.executable, *args], capture_output=True, text=True)
    if r.returncode:
        raise RuntimeError(f"{args[0]} {args[1] if len(args) > 1 else ''} failed: {r.stderr[-300:]}")
    if " errors 0" not in r.stdout and args[0] == "replay.py":
        raise RuntimeError(f"replay.py {args[1]} had errors: {r.stdout[-200:]}")
    return r.stdout


def save(path, obj):
    tmp = path + ".tmp"
    json.dump(obj, open(tmp, "w"), ensure_ascii=False, indent=1)
    os.replace(tmp, path)


def topup(base):
    if os.path.exists(TOPUP):
        return json.load(open(TOPUP))
    rows = [json.loads(l) for l in open(COMPACT)]
    topics = json.load(open(os.path.join(replay.DATA, "topics.json")))
    gp = os.path.join("results", "groups.json")
    groups = json.load(open(gp))
    closed_real = lambda r: bool((r.get("metrics") or {}).get("intercom_resolved"))
    held = [r for r in rows if r.get("set") == "B"]
    by = {str(r["id"]): r for r in rows}
    pool = [str(r["id"]) for r in held
            if topics.get(str(r["id"]), "other") not in SKIP_TOPICS
            and not any(LINK.search(t["text"]) for t in r["turns"] if t["role"] == "merchant")]
    pool.sort()
    random.Random(SEED).shuffle(pool)
    # Keep the mix of the first fixable chats: the same share that Hannah did not close in real life.
    # Without this the pick is all chats she already closed, which leave a fix nothing to show.
    first = [by[i] for i, g in groups.items() if g["group"] == "fixable" and i in by and by[i].get("set") == "A"]
    want_open = round(WANT * sum(1 for r in first if not closed_real(r)) / max(1, len(first)))
    cache_path = os.path.join("jobs", "read_groups.json")
    read = json.load(open(cache_path)) if os.path.exists(cache_path) else {}

    def fixable(ids, want):
        got, at = [], 0
        while len(got) < want and at < len(ids):
            batch = [i for i in ids[at:at + 16]]
            at += len(batch)
            new = [i for i in batch if i not in read]
            if new:
                fixlab.set_state(phase=f"sorting held-back chats ({len(read) + len(new)} read)")
                save(os.path.join("jobs", "ids.json"), new)
                step("replay.py", "answer-key", "--version", "x", "--ids", "jobs/ids.json", "--parallel", "4")
                read.update(fixlab.groups(set(new)))
                save(cache_path, read)
            got = [i for i in ids[:at] if read.get(i, {}).get("group") == "fixable"][:want]
        return got

    opened = fixable([i for i in pool if not closed_real(by[i])], want_open)
    closed = fixable([i for i in pool if closed_real(by[i])], WANT - len(opened))
    chosen = opened + closed
    if len(chosen) < WANT:
        raise RuntimeError(f"only {len(chosen)} fixable chats found in the held-back set")
    # move them into the practice set
    if not os.path.exists(COMPACT + ".bak-topup"):
        open(COMPACT + ".bak-topup", "w").write(open(COMPACT).read())
    pick = set(chosen)
    with open(COMPACT + ".tmp", "w") as f:
        for r in rows:
            if str(r["id"]) in pick:
                r["set"] = "A"
                r["topup"] = True
            f.write(json.dumps(r, ensure_ascii=False) + "\n")
    os.replace(COMPACT + ".tmp", COMPACT)
    groups.update({i: read[i] for i in chosen})
    save(gp, groups)
    # results left by an earlier pick for chats that are not practice chats: set them aside, do not delete
    keep = {str(r["id"]) for r in rows if r.get("set") == "A"}
    for folder in (os.path.join("results", base, "run1"), os.path.join("results", base, "run2"), os.path.join("results", "original")):
        for f in os.listdir(folder) if os.path.isdir(folder) else []:
            if f.endswith(".json") and f[:-5] not in keep:
                away = os.path.join("results", "unused-topup", os.path.relpath(folder, "results"))
                os.makedirs(away, exist_ok=True)
                os.replace(os.path.join(folder, f), os.path.join(away, f))
    for i in chosen:   # the same saved lookups the first 50 have (none of these sent a product link)
        a = by[i].get("contact_attrs") or {}
        out = os.path.join(replay.DATA, "lookups", f"{i}.json")
        if not os.path.exists(out):
            save(out, {"Shopify Theme and Version": {"result": {k: v for k, v in a.items() if "theme" in k.lower()}},
                       "ST Data Tower": {"missing": True, "why": "not wired"}})
    info = {"ids": chosen, "added": fixlab.now(), "held_before": len(held), "pool": len(pool), "read": len(read),
            "not_closed_in_real_life": len(opened), "wanted_not_closed": want_open,
            "read_groups": {g: sum(1 for v in read.values() if v["group"] == g) for g in fixlab.GROUPS},
            "topics": {t: sum(1 for i in chosen if topics.get(i, "other") == t) for t in sorted({topics.get(i, "other") for i in chosen})}}
    save(os.path.join("jobs", "ids.json"), chosen)
    fixlab.set_state(phase="playing the new chats without a fix")
    step("replay.py", "score-original", "--version", "x", "--ids", "jobs/ids.json", "--parallel", "4")
    for n in ("1", "2"):
        step("replay.py", "run", "--version", base, "--run", n, "--ids", "jobs/ids.json", "--parallel", "4")
        step("replay.py", "score", "--version", base, "--run", n, "--ids", "jobs/ids.json", "--parallel", "4")
    save(TOPUP, info)
    return info


def tally(version, run, ids):
    got = fixlab.scores(version).get(f"run{run}", {})
    have = [got[i]["score"] for i in ids if i in got]
    return {"n": len(have), "closed": sum(1 for s in have if s.get("intercom_resolved")), "solved": sum(1 for s in have if s.get("label") == "resolved")}


def chain(base, start_line):
    groups = json.load(open(os.path.join("results", "groups.json")))
    chats = replay.load_chats()
    ids = sorted(i for i, g in groups.items() if g["group"] == "fixable" and chats.get(i, {}).get("set") == "A")
    save(os.path.join("jobs", "fixable_ids.json"), ids)
    b1, b2 = tally(base, 1, ids), tally(base, 2, ids)
    if b1["n"] != len(ids) or b2["n"] != len(ids):
        raise RuntimeError("the baseline is missing some practice chats")
    wobble = max(1, abs(b1["closed"] - b2["closed"]))
    solved_wobble = max(1, abs(b1["solved"] - b2["solved"]))
    log = json.load(open(CHAIN)) if os.path.exists(CHAIN) else {"steps": []}
    log.update(base=base, chats=len(ids), baseline=[b1, b2], wobble=wobble, solved_wobble=solved_wobble)
    done = {s["proposal"] for s in log["steps"]}
    props = sorted((json.load(open(os.path.join("proposals", f))) for f in os.listdir("proposals") if f.endswith(".json")), key=lambda p: p.get("rank", 99))
    kept = [s for s in log["steps"] if s["kept"]]
    stack = {"replace": {}, "articles": [], "names": []}
    for s in kept:
        lv = json.load(open(os.path.join("levers", s["lever"] + ".json")))
        stack = {"replace": dict(lv.get("replace") or {}), "articles": list(lv.get("articles") or []), "names": s["stack"] + [s["proposal"]]}
    # Main score: chats actually solved. Closed without a person is the second number and only has to hold.
    ref = {"closed": min(b1["closed"], b2["closed"]), "solved": max(b1["solved"], b2["solved"]), "what": "the better run without a fix"}
    if kept:
        ref = {"closed": kept[-1]["closed"], "solved": kept[-1]["solved"], "what": kept[-1]["lever"]}
    for p in props:
        if p["name"] in done:
            continue
        if p.get("testable") is False:
            log["steps"].append({"proposal": p["name"], "title": p.get("title", ""), "skipped": True, "kept": False, "reason": "cannot be tested yet: " + str(p.get("needs", ""))[:200]})
            save(CHAIN, log)
            continue
        clash = sorted(set(p.get("replace") or {}) & set(stack["replace"]))
        if clash:
            log["steps"].append({"proposal": p["name"], "title": p.get("title", ""), "skipped": True, "kept": False, "reason": "it rewrites guidance a kept fix already rewrote: " + ", ".join(clash)})
            save(CHAIN, log)
            continue
        if tokens_since(start_line) + 3_000_000 > LIMIT:
            raise RuntimeError("stopped before the next test: it would pass the token limit")
        name = p["name"] if not stack["names"] else (p["name"][:33] + "-stacked")
        lever = dict(p, name=name, stack=stack["names"],
                     replace={**stack["replace"], **(p.get("replace") or {})},
                     articles=stack["articles"] + list(p.get("articles") or []))
        if stack["names"]:
            lever["summary"] = "On top of the fixes kept so far (" + ", ".join(stack["names"]) + "): " + str(p.get("summary", ""))
        save(os.path.join("levers", name + ".json"), lever)
        os.makedirs(os.path.join("proposals", "tested"), exist_ok=True)
        os.replace(os.path.join("proposals", p["name"] + ".json"), os.path.join("proposals", "tested", p["name"] + ".json"))
        before = usage_lines()
        fixlab.set_state(name=name, phase="playing", usageFrom=before)
        version = step("build_setup.py", "--lever", os.path.join("levers", name + ".json")).split()[0]
        fixlab.set_state(version=version)
        step("replay.py", "run", "--version", version, "--run", "1", "--ids", "jobs/fixable_ids.json", "--parallel", "4")
        fixlab.set_state(phase="scoring")
        step("replay.py", "score", "--version", version, "--run", "1", "--ids", "jobs/fixable_ids.json", "--parallel", "4")
        for n in ("1", "2"):
            step("stats.py", "compare", "--a", f"{base}:{n}", "--b", f"{version}:1", "--json", f"results/compare_{version}_vs_base{n}.json")
        t = tally(version, 1, ids)
        gain = t["solved"] - ref["solved"]
        ok = gain > solved_wobble and t["closed"] >= ref["closed"] - wobble
        why = (f"solved {t['solved']} of {t['n']}, {gain:+d} against {ref['what']} ({ref['solved']}); the wobble is {solved_wobble}. "
               + ("Kept." if ok else "Dropped: fewer chats closed without a person." if gain > solved_wobble else "Dropped: it solved fewer chats, by more than the wobble." if gain < -solved_wobble else "Dropped: inside the wobble."))
        log["steps"].append({"proposal": p["name"], "title": p.get("title", ""), "lever": name, "version": version, "stack": stack["names"],
                             **t, "ref": ref, "kept": ok, "reason": why, "tokens": tokens_since(before)})
        save(CHAIN, log)
        if ok:
            stack = {"replace": lever["replace"], "articles": lever["articles"], "names": stack["names"] + [p["name"]]}
            ref = {"closed": t["closed"], "solved": t["solved"], "what": name}
    log["kept"] = stack["names"]
    log["finished"] = fixlab.now()
    save(CHAIN, log)
    return log


if __name__ == "__main__":
    base = sys.argv[1]
    start = usage_lines()
    fixlab.set_state(kind="run", name="top-up", status="running", started=fixlab.now(), usageFrom=start, base=base, pid=os.getpid(), phase="starting", error=None, version=None)
    try:
        info = topup(base)
        print("top-up", json.dumps({k: v for k, v in info.items() if k != "ids"}), flush=True)
        log = chain(base, start)
        print("chain", json.dumps(log["steps"]), flush=True)
        fixlab.set_state(status="done", finished=fixlab.now(), phase="done")
    except Exception as e:
        fixlab.set_state(status="failed", finished=fixlab.now(), error=str(e)[:300])
        print("FAILED", str(e)[:300], flush=True)
        sys.exit(1)
