# SearXNG for WebSearch (optional)

API agents (models from Settings, Providers) get a `WebSearch` tool when Gora knows a SearXNG. Without one the tool is
not offered at all (`WebFetch`, which reads a page by URL, works either way and refuses private addresses).

| What | Where |
|---|---|
| Image | `searxng/searxng`, pinned by digest in `compose.yml` |
| Runs | one container `gora-searxng`, on the docker network of the Gora server (`gora_gora`; `gora_default` for the installer) |
| Reached | by gora-server as `http://searxng:8080`; **no port is published**: neither the host nor the internet can open it |
| Format | JSON enabled in `settings.yml` (`search.formats`) |
| Limits | 1 CPU, 768 MB, 256 processes; 5 s per engine; Gora allows 30 searches a minute for the whole server and 10 results each |
| Engines | brave, bing, github, stackoverflow, mdn, npm, pypi, arxiv (DuckDuckGo shows a CAPTCHA to a server address, Wikipedia needs a contact address: both left out) |
| Secret | `SEARXNG_SECRET`, generated into `/srv/gora/secrets/searxng.env` (0600) by `install.sh` |

## Install

```bash
deploy/searxng/install.sh                              # the Gora server on this host
GORA_NETWORK=gora_default deploy/searxng/install.sh    # a self-hoster using deploy/installer
```

The script starts the container and adds `GORA_SEARXNG_URL=http://searxng:8080` to `gora-server.env`. It does not
restart gora-server; the setting is read at the next start. Alternatively the address can be stored without a restart
in the profile settings (`searxng_url`).

## Check

```bash
docker exec gora-server node -e "fetch('http://searxng:8080/search?q=test&format=json').then(r=>r.json()).then(j=>console.log(j.results.length))"
```

## Remove

```bash
docker compose -f deploy/searxng/compose.yml down
```

Remove the `GORA_SEARXNG_URL` line from `gora-server.env` too; WebSearch disappears from the agents' tools.
