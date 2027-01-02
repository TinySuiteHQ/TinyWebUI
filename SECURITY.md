# Security

A new install opens a browser-based account setup. The first account becomes
the administrator; later local accounts require a single-use invitation from
an administrator. The bundled Compose file binds only to the host's loopback
interface. An explicit `authMode: "local"` opens without login only on a loopback bind,
and then answers only to loopback host names (plus `allowedHosts`), which stops
DNS-rebinding pages from reaching it. For access from another machine, put the
app behind HTTPS and use local accounts or a trusted identity gateway. With local login behind
a reverse proxy, set `trustedProxyCidrs` to that proxy's address range and
forward `X-Forwarded-Proto: https` so session cookies receive the `Secure`
attribute. Do not publish the app's plain HTTP port directly to the network.

Pull requests, changes to `main`, release tags, and a weekly scheduled run are
scanned with Trivy. The workflow checks repository and Docker configuration,
source dependency vulnerabilities and exposed secrets, and the built default
hybrid Docker image for vulnerabilities and secrets. It fails on `CRITICAL` or
`HIGH` findings; vulnerability scans ignore issues without a fix available.

See [`.github/workflows/security.yml`](.github/workflows/security.yml) for the
enforced checks.

Please report security issues privately through
[GitHub Security Advisories](https://github.com/TinySuiteHQ/TinyWebUI/security/advisories/new)
rather than filing a public issue.

## First administrator setup

A fresh local-account installation that listens beyond loopback or has
configured trusted proxies requires an administrator setup code. This includes
Docker, where the process listens on all container interfaces. The server logs
a setup link that carries the code, so `docker logs tinywebui` (or
`docker compose logs tinywebui`) is enough to start. `tinywebui users setup-code`
prints the code on its own, in a container through `docker exec`. The code sits
after the `#` of the link, which browsers never send to a server.

The server stores the code beside the database with owner-only permissions and
removes it after setup, when the link in the log stops working too. Until then,
keep the log, that file and the container console private: anyone who can read
them can become the administrator.

`TINYWEBUI_SETUP_CODE` presets the code for scripted installs (16 to 128
letters, digits, `-` or `_`); a preset code is never logged or written to disk.
Set to `off`, setup needs no code, and the first person to open the page becomes
the administrator. Use that only where nobody else can reach the server yet.

When configuring trusted proxies, ensure the edge proxy supplies accurate
client addresses in `X-Forwarded-For`. TinyWebUI ignores forwarded addresses
from direct connections outside the trusted proxy ranges.
