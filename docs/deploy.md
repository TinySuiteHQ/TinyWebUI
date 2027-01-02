# Deploying TinyWebUI from scripts

This walkthrough deploys a complete tier-3 instance (team sign-in through a gateway, per-role features, fixed models and MCP servers) with no browser setup. Every step is a command, so an agent or a CI job can run it.

## 1. Files

```
deploy/
  config/
    tinywebui.config.js   # the deployment, committed
    mcp.json              # only if MCP servers aren't in the JS file
  compose.yaml
  .env                    # secrets, NOT committed
```

**`config/tinywebui.config.js`** holds no secrets and is safe to commit:

```js
export default {
  config: {
    authMode: 'trusted-header',
    trustedProxyCidrs: ['172.30.0.0/24'],         // the gateway's network (see compose.yaml)
    logoutUrl: 'https://team.cloudflareaccess.com/cdn-cgi/access/logout',

    baseUrl: 'http://model-gateway:8080/v1',      // any OpenAI-compatible endpoint
    apiKey: process.env.MODEL_API_KEY,            // from the environment, never the file
    model: 'fast',
    systemPrompt: 'You are the team assistant. Be brief and cite sources.',
    toolApproval: 'writes',

    frozen: true,                                 // nothing changes from the UI
    autoMigrate: false,                           // migrations are their own step (below)

    access: {
      bootstrapAdmins: ['google-oauth2|1234567890'],
      newUsers: 'pending',                        // the default: an admin approves each new person
      roles: {
        user:  { features: ['chat', 'attachments', 'images', 'search', 'folders', 'model-picker'], models: ['fast', 'smart'] },
        admin: { features: '*' },
        // Any other name is a custom role, assignable from Settings → People & roles.
        reviewer: { features: ['chat', 'search', 'oversight'], models: ['smart'], customize: ['theme'] }
      }
    }
  },
  mcpServers: {
    search: { url: 'http://tinysearch:8000/mcp' }
  },
  // Admin decisions (approvals, bans) are written back here. Keep it on
  // the data volume so they survive redeploys.
  configFile: '/data/tinywebui.config.json',
};
```

Secrets come from the environment:

| Variable | What it is |
| --- | --- |
| `MODEL_API_KEY` | read by the config above (any name works; it is plain JS) |
| `TINYWEBUI_SESSION_SECRET` | signs session cookies; set it so restarts keep sessions (tier 2) |
| `TINYWEBUI_SETUP_CODE` | with local accounts (`authMode: 'multiuser'`), the code the first administrator's account needs, 16 characters or more; `off` needs none, so the first visitor becomes the administrator |
| `TINYWEBUI_API_KEY` | alternative to `apiKey` for JSON-only configs (or write `"apiKey": "${NAME}"` in the JSON) |

Keys saved from the Settings panel, and a generated session secret, go to `tinywebui.secrets.json` beside the config file -- here `/data/tinywebui.secrets.json`, on the volume -- never into the config file itself. `$TINYWEBUI_SECRETS` moves it.

**`compose.yaml`**:

```yaml
services:
  tinywebui:
    image: marcellm01/tinywebui:latest  # or a release's version tag or digest (light: the small BM25-only image)
    # build: ../                      # or build from a checkout instead (hybrid search, model baked in;
                                      # dockerfile: Dockerfile.lexical for the BM25-only image)
    read_only: true
    env_file: .env
    environment:
      TINYWEBUI_CONFIG: /config/tinywebui.config.js
    volumes:
      - ./config:/config:ro
      - tinywebui-data:/data
    networks:
      gateway: { ipv4_address: 172.30.0.10 }
    # No published port: only the gateway reaches TinyWebUI.

  gateway:
    image: your-sign-in-gateway       # Cloudflare Access tunnel, oauth2-proxy, Authelia, ...
    networks:
      gateway: { ipv4_address: 172.30.0.2 }
    # It must strip incoming X-TinySuite-* headers and set them from the
    # verified identity, then proxy to http://172.30.0.10:7777.

volumes:
  tinywebui-data:

networks:
  gateway:
    ipam: { config: [{ subnet: 172.30.0.0/24 }] }
```

### Themes, assistants and automations

These can be declared too, next to the settings (in `tinywebui.config.json`, or under `config` in the JS file):

```json
{
  "themes": [{ "id": "team", "name": "Team", "file": "themes/team.css" }],
  "theme": "team",
  "assistants": [
    { "id": "chef", "name": "Chef", "avatar": { "kind": "emoji", "emoji": "🍳" }, "prompt": "You are a patient cook." }
  ],
  "automations": [
    { "id": "news", "name": "Morning news", "prompt": "Summarise today's tech news.", "cron": "0 8 * * 1-5", "timezone": "Europe/Vienna", "user": "ann@example.com" }
  ]
}
```

- The file owns them. People see and use them, but only the file changes them; what people make themselves in the page is kept apart and never touched. An edit applies on reload, and removing an entry removes the item. Its chats stay.
- `id` is what ties an entry to its chats, so keep it when renaming something.
- **Themes** are for everyone. `file` is absolute, or relative to the folder of `tinywebui.config.json` (`/data` in the setup above).
- **Assistants** are shared with everyone, and take the fields of an exported assistant file.
- **Automations** each post into a chat of their own. `user`, an email or gateway user id, says whose it is: required with accounts, left out with `authMode: 'local'`. Until that person has an account, it waits.

## 2. Validate before deploying

```bash
docker compose run --rm tinywebui validate
# ok 3f1c9a0e5b7d2c41      <- the fingerprint of this exact config
```

A non-zero exit lists every problem (unknown keys, bad values, missing proxy list, invalid access policy, bad `mcp.json`). Run this in CI on every config change.

## 3. Migrate the database

```bash
docker compose run --rm tinywebui migrate --check   # exit 1 when a migration is due
docker compose run --rm tinywebui migrate           # applies it; safe to repeat
```

With `autoMigrate: false`, the server refuses to start on a database that is behind, so an upgrade can never migrate your data by surprise.

## 4. Check dependencies

```bash
docker compose run --rm tinywebui doctor
{"check":"node","ok":true,"detail":"22.20.0"}
{"check":"config","ok":true,"detail":"fingerprint 3f1c9a0e5b7d2c41"}
{"check":"database","ok":true,"detail":"/data/tinywebui.db at schema 2"}
{"check":"model endpoint","ok":true,"detail":"http://model-gateway:8080/v1 answered 200"}
{"check":"mcp search","ok":true,"detail":"4 tool(s)"}
```

One JSON line per check; exit 1 if any fail.

## 5. Start and verify

```bash
docker compose up -d
```

The image's health check calls `/readyz`. From inside the network (or with `docker compose exec`), verify that what runs is what you validated:

```bash
docker compose exec tinywebui node -e \
  "fetch('http://127.0.0.1:7777/readyz').then(r=>r.json()).then(console.log)"
# { ready: true, version: '0.1.0', fingerprint: '3f1c9a0e5b7d2c41' }
```

The fingerprint matches step 2. It covers every setting and MCP server; secret values never enter it.

| Endpoint | Auth | Returns |
| --- | --- | --- |
| `GET /healthz` | none | `{ ok: true }` while the process answers |
| `GET /readyz` | none | 200 when the database is reachable, with `version` and `fingerprint`; 503 otherwise |
| `GET /api/meta` | signed in | version, schema version, fingerprint, config mode, auth mode, MCP server names |

## 6. Operate

- **Change the deployment:** edit `tinywebui.config.js`, run `validate`, then `docker compose up -d` (a restart). Edits to `/data/tinywebui.config.json` or `mcp.json` reload live, or on `docker compose kill -s HUP tinywebui`.
- **Users from scripts:** `docker compose exec tinywebui node bin/tinywebui.ts users set 'google-oauth2|42' --status approved` records the decision in `/data/tinywebui.config.json`, and the running server applies it.
- **See what a role gets:** `docker compose run --rm tinywebui config show --role user`.
- **Audit:** every change and admin action is a `[tinywebui:audit]` JSON line in `docker compose logs tinywebui`.
- **Stop:** `SIGTERM` (what `docker compose stop` sends) closes MCP connections and the database cleanly.

Same config, same image and same data volume produce the same control-plane state after every restart. Admin decisions live in the data volume's config file, and everything else is in the committed files.

## 7. Without a gateway: OpenID Connect

TinyWebUI can sign people in with an OpenID Connect provider itself (Keycloak, Authentik, Authelia, Microsoft Entra ID, Google, Okta, ...), so no gateway is needed. Register TinyWebUI with the provider as a confidential web client whose redirect URI is `https://<your host>/api/auth/oidc/callback`, then:

```js
export default {
  config: {
    authMode: 'oidc',
    oidcIssuer: 'https://id.example.com/realms/team',      // discovery is read from <issuer>/.well-known/openid-configuration
    oidcClientId: 'tinywebui',
    oidcClientSecret: process.env.OIDC_CLIENT_SECRET,       // a secret: from the environment or tinywebui.secrets.json
    oidcRedirectUri: 'https://chat.example.com/api/auth/oidc/callback',
    oidcProviderName: 'Team login',                         // the sign-in button reads "Sign in with Team login"

    // Optional: who may sign in, and the role each group gives.
    oidcAllowedGroups: ['staff'],
    oidcRoleGroups: { admin: ['tinywebui-admins'], reviewer: ['qa'] },

    access: { bootstrapAdmins: ['<the subject of the first admin>'] },
    // ... models, roles and the rest as above
  }
};
```

- **Who someone is** is the ID token's `sub` (`oidcIdClaim` picks another claim). Their email and name come from `email` and `name` (`oidcEmailClaim`, `oidcNameClaim`). An email the provider marks unverified is left out, and an email another account already holds is never merged into it. `bootstrapAdmins` and `access.users` name people by that id, as with a gateway.
- **Groups** are read from `groups` (`oidcGroupsClaim`, which also takes a dotted path such as `realm_access.roles`). Claims missing from the ID token are read from the provider's userinfo endpoint. With `oidcRoleGroups` set, groups decide the role at every sign-in: the first role listed whose groups someone is in, and `user` when they are in none. So someone taken out of the admins' group stops being an admin at their next sign-in. With it empty, roles are set in Settings → People & roles. A role pinned in `access.users` or `bootstrapAdmins` outranks both.
- **New people** wait for approval (`access.newUsers: 'pending'`, the default) unless it says `approved`.
- **Signing out** ends the session here and then the provider's, if it publishes an `end_session_endpoint`. `logoutUrl` sends people somewhere else instead. Register `https://<your host>/` as a post-logout redirect URI with the provider.
- **The checks:** sign-in uses the authorization code flow with PKCE, a state and a nonce. The ID token must be signed with the provider's published keys (RSA, ECDSA or EdDSA; never `none` or a shared secret), and its issuer, audience and expiry must match. `oidcIssuer` and `oidcRedirectUri` must be `https`, except on `localhost`. `validate` reports any setting that is missing or malformed.
- **Behind a reverse proxy** that terminates TLS, list it in `trustedProxyCidrs` so cookies are marked `Secure`.
