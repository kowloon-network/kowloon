# Changelog

What changed in each Kowloon release, written for the people who run
servers. Versions follow `MAJOR.MINOR.PATCH`: until 1.0, a new MINOR can need
an action from you, and when it does it's listed here under **Before you
upgrade**.

How to upgrade: https://kowloon.network/docs/admin/upgrading/

## 0.9.0 -- 2026-12-02

The first versioned release. Servers installed before this tracked `latest`;
see **Before you upgrade**.

### Before you upgrade

- Older installs run `ghcr.io/kowloon-network/kowloon:latest` (or the old
  `ghcr.io/jzellis/kowloon:latest`, which no longer updates). Change every
  `image:` line for the app and workers in your `docker-compose.yml` to
  `ghcr.io/kowloon-network/kowloon:0.9.0`, then `docker compose pull` and
  `docker compose up -d`.
- Add a file limit to the `mongo` service, or Mongo can crash with "Too many
  open files" as your server grows:

  ```yaml
  ulimits:
    nofile:
      soft: 64000
      hard: 64000
  ```

- Optional, but worth doing: MinIO no longer publishes its image, so
  `minio/minio` can't be downloaded again if you lose your copy. To switch
  the built-in storage to `cgr.dev/chainguard/minio:latest`, change the
  `minio` service's `image:` line and add `user: "0:0"` under it (your
  existing files belong to root, and this image otherwise runs as a
  different user and can't read them). If its healthcheck uses `curl`,
  change it to `["CMD", "bash", "-c", "exec 3<>/dev/tcp/127.0.0.1/9000"]`.
  Then `docker compose up -d minio`. Your files stay where they are.

### New for server admins

- New servers create their Terms of Service, Privacy Policy and Community
  Rules pages on first start, filled in with the server's name and contact
  address. Edited or deleted pages are never recreated.
- `/health` now checks file storage and each background worker, not just the
  database. It reports `degraded` when a worker has stopped and returns 503
  when the database or storage is unreachable.
- The installer pins your server to the release you installed. Set
  `KOWLOON_VERSION` to install a specific version.
- Kowloon now runs on 64-bit ARM as well as Intel/AMD, so a Raspberry
  Pi 5 can host a server.
- You can install without Docker: each release now comes with a download,
  `kowloon-<version>.tar.gz`, holding the same files the Docker image runs,
  plus systemd units (and macOS launchd files). See
  https://kowloon.network/docs/admin/install-without-docker/
- New setting `BIND_ADDRESS` (default `0.0.0.0`): set it to `127.0.0.1` to
  keep the app off the network when a proxy on the same machine fronts it.
- `/health` now says what a storage failure probably means (wrong keys,
  wrong region) instead of "UnknownError".
- Test at home: give the installer a local name such as `kowloon.test`,
  `something.lan` or `localhost` and it skips the DNS check, signs its own
  certificate, and tells you the hosts-file line to add.
- Bring your own database and file storage: under Advanced in the setup
  wizard, point Kowloon at your own MongoDB or any S3-compatible store
  (with a Test connection button for each) instead of the built-in ones.
- The built-in file storage now uses the `cgr.dev/chainguard/minio` image,
  because MinIO stopped publishing theirs. Kowloon creates its storage
  bucket itself.
- An app Settings screen for server admins, with the email confirmation
  switch (in the next app build).

### For members

- Content warnings: 13 categories plus a free-text note, with each reader
  choosing show, warn or hide per category. Moderators can add warnings.
- Download your data: a zip of your posts, files and settings.
- Sign out everywhere else.
- Report people, replies and groups, not just posts.
- Change your email address (with your password).
- Location data is stripped from iPhone photos and from audio and video.
- Groups work within their own server for now: people can join groups on
  their own server only, and group posts stay there. Joining groups on
  other servers will come back once it works properly.
- Photos keep their shape in the feed, cropped around the important part.

### Fixes

- Privacy: adding someone from another server to one of your circles sent
  a message to their server. It no longer does; circles never leave your
  server.
- "Send the link again" for email confirmation works even when the server
  doesn't require confirmation.
- A brand-new server could create its settings twice when the app and its
  workers started at the same moment, which broke the first admin login.
- The setup wizard only says your server is live once it really answers.
- The setup wizard installed an image name we no longer publish.
- Security fixes in third-party packages (follow-redirects, Sentry,
  nodemailer in the setup wizard).
