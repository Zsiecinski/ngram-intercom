"""Skill trigger step for the replay: decide from the conversation whether one of Hannah's skills should take over,
using each skill's own trigger text, instead of copying which skill fired in the real chat.

In the harness this file sits next to replay.py. replay.py uses it only when SKILL_TRIGGER=1.
Check it against the real chats (no replay): python3 trigger.py check <version> [ids.json]
"""
import json, os, re, sys

SYSTEM = (
    "You route a support conversation for the Kiwi Size Chart & Recommender Shopify app. Below are skills, each with the trigger text that says when it applies. "
    "Read the conversation so far and decide whether exactly one skill's trigger clearly matches what the merchant is asking about now. "
    "Choose a skill only when the merchant's own words fit its trigger text. A general question, a greeting, an unclear message, or a need no trigger describes gets \"none\". "
    'Reply with JSON on one line only: {"skill": "<skill key or none>", "why": "<at most 12 words>"}'
)


def load(setup):
    """{key: trigger text} for every skill of a setup that has one."""
    out = {}
    folder = os.path.join(setup, "skills")
    for f in sorted(os.listdir(folder)):
        if not f.endswith(".md"):
            continue
        text = open(os.path.join(folder, f)).read()
        m = re.search(r"^## Trigger text[^\n]*\n+(.+?)(?=^## )", text, re.S | re.M)
        if m:
            out[f[:-3]] = m.group(1).strip()[:3000]
    return out


def pick(call, model, triggers, convo_text):
    """The key of the skill that should take over, or None."""
    if not triggers:
        return None
    listing = "\n\n".join(f"SKILL {k}\n{t}" for k, t in triggers.items())
    got = call(model, SYSTEM + "\n\n" + listing, "CONVERSATION SO FAR\n\n" + convo_text[-6000:])
    key = str((got or {}).get("skill", "")).strip()
    return key if key in triggers else None


def patch():
    p = os.path.join(os.environ["BACKTEST_HARNESS"], "replay.py")
    s = open(p).read()
    if "SKILL_TRIGGER" in s:
        print("already patched"); return
    open(p + ".bak-trigger", "w").write(s)

    def sub(old, new):
        nonlocal s
        assert s.count(old) == 1, (old[:50], s.count(old))
        s = s.replace(old, new)
    sub('    sk = next((SKILL_FILES[s] for s in (c.get("skills_loaded") or []) if s in SKILL_FILES), None)\n',
        '    sk = next((SKILL_FILES[s] for s in (c.get("skills_loaded") or []) if s in SKILL_FILES), None)\n'
        '    own_trigger = bool(os.environ.get("SKILL_TRIGGER"))   # decide the skill from the conversation, not from the real chat\n'
        '    if own_trigger:\n'
        '        import trigger; triggers = trigger.load(setup); sk = None\n')
    sub('    while len(convo) < 2 * MAX_TURNS:\n        ctext = "\\n\\n".join(f"{r.upper()}: {t}" for r, t in convo)\n',
        '    while len(convo) < 2 * MAX_TURNS:\n        ctext = "\\n\\n".join(f"{r.upper()}: {t}" for r, t in convo)\n'
        '        if own_trigger and sk is None:\n'
        '            sk = trigger.pick(call, M_MERCHANT, triggers, ctext)\n'
        '            if sk:\n'
        '                skill = open(os.path.join(setup, "skills", sk + ".md")).read()\n'
        '                system = P("hannah.md") + "\\n\\nSETUP\\n\\n" + prefix + "\\n\\nSKILL\\n\\n" + skill\n')
    sub('"models": [M_HANNAH, M_MERCHANT]}', '"models": [M_HANNAH, M_MERCHANT], "skill": sk, "own_trigger": own_trigger}')
    import ast; ast.parse(s)
    open(p, "w").write(s)
    print("patched")


def check(version, ids_path=None):
    """Compare the trigger step with which skill really fired, on the real merchant messages only."""
    import collections
    import concurrent.futures as cf
    import replay
    chats = replay.load_chats()
    ids = [str(i) for i in json.load(open(ids_path))] if ids_path else sorted(i for i, c in chats.items() if c.get("set") == "A")
    triggers = load(os.path.join("setups", version))

    def one(i):
        c = chats[i]
        real = next((replay.SKILL_FILES[s] for s in (c.get("skills_loaded") or []) if s in replay.SKILL_FILES), None)
        said = [t["text"] for t in c["turns"] if t["role"] == "merchant"]
        got, at = None, 0
        for n in (1, 2, 3):   # the merchant's first message, then the first two, then three
            if n > len(said):
                break
            got = pick(replay.call, replay.M_MERCHANT, triggers, "\n\n".join("MERCHANT: " + x for x in said[:n]))
            at = n
            if got:
                break
        return i, real, got, at
    with cf.ThreadPoolExecutor(4) as ex:
        rows = list(ex.map(one, ids))
    out = {i: {"real": r, "picked": g, "after_messages": a} for i, r, g, a in rows}
    json.dump(out, open(os.path.join("results", "trigger_check.json"), "w"), indent=1)
    same = sum(1 for v in out.values() if v["real"] == v["picked"])
    print(json.dumps({"chats": len(out), "same_as_real": same,
                      "real_none_picked_skill": sum(1 for v in out.values() if not v["real"] and v["picked"]),
                      "real_skill_picked_none": sum(1 for v in out.values() if v["real"] and not v["picked"]),
                      "different_skill": sum(1 for v in out.values() if v["real"] and v["picked"] and v["real"] != v["picked"]),
                      "pairs": collections.Counter(f"{v['real']} -> {v['picked']}" for v in out.values()).most_common()}, indent=1))


if __name__ == "__main__":
    if sys.argv[1] == "patch":
        patch()
    else:
        sys.path.insert(0, os.getcwd())
        check(sys.argv[2], sys.argv[3] if len(sys.argv) > 3 else None)
