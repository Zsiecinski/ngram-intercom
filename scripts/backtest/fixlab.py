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
    tried = []
    for path in sorted(glob.glob(os.path.join("levers", "*.json"))):
        lv = json.load(open(path))
        version = build_setup.build(path)[0]
        runs = scores(version)
        tried.append({"name": lv.get("name"), "what_it_tried": lv.get("summary"), "rewrote": list((lv.get("replace") or {}).keys()),
                      "closed_without_a_person": [closed(r) for r in runs.values()] or "not run yet"})

    seen, cases = set(), []
    for run, chats in base_runs.items():
        for cid, d in chats.items():
            label = d["score"].get("label")
            if label in BAD and cid not in seen:
                seen.add(cid)
                cases.append({"topic": topics.get(cid, "other"), "result": label, "reviewer_note": d["score"].get("reason"),
                              "chat": json.dumps(d.get("convo"), ensure_ascii=False)[:3500]})
    cases = cases[:40]

    system = (
        "You improve the written guidance of Hannah, a customer support AI agent for a Shopify size chart app. "
        "You are given her current guidance, replayed chats that went badly with a reviewer's note on each, and fixes already tried. "
        "Find the most common cause that guidance could fix, then propose ONE fix: a full rewrite of exactly one existing guidance item "
        "into a clearer step by step procedure. Rules: never switch anything off or remove a duty; no one line patches; "
        "do not repeat or lightly reword a fix already tried; Hannah cannot look up billing or charges; "
        "a merchant who asks for a person must still be passed on; write no merchant names, shop names or quotes from chats; "
        "never use em dashes. Reply with one JSON object only, with these keys: "
        '"name" (2 to 4 lowercase words joined by hyphens), "title" (2 to 4 plain words), '
        '"summary" (2 to 4 short sentences in plain English for a non technical reader: what Hannah will now do differently), '
        '"why" (2 to 3 short plain sentences: what went wrong in the chats and in how many of them), '
        '"target" (the key of the guidance item to rewrite, such as guidance:13), "new_text" (the complete new text of that item).'
    )
    user = "\n\n".join([
        "GUIDANCE ITEMS YOU MAY REWRITE (key: title):\n" + "\n".join(f"guidance:{g['i']}: {g['title']}" for g in live),
        "CURRENT GUIDANCE IN FULL:\n" + prefix,
        f"WITHOUT ANY FIX, chats closed without a person out of 50, per run: {base_closed}",
        "FIXES ALREADY TRIED:\n" + json.dumps(tried, ensure_ascii=False, indent=1),
        f"CHATS THAT WENT BADLY ({len(cases)}):\n" + json.dumps(cases, ensure_ascii=False, indent=1),
    ])
    if dry:  # sizes only, no model call, no chat text
        print(json.dumps({"cases": len(cases), "prompt_chars": len(system) + len(user), "items": len(live), "tried": [t["name"] for t in tried], "base_closed": base_closed}))
        sys.exit(0)
    out = replay.call("sonnet", system, user)

    keys = {f"guidance:{g['i']}": g for g in live}
    target, text = str(out.get("target", "")), str(out.get("new_text", "")).replace("\u2014", ", ")
    if target not in keys:
        raise RuntimeError("the proposal named a guidance item that is not switched on")
    if len(text) < 300:
        raise RuntimeError("the proposal was too short to be a real rewrite")
    name = re.sub(r"[^a-z0-9]+", "-", str(out.get("name", "")).lower()).strip("-")[:36] or "fix"
    taken = {os.path.basename(p)[:-5] for p in glob.glob("levers/*.json") + glob.glob("proposals/*.json")}
    base_name, n = name, 2
    while name in taken or not NAME.match(name):
        name, n = f"{base_name}-{n}", n + 1
    clean = lambda v: str(v or "").replace("\u2014", ", ").strip()
    os.makedirs("proposals", exist_ok=True)
    json.dump({"name": name, "title": clean(out.get("title")) or name.replace("-", " "), "summary": clean(out.get("summary")),
               "why": clean(out.get("why")), "replace": {target: text}, "proposed_at": now(), "cases_read": len(cases)},
              open(os.path.join("proposals", name + ".json"), "w"), ensure_ascii=False, indent=1)
    return {"name": name}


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
    ap.add_argument("cmd", choices=["suggest", "run"])
    ap.add_argument("--base", required=True)
    ap.add_argument("--name")
    ap.add_argument("--dry", action="store_true")
    a = ap.parse_args()
    try:
        result = suggest(a.base, a.dry) if a.cmd == "suggest" else run(a.name, a.base)
        set_state(status="done", finished=now(), **result)
    except Exception as e:  # the page shows this line, so keep it short and free of chat text
        set_state(status="failed", finished=now(), error=str(e)[:300])
        sys.exit(1)
