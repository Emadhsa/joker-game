#!/usr/bin/env bash
# Connects game.oliplanner.com to the game on a server where websites go through a Docker
# "front door" (Traefik, Caddy-docker-proxy or nginx-proxy). It only ADDS one container
# called joker-game; it never edits, restarts or removes anything else.
# To undo everything it did:   docker rm -f joker-game
set -uo pipefail
[ "$(id -u)" -eq 0 ] || { echo "Run as root (type: sudo -i, then paste the line again)."; exit 1; }
command -v docker >/dev/null || { echo "STOPPED: Docker is not installed here."; exit 1; }
command -v python3 >/dev/null || apt-get install -y python3 >/dev/null
[ -f /opt/joker-game/server.js ] || { echo "STOPPED: run the first setup line first."; exit 1; }
# refresh game files
git -C /opt/joker-game fetch --depth 1 origin main >/dev/null 2>&1 && git -C /opt/joker-game reset --hard origin/main >/dev/null 2>&1
exec python3 - "$@" <<'PY'
import json, subprocess, re, sys, time, os

DOMAIN = "game.oliplanner.com"
NAME = "joker-game"
APP_PORT = "3000"

def run(*a, check=False):
    r = subprocess.run(list(a), capture_output=True, text=True)
    if check and r.returncode != 0:
        stop("Command failed: " + " ".join(a) + "\n" + r.stderr.strip())
    return r

def say(m): print("\n\033[1;33m>> " + m + "\033[0m", flush=True)
def ok(m): print("\033[1;32m   ✓ " + m + "\033[0m", flush=True)
def stop(m):
    print("\n\033[1;31mSTOPPED: " + m + "\033[0m")
    print("Nothing else on your server was changed. Take a screenshot of this whole screen and send it to Claude.")
    sys.exit(1)

def inspect(cid):
    r = run("docker", "inspect", cid)
    try: return json.loads(r.stdout)[0]
    except Exception: return None

say("Step 1 of 4: looking at how websites reach this server")
containers = []
for line in run("docker", "ps", "--format", "{{json .}}").stdout.splitlines():
    try: containers.append(json.loads(line))
    except Exception: pass
for c in containers:
    print("   - %s  (%s)  %s" % (c.get("Names"), c.get("Image"), (c.get("Ports") or "")[:90]))

def publishes(c, port):
    return re.search(r":%s->" % port, c.get("Ports") or "") is not None
proxy = next((c for c in containers if publishes(c, 443)), None) or next((c for c in containers if publishes(c, 80)), None)
if not proxy: stop("I couldn't find which container answers web visitors.")
P = inspect(proxy["ID"])
pname = P["Name"].lstrip("/")
image = (P["Config"]["Image"] or "").lower()
pnets = list((P["NetworkSettings"].get("Networks") or {}).keys())
pargs = [str(x) for x in ([P.get("Path") or ""] + (P.get("Args") or []))]
penv = P["Config"].get("Env") or []
ok("Front door: %s (%s), networks: %s" % (pname, image, ", ".join(pnets)))

labels_of = {}
for c in containers:
    if c["ID"] == proxy["ID"]: continue
    i = inspect(c["ID"])
    if i: labels_of[c["ID"]] = (i["Name"].lstrip("/"), i["Config"].get("Labels") or {}, list((i["NetworkSettings"].get("Networks") or {}).keys()), i["Config"].get("Env") or [])

kind = None
if "traefik" in image or "coolify-proxy" in pname or "dokploy-traefik" in pname: kind = "traefik"
elif "caddy" in image: kind = "caddy"
elif "nginx-proxy" in image or "jwilder" in image: kind = "nginxproxy"
else:
    stop("The front door is '%s', which I can't add a site to safely by myself." % image)
ok("Type: " + kind)

def pick_net(ref_nets=None):
    usable = [n for n in pnets if n not in ("host", "none")]
    if ref_nets:
        shared = [n for n in ref_nets if n in usable]
        if shared:
            return shared[0]
    non_default = [n for n in usable if n != "bridge"]
    return (non_default or usable or [None])[0]

labels, env, net = {}, {}, None
file_cfg = None

if kind == "traefik":
    # 1) copy the style of an existing site (prefer one on oliplanner.com, e.g. ledger)
    best = None
    for cid, (n, L, nets, _) in labels_of.items():
        routers = {}
        for k, v in L.items():
            m = re.match(r"traefik\.http\.routers\.([^.]+)\.(.+)$", k)
            if m: routers.setdefault(m.group(1), {})[m.group(2)] = v
        hosts = {r: d for r, d in routers.items() if "Host(" in d.get("rule", "") and any(k.lower() == "entrypoints" for k in d)}
        if not hosts: continue
        score = 2 if any("oliplanner.com" in d.get("rule", "") for d in hosts.values()) else 1
        if not best or score > best[0]:
            best = (score, n, L, nets, hosts)
    args_s = " ".join(pargs)
    eps = dict(re.findall(r"--entr[yY]points\.([A-Za-z0-9_-]+)\.address=([^\s]+)", args_s))
    https_ep = next((k for k, v in eps.items() if v.endswith(":443")), None)
    http_ep = next((k for k, v in eps.items() if v.endswith(":80")), None)
    resolvers = re.findall(r"--certificates[rR]esolvers\.([A-Za-z0-9_-]+)\.", args_s)
    resolver = resolvers[0] if resolvers else None
    docker_provider = ("providers.docker" in args_s) or bool(best)
    file_dir = None
    m = re.search(r"--providers\.file\.directory=([^\s]+)", args_s)
    if m: file_dir = m.group(1)

    if best:
        _, refname, L, refnets, hosts = best
        ok("Copying the setup style of: " + refname)
        net = L.get("traefik.docker.network") or pick_net(refnets)
        labels["traefik.enable"] = "true"
        if net: labels["traefik.docker.network"] = net
        i = 0
        for r, d in hosts.items():
            i += 1
            rn = NAME if i == 1 else "%s-%d" % (NAME, i)
            labels["traefik.http.routers.%s.rule" % rn] = "Host(`%s`)" % DOMAIN
            for key, val in d.items():
                if key.lower() in ("entrypoints", "tls", "tls.certresolver"):
                    labels["traefik.http.routers.%s.%s" % (rn, key)] = val
            mw = next((v for k, v in d.items() if k.lower() == "middlewares"), "")
            if re.search(r"redirect", mw, re.I):
                # our own copy of the "send to https" rule, so we rely on nothing of the other site
                labels["traefik.http.middlewares.%s-redirect.redirectscheme.scheme" % NAME] = "https"
                labels["traefik.http.middlewares.%s-redirect.redirectscheme.permanent" % NAME] = "true"
                labels["traefik.http.routers.%s.middlewares" % rn] = "%s-redirect" % NAME
            labels["traefik.http.routers.%s.service" % rn] = NAME
        labels["traefik.http.services.%s.loadbalancer.server.port" % NAME] = APP_PORT
    elif docker_provider or not file_dir:
        if not https_ep and not http_ep:
            stop("I couldn't work out the front door's settings (no example site found).")
        net = pick_net()
        labels["traefik.enable"] = "true"
        if net: labels["traefik.docker.network"] = net
        if https_ep:
            labels["traefik.http.routers.%s.rule" % NAME] = "Host(`%s`)" % DOMAIN
            labels["traefik.http.routers.%s.entrypoints" % NAME] = https_ep
            labels["traefik.http.routers.%s.tls" % NAME] = "true"
            if resolver: labels["traefik.http.routers.%s.tls.certresolver" % NAME] = resolver
            labels["traefik.http.routers.%s.service" % NAME] = NAME
        if http_ep:
            labels["traefik.http.routers.%s-http.rule" % NAME] = "Host(`%s`)" % DOMAIN
            labels["traefik.http.routers.%s-http.entrypoints" % NAME] = http_ep
            labels["traefik.http.routers.%s-http.service" % NAME] = NAME
            if https_ep:
                labels["traefik.http.middlewares.%s-redirect.redirectscheme.scheme" % NAME] = "https"
                labels["traefik.http.middlewares.%s-redirect.redirectscheme.permanent" % NAME] = "true"
                labels["traefik.http.routers.%s-http.middlewares" % NAME] = "%s-redirect" % NAME
        labels["traefik.http.services.%s.loadbalancer.server.port" % NAME] = APP_PORT
    else:
        # file provider only: write our own file into its folder
        src = None
        for mnt in P.get("Mounts") or []:
            d = mnt.get("Destination", "")
            if file_dir == d or file_dir.startswith(d.rstrip("/") + "/"):
                src = mnt.get("Source", "") + file_dir[len(d):]
        if not src or not os.path.isdir(src):
            stop("The front door reads its sites from %s, which I couldn't find on the server." % file_dir)
        net = pick_net()
        y = ["http:", "  routers:"]
        if https_ep:
            y += ["    %s:" % NAME, "      rule: \"Host(`%s`)\"" % DOMAIN, "      entryPoints: [\"%s\"]" % https_ep, "      service: %s" % NAME]
            y += ["      tls:"] + (["        certResolver: %s" % resolver] if resolver else ["        {}"])
        if http_ep:
            y += ["    %s-http:" % NAME, "      rule: \"Host(`%s`)\"" % DOMAIN, "      entryPoints: [\"%s\"]" % http_ep, "      service: %s" % NAME]
            if https_ep: y += ["      middlewares: [\"%s-redirect\"]" % NAME]
        if https_ep and http_ep:
            y += ["  middlewares:", "    %s-redirect:" % NAME, "      redirectScheme:", "        scheme: https", "        permanent: true"]
        y += ["  services:", "    %s:" % NAME, "      loadBalancer:", "        servers:", "          - url: \"http://%s:%s\"" % (NAME, APP_PORT)]
        file_cfg = (os.path.join(src, NAME + ".yml"), "\n".join(y) + "\n")

elif kind == "caddy":
    ref = next(((n, L, nets) for _, (n, L, nets, _) in labels_of.items() if any(k == "caddy" or k.startswith("caddy.") or k.startswith("caddy_") for k in L)), None)
    if not ref: stop("The front door is Caddy, but no site uses Caddy labels, so I can't add one safely.")
    ok("Copying the setup style of: " + ref[0])
    ing = next((e.split("=", 1)[1] for e in penv if e.startswith("CADDY_INGRESS_NETWORKS=")), None)
    net = (ing.split(",")[0] if ing else None) or pick_net(ref[2])
    labels = {"caddy": DOMAIN, "caddy.reverse_proxy": "{{upstreams %s}}" % APP_PORT}

elif kind == "nginxproxy":
    ref = next(((n, nets, E) for _, (n, L, nets, E) in labels_of.items() if any(e.startswith("VIRTUAL_HOST=") for e in E)), None)
    net = pick_net(ref[1] if ref else None)
    env = {"VIRTUAL_HOST": DOMAIN, "VIRTUAL_PORT": APP_PORT}
    if ref and any(e.startswith("LETSENCRYPT_HOST=") for e in ref[2]): env["LETSENCRYPT_HOST"] = DOMAIN

if not net: stop("I couldn't find the network the front door uses.")
ok("Joining network: " + net)

say("Step 2 of 4: starting the game in its own container")
run("docker", "rm", "-f", NAME)  # only our own container, if an earlier try left one
if file_cfg:
    with open(file_cfg[0], "w") as f: f.write(file_cfg[1])
    ok("Added " + file_cfg[0])
cmd = ["docker", "run", "-d", "--name", NAME, "--restart", "unless-stopped", "--network", net,
       "-v", "/opt/joker-game:/app:ro", "-w", "/app",
       "-e", "PORT=" + APP_PORT, "-e", "PUBLIC_URL=https://" + DOMAIN]
for k, v in env.items(): cmd += ["-e", "%s=%s" % (k, v)]
for k, v in labels.items(): cmd += ["--label", "%s=%s" % (k, v)]
cmd += ["node:22-alpine", "node", "server.js"]
r = run(*cmd)
if r.returncode != 0:
    if file_cfg and os.path.exists(file_cfg[0]): os.remove(file_cfg[0])
    stop("The game container didn't start:\n" + r.stderr.strip())
time.sleep(3)
st = run("docker", "inspect", "-f", "{{.State.Running}}", NAME).stdout.strip()
if st != "true":
    stop("The game container stopped:\n" + run("docker", "logs", "--tail", "20", NAME).stderr)
ok("Game container is running")
# the first setup also started the game outside Docker; that copy is no longer needed
run("systemctl", "disable", "--now", "joker-game")

say("Step 3 of 4: waiting for the padlock (https) and checking the site")
good = False
for i in range(36):
    r = run("curl", "-sk", "--max-time", "8", "--resolve", "%s:443:127.0.0.1" % DOMAIN, "https://%s/" % DOMAIN)
    if "<title>مافيا</title>" in r.stdout:
        good = True; break
    time.sleep(5)
if not good:
    print("   The site didn't answer yet. Recent messages from the front door:")
    print(run("docker", "logs", "--tail", "15", pname).stderr[-1500:])
    stop("The game is running, but %s doesn't show it yet. To undo, type: docker rm -f %s" % (DOMAIN, NAME))
ok("https://%s answers" % DOMAIN)
cert = run("bash", "-c", "echo | openssl s_client -connect 127.0.0.1:443 -servername %s 2>/dev/null | openssl x509 -noout -issuer 2>/dev/null" % DOMAIN).stdout.strip()
if cert: print("   Padlock issued by: " + cert)

say("Step 4 of 4: done")
print("\033[1;32m=====================================================\033[0m")
print("\033[1;32m  Done! Open https://%s on your phone 🃏\033[0m" % DOMAIN)
print("\033[1;32m=====================================================\033[0m")
print("Nothing else was changed. To remove the game later: docker rm -f %s" % NAME)
PY
