#!/usr/bin/env python3
"""Live Placement Helper results for the replay.

fetch (run as root, never during a replay): for each chat in the id list whose saved lookups hold a real product page link,
call the helper once as a separate process (helper_once.mjs: own data folder, the live service is not used), once as the
page check (check_only) and once as the full scan, and save the answers in <data>/live_lookups/<chat>.json.
No storefront password is ever sent. A saved answer is reused unless --refresh is given.
The replay serves these only when a run sets LIVE_HELPER=1 (see replay.lookups_text).

status: say which chats in the list have a link and a saved answer. No call is made.
"""
import json, os, re, sqlite3, subprocess, sys, time
D = os.environ.get("BACKTEST_DATA", "/var/lib/ngram-intercom/backtest/kiwi-2026-12")
T = os.path.dirname(os.path.abspath(__file__))
DB = "/var/lib/ngram-intercom/ngram.db"
KEEP = ("status", "check_only", "kiwi_check", "kiwi_check_detail", "summary", "theme", "theme_version", "options_text", "chosen_status", "chosen_settings",
        "kiwi_install_status", "kiwi_install_detail", "error_reason", "theme_guide_status", "theme_guide")

def target(cid):
    p = os.path.join(D, "lookups", cid + ".json")
    if not os.path.exists(p): return None
    L = json.load(open(p)); h = L.get("Kiwi Placement Helper") or {}
    m = re.search(r"https?://\S+/products/\S+", h.get("needs") or "")
    if not m: return None
    th = (L.get("Shopify Theme and Version") or {}).get("result") or {}
    shop = sqlite3.connect("file:" + DB + "?mode=ro", uri=True).execute("select shop_id from conversations where id=?", (cid,)).fetchone()
    if not shop or not shop[0]: return None
    return {"product_url": m.group(0), "shop_domain": shop[0], "theme_name": th.get("Shopify Theme") or "", "theme_version": th.get("Shopify Theme Version") or "", "needs": h.get("needs")}

def once(body):
    env = {"PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": "/var/lib/placement-picker", "NODE_ENV": "production", "CHROMIUM_NO_SANDBOX": "1",
           "PLAYWRIGHT_BROWSERS_PATH": "/opt/placement-picker/browsers", "MAX_CONCURRENT_SCANS": "1"}
    tmp = "/tmp/replay-helper-once-%d.mjs" % os.getpid()   # the placement user cannot read the tools folder
    open(tmp, "w").write(open(os.path.join(T, "helper_once.mjs")).read()); os.chmod(tmp, 0o644)
    cmd = ["sudo", "-u", "placement", "env", "-i"] + [k + "=" + v for k, v in env.items()] + ["nice", "-n", "10", "node", tmp]
    try:
        r = subprocess.run(cmd, input=json.dumps(body), capture_output=True, text=True, timeout=240, cwd="/opt/placement-picker")
        return json.loads(r.stdout.strip().splitlines()[-1])
    except Exception as e:
        return {"status": "error", "error_reason": "replay_runner: " + type(e).__name__}
    finally:
        os.remove(tmp)

def fetch(ids, refresh=False):
    os.makedirs(os.path.join(D, "live_lookups"), exist_ok=True)
    for cid in ids:
        t = target(cid)
        if not t: continue
        p = os.path.join(D, "live_lookups", cid + ".json")
        if os.path.exists(p) and not refresh: print(cid, "kept saved answer"); continue
        body = {k: t[k] for k in ("product_url", "shop_domain", "theme_name", "theme_version")}
        out = {}
        for name, extra in (("Kiwi Placement Helper (check_only true)", {"check_only": True}), ("Kiwi Placement Helper", {})):
            r = once({**body, **extra}); ms = r.pop("_ms", None)
            res = {k: r[k] for k in KEEP if k in r}
            if r.get("preview_url"): res["preview_url"] = "https://themes.kbpulse.com/preview/replay"   # a stand-in: the picture is not kept
            out[name] = {"needs": t["needs"], "live": True, "fetched": time.strftime("%Y-%m-%d"), "ms": ms, "result": res,
                         "note": "Scanned on the fetched date, not on the day of the chat. No storefront password was sent."}
            print(cid, "|", name, "|", res.get("status"), res.get("kiwi_check", ""), (res.get("error_reason") or "").split(":")[0], "|", ms, "ms")
        json.dump(out, open(p, "w"), ensure_ascii=False, indent=1)
        os.chmod(p, 0o644)

def status(ids):
    n = 0
    for cid in ids:
        t = target(cid); p = os.path.join(D, "live_lookups", cid + ".json")
        if t: n += 1; print(cid, "has a saved product link | live answer saved:", os.path.exists(p))
    print(n, "of", len(ids), "chats have a link the helper can be called with")

if __name__ == "__main__":
    ids = [str(i) for i in json.load(open(sys.argv[2]))]
    fetch(ids, "--refresh" in sys.argv) if sys.argv[1] == "fetch" else status(ids)
