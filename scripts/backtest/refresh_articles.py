"""Refresh the replay's help center copy from Intercom. Read only: GET /articles, published articles only.

Run on the VPS as the service user with INTERCOM_TOKEN and INTERCOM_REGION in the environment:
  python3 refresh_articles.py check    counts only, writes nothing
  python3 refresh_articles.py apply    updates articles.jsonl (a backup is kept next to it)
Only help centers already in the copy are kept, matched by the address of the article.
"""
import html, json, os, re, shutil, sys, time, urllib.request
from urllib.parse import urlparse

DATA = os.environ["BACKTEST_DATA"]
PATH = os.path.join(DATA, "articles.jsonl")
BASE = {"eu": "https://api.eu.intercom.io", "au": "https://api.au.intercom.io"}.get(os.environ.get("INTERCOM_REGION", "us").lower(), "https://api.intercom.io")


def get(url):
    req = urllib.request.Request(url, headers={"Authorization": "Bearer " + os.environ["INTERCOM_TOKEN"], "Accept": "application/json", "Intercom-Version": "2.11"})
    for attempt in range(5):
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            if e.code not in (429, 500, 502, 503) or attempt == 4:
                raise
            time.sleep(2 ** attempt + 1)


def text_of(body):
    t = re.sub(r"(?is)<(script|style).*?</\1>", "", body or "")
    t = re.sub(r"(?i)<li[^>]*>", "\n- ", t)
    t = re.sub(r"(?i)<(br|/p|/h[1-6]|/li|/tr|/div)[^>]*>", "\n", t)
    t = html.unescape(re.sub(r"<[^>]+>", "", t))
    return re.sub(r"\n{3,}", "\n\n", re.sub(r"[ \t]+", " ", t)).strip()


def site(url):
    u = urlparse(url or "")
    return u.netloc.lower() + "/" + (u.path.strip("/").split("/") or [""])[0].lower()   # help centers share one host; the first path part names the help center


def main(mode):
    old = [json.loads(l) for l in open(PATH)]
    by = {str(a["id"]): a for a in old}
    sites = {site(a["url"]) for a in old}
    live, page = [], 1
    while True:
        d = get(f"{BASE}/articles?page={page}&per_page=100")
        live += d.get("data") or []
        if page >= (d.get("pages") or {}).get("total_pages", 1):
            break
        page += 1
        time.sleep(0.3)
    pub = [a for a in live if a.get("state") == "published" and site(a.get("url")) in sites]
    ids = {str(a["id"]) for a in pub}
    new = [a for a in pub if str(a["id"]) not in by]
    changed = [a for a in pub if str(a["id"]) in by and int(a.get("updated_at") or 0) > int(by[str(a["id"])].get("updated_at") or 0)]
    gone = [a for a in old if str(a["id"]) not in ids]
    day = lambda a: time.strftime("%Y-%m-%d", time.gmtime(int(a.get("updated_at") or 0)))
    print(json.dumps({"copy": len(old), "live_all": len(live), "live_published_same_sites": len(pub), "sites": sorted(sites),
                      "new": [[a["title"], day(a)] for a in new], "changed": [[a["title"], day(a)] for a in changed],
                      "no_longer_published": [a["title"] for a in gone]}, ensure_ascii=False))
    if mode != "apply":
        return
    fresh = {str(a["id"]): {"id": str(a["id"]), "title": a.get("title") or "", "url": a.get("url") or "", "updated_at": int(a.get("updated_at") or 0), "text": text_of(a.get("body"))} for a in new + changed}
    out = [fresh.get(str(a["id"]), a) for a in old if str(a["id"]) in ids] + [fresh[str(a["id"])] for a in new]
    shutil.copy2(PATH, PATH + ".bak-refresh")
    with open(PATH + ".tmp", "w") as f:
        for a in out:
            f.write(json.dumps(a, ensure_ascii=False) + "\n")
    os.replace(PATH + ".tmp", PATH)
    print("written", len(out))


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "check")
