# Publishing the travel graph

The thing being published is a read-only browser over open travel data: 250
countries, 3,987 administrative regions, 84,008 cities and 87,136 airports,
with the runways, frequencies and navaids attached to them.

It is unusually easy to host, and the reasons are worth knowing because they
decide which options make sense:

| | |
|---|---|
| Runtime dependencies | **none** — Node 22 strips the types at load |
| Code | 2.1 MB |
| Database | 57 MB SQLite, read-only in practice |
| Process | one, one port, no sidecar, no external datastore |
| Secrets needed to run | **none** |
| User data stored | **none** |

No secrets and no user data is the part that makes this a low-risk thing to
put on the internet. Everything it serves is already public, open-licensed
data, and the only write path is disabled in public mode.

## Two steps, always in this order

```bash
npm run data:seed            # fetch upstream data, build data/processed/scout.db
docker build -t scout .      # copy that database into the image
```

The database is baked into the image rather than built inside it. That makes
the image immutable and lets a container start serving in under a second with
no network access at all. Refreshing the data is a rebuild — the right shape
for a graph that changes daily at the source and never at the edge.

## Run it publicly

```bash
docker run -p 8787:8787 -e SCOUT_PUBLIC_ONLY=1 scout
```

**`SCOUT_PUBLIC_ONLY=1` is not optional for a public deployment.** Without it
the operational endpoints are served too, and they report quarantine counts,
which sources are unconnected, open incidents, and which parts of the roadmap
are unbuilt. `/signal` is also a POST that writes to the database. In public
mode all of that returns 404 and what remains is:

| Route | |
|---|---|
| `/` | the search page |
| `/api/search?q=` | airports, cities, regions, countries |
| `/api/airport?code=` | one airport and everything attached to it |
| `/api/country?iso=` | a country, its regions, its airports |
| `/api/stats` | what the graph holds, and the credit it owes |
| `/attribution` | the credit the licences require |
| `/health` | liveness only — a status word, nothing else |

A route is private unless it is explicitly marked public, so a new route added
later is not published by accident. A test holds that line, and another asserts
every public route is a GET.

## Azure Container Apps

Fits the existing `scoutfoxai-rg`, scales to zero between requests, and needs
no always-on VM. Run this where `az` is signed in — the portal's Cloud Shell
works and needs nothing installed:

```bash
RG=scoutfoxai-rg
ACR=scoutfoxacr                       # must be globally unique
LOC=eastus

az acr create -g $RG -n $ACR --sku Basic --admin-enabled true
az acr build -g $RG -r $ACR -t scout:latest .      # builds from this directory

az containerapp env create -g $RG -n scout-env -l $LOC
az containerapp create -g $RG -n scout \
  --environment scout-env \
  --image $ACR.azurecr.io/scout:latest \
  --registry-server $ACR.azurecr.io \
  --target-port 8787 --ingress external \
  --env-vars SCOUT_PUBLIC_ONLY=1 \
  --min-replicas 0 --max-replicas 2 \
  --cpu 0.5 --memory 1Gi
```

`az acr build` uploads this directory and builds in Azure, so a local Docker
daemon is not needed — but `data/processed/scout.db` must exist first, because
`.dockerignore` keeps everything else out and the build copies that file in.

The URL comes back from:

```bash
az containerapp show -g $RG -n scout --query properties.configuration.ingress.fqdn -o tsv
```

0.5 CPU and 1 GiB is generous for this. The whole dataset is 57 MB and every
query is an indexed SQLite read.

## Other hosts

**Render, Fly.io, Railway** — all take the Dockerfile as-is. Set
`SCOUT_PUBLIC_ONLY=1` and expose port 8787. Fly needs `fly launch --no-deploy`
first to write a `fly.toml`.

**Vercel is a poor fit** despite `vercel.json` being in this repository. That
config publishes static HTML only. The API needs a persistent process and a
57 MB file on disk, and serverless functions give neither — the function
bundle limit is well under 57 MB and the filesystem is ephemeral. Hosting the
page on Vercel and the API elsewhere would work, but then the single-port,
single-process property that makes this simple is gone.

## Before it goes public

- [ ] `npm run data:validate` passes — the geography actually resolved
- [ ] `npm test` passes
- [ ] `SCOUT_PUBLIC_ONLY=1` is set on the deployment
- [ ] the attribution in the page footer renders; the licences require it
- [ ] a rebuild cadence is decided — OurAirports changes daily, and a stale
      image is stale data with no sign on it
