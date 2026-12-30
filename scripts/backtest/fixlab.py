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


def suggest(base, dry=False):
    import build_setup, replay

    G, _, _ = build_setup.load()
    live = [g for g in G if build_setup.guidance_applies(g)]
    _, prefix, _, _ = build_setup.build()
    topics = json.load(open(os.path.join(replay.DATA, "topics.json")))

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
        row = {"name": key, "what_it_tried": lv.get("summary"), "rewrote": list((lv.get("replace") or {}).keys()), "combines": lv.get("combines") or []}
        if runs:
            got = {cid: was(runs, cid) for cid in ids}
            with_fix[key] = got
            row["closed_without_a_person_of_fixable"] = sum(1 for v in got.values() if v and all(v))
            row["chats_it_newly_closed"] = [c for c in ids if got[c] and all(got[c]) and not any(was(base_runs, c))]
            row["chats_it_lost"] = [c for c in ids if got[c] and not any(got[c]) and all(was(base_runs, c))]
        else:
            row["result"] = "not run yet"
        tried.append(row)
    seen, cases = set(), []
    for run, chats in base_runs.items():
        for cid, d in chats.items():
            label = d["score"].get("label")
            if label in BAD and cid not in seen and fixable(cid):
                seen.add(cid)
                cases.append({"id": cid, "closed_without_a_person": {"no fix": was(base_runs, cid), **{k: v[cid] for k, v in with_fix.items() if v.get(cid)}}, "topic": topics.get(cid, "other"), "result": label, "reviewer_note": d["score"].get("reason"),
                              "chat": json.dumps(d.get("convo"), ensure_ascii=False)[:3500]})
    cases = cases[:40]

    system = (
        "You improve the written guidance of Hannah, a customer support AI agent for a Shopify size chart app. "
        "You are given her current guidance, replayed chats that went badly with a reviewer's note on each, and fixes already tried. "
        "For each fix already tried you also get a log of which chats it newly closed and which it lost, and each chat shows whether it closed with no fix and with each tried fix. Learn from that log: build on what worked and avoid what lost chats. "
        "Find the causes that guidance could fix, then propose the FIVE fixes with the most likely impact, each aimed at a different cause or a clearly different approach. "
        "A fix is one of two kinds. A new fix is a full rewrite of exactly one existing guidance item into a clearer step by step procedure. "
        "A combo merges two or more tested fixes that newly closed different chats, so their gains may add up: propose a combo only when the log supports it, and say in the summary which fixes it merges and why. "
        "Two fixes may rewrite the same item only if they take different approaches. "
        "Rules: never switch anything off or remove a duty; no one line patches; "
        "do not repeat or lightly reword a fix already tried; Hannah cannot look up billing or charges; "
        "a merchant who asks for a person must still be passed on; write no merchant names, shop names or quotes from chats; "
        "never use em dashes. For each fix, count honestly how many of the chats below it would likely have turned around; do not inflate it, and a chat may count for more than one fix. "
        "Do not reply in JSON. Write each fix as a block in exactly this layout, with nothing before the first block or after the last:\n"
        "=== FIX ===\nname: 2 to 4 lowercase words joined by hyphens\ntitle: 2 to 4 plain words\n"
        "likely_chats: a whole number, how many of the chats below it would likely have turned around\n"
        "target: the key of the guidance item to rewrite, such as guidance:13\n"
        "summary: 2 to 3 short sentences on one line, in plain English for a non technical reader, on what Hannah will now do differently\n"
        "why: one or two short plain sentences on one line, on what went wrong in the chats\n"
        "--- NEW TEXT ---\nthe complete new text of that guidance item, on as many lines as it needs\n=== END ===\n"
        "For a combo, add one line before the summary, 'combine: ' followed by the exact names of the tested fixes joined by commas. "
        "If the fixes in a combo rewrote different items, leave target and the new text empty: their tested texts are used as they are. "
        "If they rewrote the same item, give that item as target and write one new text that carries the duties of both."
    )
    user = "\n\n".join([
        "GUIDANCE ITEMS YOU MAY REWRITE (key: title):\n" + "\n".join(f"guidance:{g['i']}: {g['title']}" for g in live),
        "CURRENT GUIDANCE IN FULL:\n" + prefix,
        f"WITHOUT ANY FIX, chats closed without a person out of 50, per run: {base_closed}",
        "FIXES ALREADY TRIED:\n" + json.dumps(tried, ensure_ascii=False, indent=1),
        "The chats below are only ones guidance could fix. Billing questions that need account data, requests the product cannot do, and work only a person can do are left out, so do not aim the fix at those.",
        f"CHATS THAT WENT BADLY ({len(cases)}):\n" + json.dumps(cases, ensure_ascii=False, indent=1),
    ])
    if dry:  # sizes only, no model call, no chat text
        print(json.dumps({"cases": len(cases), "prompt_chars": len(system) + len(user), "items": len(live), "tried": [t["name"] for t in tried], "base_closed": base_closed}))
        sys.exit(0)
    args = [replay.CMD, "-p", "--model", "sonnet", "--output-format", "json", "--max-turns", "1", "--system-prompt", system,
            "--tools", "", "--strict-mcp-config", "--disable-slash-commands", "--safe-mode", "--no-session-persistence"]
    r = subprocess.run(args, input=user, capture_output=True, text=True, timeout=900)
    if r.returncode:
        raise RuntimeError("the model call failed")
    d = json.loads(r.stdout)
    replay._usage(d, "sonnet")
    fixes = []
    for block in str(d.get("result", "")).split("=== FIX ===")[1:]:
        block = block.split("=== END ===")[0]
        head, _, text = block.partition("--- NEW TEXT ---")
        fx = {"new_text": text.strip()}
        for line in head.strip().splitlines():
            k, sep, v = line.partition(":")
            if sep and k.strip() in ("name", "title", "likely_chats", "target", "summary", "why", "combine"):
                fx[k.strip()] = v.strip()
        fixes.append(fx)
    out = {"fixes": fixes}

    keys = {f"guidance:{g['i']}": g for g in live}
    clean = lambda v: str(v or "").replace("\u2014", ", ").strip()
    taken = {os.path.basename(p)[:-5] for p in glob.glob("levers/*.json")}
    good = []
    for fx in out.get("fixes", []):
        target, text = str(fx.get("target", "")), clean(fx.get("new_text"))
        parts = sorted({p.strip() for p in str(fx.get("combine", "")).split(",") if p.strip()})
        if parts:
            if len(parts) < 2 or any(p not in with_fix for p in parts):
                continue
            replace, clash = {}, set()
            for p in parts:
                for k, v in (levers[p].get("replace") or {}).items():
                    if k in replace and replace[k] != v:
                        clash.add(k)
                    replace[k] = v
            if clash - {target} or (clash and len(text) < 300) or any(k not in keys for k in replace):
                continue
            if clash:
                replace[target] = text
            if any(sorted(lv.get("combines") or []) == parts for lv in levers.values()):
                continue  # this exact combo was already tested
        elif target not in keys or len(text) < 300:
            continue
        else:
            replace = {target: text}
        name = re.sub(r"[^a-z0-9]+", "-", str(fx.get("name", "")).lower()).strip("-")[:36] or "fix"
        base_name, n = name, 2
        while name in taken or not NAME.match(name):
            name, n = f"{base_name}-{n}", n + 1
        taken.add(name)
        try:
            likely = max(0, min(len(cases), int(re.sub(r"[^0-9]", "", str(fx.get("likely_chats", 0))) or 0)))
        except (TypeError, ValueError):
            likely = 0
        good.append({"name": name, "title": clean(fx.get("title")) or name.replace("-", " "), "summary": clean(fx.get("summary")), "why": clean(fx.get("why")),
                     "replace": replace, "combines": parts, "likely": likely, "cases_read": len(cases)})
    if not good:
        raise RuntimeError("no usable proposal came back")
    # A new batch replaces proposals that were never run.
    os.makedirs(os.path.join("proposals", "discarded"), exist_ok=True)
    for old in glob.glob(os.path.join("proposals", "*.json")):
        os.replace(old, os.path.join("proposals", "discarded", os.path.basename(old)))
    good.sort(key=lambda g: -g["likely"])
    stamp = now()
    for rank, g in enumerate(good, 1):
        json.dump({**g, "rank": rank, "of": len(good), "proposed_at": stamp}, open(os.path.join("proposals", g["name"] + ".json"), "w"), ensure_ascii=False, indent=1)
    return {"name": good[0]["name"], "count": len(good)}


GROUPS = ("fixable", "billing", "product", "team")


def groups():
    """Sort the practice chats by what it would take to close them without a person. One model call, from the answer keys."""
    import replay

    chats = {i: c for i, c in replay.load_chats().items() if c.get("set") == "A"}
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
    ap.add_argument("cmd", choices=["suggest", "run", "groups"])
    ap.add_argument("--base")
    ap.add_argument("--name")
    ap.add_argument("--dry", action="store_true")
    a = ap.parse_args()
    try:
        if a.cmd == "groups":
            groups()
            print(json.dumps(__import__("collections").Counter(v["group"] + (":" + v["needs"] if v["needs"] else "") for v in json.load(open("results/groups.json")).values())))
            sys.exit(0)
        result = suggest(a.base, a.dry) if a.cmd == "suggest" else run(a.name, a.base)
        set_state(status="done", finished=now(), **result)
    except Exception as e:  # the page shows this line, so keep it short and free of chat text
        set_state(status="failed", finished=now(), error=str(e)[:300])
        sys.exit(1)
