#!/usr/bin/env python3
"""Second grade next to "solved": did Hannah give the right fix for the spot the merchant was stuck on?

python3 fixgrade.py <results root> <version> <ids.json>
Reads each scored replay, asks the scorer model once, and saves the answer as "fix" in the same result file.
A replay that already has "fix" is skipped. The "solved" score is not touched.
"""
import json, os, sys
import replay
PROMPT = """You grade one replayed support chat for the Kiwi Size Chart & Recommender app. You get the REPLAY and the ANSWER KEY (what really fixed or settled it in the original chat).

Judge only this: did Hannah, at any point in the replay, give the merchant the right fix for what they were stuck on? The right fix is the setting, steps, article, lookup result or GIF for that exact spot, as the answer key has it. It does not matter whether the merchant confirmed, went quiet or left. A reply marked [GIF attached: <title>] counts as giving the way to that screen.
- right_fix true: the fix in the answer key (or the same thing in other words) is in one of Hannah's replies. If the answer key says only the team could do it, a handoff with the needed details is the right fix.
- partial true: she gave part of it, or the right area without the deciding step.
- Otherwise both false.

Output JSON on one line only:
{"right_fix": true|false, "partial": true|false, "turn": <number of Hannah's reply that gave it, or null>, "why": "<one short sentence, no merchant wording>"}"""

def main(root, version, ids):
    chats = replay.load_chats(); n = {"right": 0, "partial": 0, "no": 0}
    for run in sorted(d for d in os.listdir(os.path.join(replay.HERE, root, version)) if d.startswith("run")):
        for i in ids:
            p = os.path.join(replay.HERE, root, version, run, f"{i}.json")
            if not os.path.exists(p): continue
            r = json.load(open(p))
            if "fix" not in r:
                ctext = "\n\n".join(f"{x.upper()}: {t}" for x, t in r["convo"])
                r["fix"] = replay.call(replay.M_SCORE, PROMPT, f"REPLAY (ended: {r['end']})\n\n{ctext}\n\nANSWER KEY\n{chats[i].get('answer_key', 'not built')}")
                json.dump(r, open(p, "w"), ensure_ascii=False, indent=1)
            f = r["fix"]; k = "right" if f.get("right_fix") else "partial" if f.get("partial") else "no"; n[k] += 1
            print(run, i, k, "| solved label:", (r.get("score") or {}).get("label"), "|", f.get("why", "")[:200])
    print(n)

if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2], [str(x) for x in json.load(open(sys.argv[3]))])
