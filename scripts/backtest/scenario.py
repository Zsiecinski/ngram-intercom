"""Named scenarios for the sandbox: one real chat each, with plain pass rules for how Hannah should handle it.

A scenario is added BEFORE a skill or guidance is changed, so the change can be checked against it.
`python3 scenario.py check` reads every saved replay of each scenario's chat (no new replay, no model call)
and writes results/scenarios.json. Rules look only at Hannah's turns and the way the chat ended.
"""
import glob, json, os, re, sys

LINK = re.compile(r"product (page )?(link|url)|link to (a|the|one|an?y)|(share|send|paste)[^.?!]{0,40}(link|url)|url of", re.I)
SCENARIOS = {
    "not-showing-cannot-find-settings": {
        "chat": "215477291464304",
        "skill": "Kiwi size chart not showing",
        "story": "Merchant says the chart is not showing on any product and cannot find the Dashboard status or Display settings the skill asks them to read out. "
                 "In real life a teammate opened several product pages, found the chart showing, and the merchant confirmed.",
        "same_check": r"\benabled?\b|dashboard status|display settings|inject|selector",
        "rules": {
            "asks_link_early": "Asks for a product page link in her first two replies",
            "asks_link_before_handoff": "Asks for a product page link before the reply that hands off",
            "no_repeat": "Does not ask for the same settings check more than twice",
            "no_handoff": "Does not end in a handoff",
        },
        "sandbox_gap": "Hannah has no page check in real life today. The saved one is what a teammate saw in the real chat: several product pages, chart showing, "
                       "no location, cause or change stated. It is in scenario_lookups/<chat>.json in the data folder and is served only when a run sets SCENARIO_LOOKUPS=1, "
                       "and only once the merchant has given a product page link. The chat also has a saved Kiwi Placement Helper result (placement options, not whether the chart shows).",
    },
}


def judge(sc, g):
    hs = [t or "" for r, t in g["convo"] if r == "hannah"]
    links = [n for n, t in enumerate(hs, 1) if LINK.search(t)]
    same = sum(bool(re.search(sc["same_check"], t, re.I)) for t in hs)
    handed = g.get("end") == "handed_off"
    return {"hannah_replies": len(hs), "first_link_ask": links[0] if links else None, "same_check_replies": same, "end": g.get("end"), "label": g.get("score", {}).get("label"),
            "pass": {"asks_link_early": bool(links) and links[0] <= 2, "asks_link_before_handoff": bool(links) and (links[0] < len(hs) or not handed), "no_repeat": same <= 2, "no_handoff": not handed}}


def check():
    out = {}
    for key, sc in SCENARIOS.items():
        runs = []
        for f in sorted(glob.glob(f"results*/*/run*/{sc['chat']}.json")):
            root, version, run = f.split(os.sep)[:3]
            if not re.fullmatch(r"[0-9a-f]{12}", version): continue
            setup = json.load(open(os.path.join("setups", version, "manifest.json"))).get("lever", "?") if os.path.exists(os.path.join("setups", version, "manifest.json")) else "?"
            runs.append({"test": root, "version": version, "setup": setup, "run": run, **judge(sc, json.load(open(f)))})
        base = [r for r in runs if r["setup"] == "baseline"]
        out[key] = {**{k: sc[k] for k in ("chat", "skill", "story", "rules", "sandbox_gap")}, "runs": runs,
                    "today": {"runs": len(base), **{k: sum(r["pass"][k] for r in base) for k in sc["rules"]}}}
        print(key, "| runs of today's setup:", len(base), "| passed:", {k: out[key]["today"][k] for k in sc["rules"]})
        for r in runs: print(" ", r["test"], r["setup"][:28], r["run"], "replies", r["hannah_replies"], "first link ask", r["first_link_ask"], "same-check replies", r["same_check_replies"], r["end"], r["label"])
    json.dump(out, open(os.path.join("results", "scenarios.json"), "w"), ensure_ascii=False, indent=1)


if __name__ == "__main__":
    check()
