# Kowloon without Docker

This is a Kowloon release for running directly on Linux (or macOS, for trying
it out), without Docker. The full guide -- requirements, every command, the
settings file, upgrades and troubleshooting -- is at:

https://kowloon.network/docs/admin/install-without-docker/

What's in here:

- `index.js`, `Kowloon.js`, `ActivityParser/`, `config/`, `methods/`,
  `routes/`, `schema/`, `scripts/`, `workers/` -- the server, the same files
  the Docker image runs.
- `public/` -- the web app, already built.
- `locales/` -- the text the server sends (emails, push notifications).
- `package.json`, `package-lock.json` -- install the dependencies with
  `npm ci --omit=dev` (Node.js 22). There is no `node_modules` in the release
  because one of them (sharp, for images) is built for your machine.
- `deploy/systemd/` -- systemd units: `kowloon-app.service`, four
  `kowloon-worker-*.service` files and `kowloon.target`, which groups them.
- `deploy/launchd/` -- the macOS equivalents (LaunchAgents).
- `deploy/kowloon.env.example` -- the settings file, with comments.
- `CHANGELOG.md` -- what changed in each release. Read it before upgrading.

The layout the service files expect:

    /opt/kowloon/releases/<version>/   this folder
    /opt/kowloon/current               symlink to the release in use
    /etc/kowloon/kowloon.env           your settings (root:kowloon, 0640)
    /var/lib/kowloon/tmp/              temporary files (made by systemd)
    /var/log/kowloon/                  log files (made by systemd)

Upgrading is: unpack the new release next to the old one, `npm ci
--omit=dev` in it, point `current` at it, `systemctl restart kowloon.target`.
