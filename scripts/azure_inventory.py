#!/usr/bin/env python3
"""Read-only inventory of an Azure resource group.

Authenticates with a service principal via OAuth2 client credentials, so it
needs no browser, no `az` CLI, and no token that expires mid-session. Reads
only: it lists what exists and never creates, changes or deletes anything.

    AZURE_TENANT_ID=... AZURE_CLIENT_ID=... AZURE_CLIENT_SECRET=... \
    AZURE_SUBSCRIPTION_ID=... AZURE_RESOURCE_GROUP=scoutfoxai-rg \
    python3 scripts/azure_inventory.py
"""
import json, os, sys, urllib.parse, urllib.request, urllib.error

ARM = "https://management.azure.com"


def need(name: str) -> str:
    value = os.environ.get(name, "").strip()
    if not value:
        sys.exit(
            f"error: {name} is not set.\n"
            "Set AZURE_TENANT_ID, AZURE_CLIENT_ID, AZURE_CLIENT_SECRET and\n"
            "AZURE_SUBSCRIPTION_ID on the environment, then start a new session\n"
            "or resume this one so the variables are present."
        )
    return value


def token() -> str:
    tenant, client, secret = need("AZURE_TENANT_ID"), need("AZURE_CLIENT_ID"), need("AZURE_CLIENT_SECRET")
    body = urllib.parse.urlencode({
        "grant_type": "client_credentials",
        "client_id": client,
        "client_secret": secret,
        "scope": f"{ARM}/.default",
    }).encode()
    try:
        r = urllib.request.urlopen(urllib.request.Request(
            f"https://login.microsoftonline.com/{tenant}/oauth2/v2.0/token",
            data=body, method="POST"), timeout=45)
    except urllib.error.HTTPError as e:
        # The error body names the real cause (wrong tenant, bad secret,
        # unknown client); printing it beats guessing.
        sys.exit(f"error: sign-in failed ({e.code}): {e.read().decode()[:400]}")
    return json.load(r)["access_token"]


def get(path: str, tok: str):
    try:
        r = urllib.request.urlopen(urllib.request.Request(
            ARM + path, headers={"Authorization": "Bearer " + tok}), timeout=60)
        return json.load(r)
    except urllib.error.HTTPError as e:
        return {"__error__": f"HTTP {e.code}", "__body__": e.read().decode()[:400]}


def main() -> int:
    tok = token()
    sub = need("AZURE_SUBSCRIPTION_ID")
    rg = os.environ.get("AZURE_RESOURCE_GROUP", "scoutfoxai-rg").strip()
    out = {}

    print("=== subscriptions")
    subs = get("/subscriptions?api-version=2022-12-01", tok)
    out["subscriptions"] = subs
    for s in subs.get("value", []):
        print(f"  {s.get('subscriptionId')}  {s.get('displayName')}  {s.get('state')}")
    if "__error__" in subs:
        print(f"  {subs['__error__']}: {subs['__body__']}")

    print(f"\n=== resource group {rg}")
    group = get(f"/subscriptions/{sub}/resourcegroups/{rg}?api-version=2021-04-01", tok)
    out["resourceGroup"] = group
    if "__error__" in group:
        print(f"  {group['__error__']}: {group['__body__']}")
    else:
        print(f"  location={group.get('location')}  state={(group.get('properties') or {}).get('provisioningState')}")

    print("\n=== resources")
    res = get(f"/subscriptions/{sub}/resourceGroups/{rg}/resources?api-version=2021-04-01", tok)
    out["resources"] = res
    if "__error__" in res:
        print(f"  {res['__error__']}: {res['__body__']}")
    else:
        rows = res.get("value", [])
        if not rows:
            print("  (the resource group is empty)")
        for r in rows:
            sku = (r.get("sku") or {}).get("name", "")
            print(f"  {r.get('type',''):54} {r.get('name',''):32} {r.get('location',''):14} {sku}")
        print(f"\n  {len(rows)} resource(s)")

    dest = os.environ.get("AZURE_INVENTORY_OUT")
    if dest:
        json.dump(out, open(dest, "w"), indent=1)
        print(f"\nraw JSON -> {dest}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
