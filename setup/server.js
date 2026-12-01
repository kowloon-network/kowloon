// setup/server.js
// Kowloon installation wizard server.
// Serves the installer UI, validates input, writes .env + docker-compose.yml
// + Caddyfile to /config (mounted volume), then exits so install.sh can
// proceed with `docker compose up`.

import express from "express";
import { writeFileSync, existsSync } from "fs";
import { createRequire } from "module";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import crypto from "crypto";
import dns from "dns/promises";
import os from "os";
import nodemailer from "nodemailer";
import { MongoClient } from "mongodb";
import {
  S3Client,
  HeadBucketCommand,
  CreateBucketCommand,
  PutObjectCommand,
  DeleteObjectCommand,
} from "@aws-sdk/client-s3";

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = 2999;
const CONFIG_DIR = process.env.CONFIG_DIR || "/config";
// The app version this wizard installs. Baked into the setup image at build
// time (setup/Dockerfile, from the release tag), so a 0.9.0 wizard installs a
// 0.9.0 server and new installs stay put until their admin upgrades.
const KOWLOON_VERSION = process.env.KOWLOON_VERSION || "latest";
const APP_IMAGE = `ghcr.io/kowloon-network/kowloon:${KOWLOON_VERSION}`;

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ── Routes ────────────────────────────────────────────────────────────────────

app.get("/", (_req, res) => {
  res.sendFile(join(__dirname, "index.html"));
});

// Already configured?
app.get("/status", (_req, res) => {
  res.json({ configured: existsSync(join(CONFIG_DIR, ".env")) });
});

// Local mode: a name that only exists on this network (a test install, a Pi
// at home). No public DNS and no Let's Encrypt -- Caddy signs its own
// certificate instead, and the browser warns once.
const LOCAL_NAME = /(^localhost$|\.(localhost|local|lan|test|home\.arpa|internal)$)/i;
function isLocalName(domain) {
  return LOCAL_NAME.test(String(domain || "").trim().replace(/^https?:\/\//, "").replace(/[:/].*$/, ""));
}

// DNS check — non-blocking, returns whether domain resolves
app.get("/check-dns", async (req, res) => {
  const domain = String(req.query.domain || "").trim();
  if (!domain) return res.json({ ok: false, error: "No domain provided" });
  if (isLocalName(domain)) return res.json({ ok: true, local: true });
  try {
    const addresses = await dns.resolve4(domain);
    const serverIp = await getPublicIp();
    const pointsHere = serverIp ? addresses.includes(serverIp) : null;
    res.json({ ok: true, addresses, serverIp, pointsHere });
  } catch {
    res.json({ ok: false, addresses: [], serverIp: await getPublicIp() });
  }
});

// SMTP test — sends a real test email using the supplied credentials
app.post("/test-smtp", async (req, res) => {
  const { smtpHost, smtpPort, smtpUser, smtpPass, adminEmail, domain } = req.body;

  if (!smtpHost?.trim()) {
    return res.status(400).json({ ok: false, error: "Enter an SMTP host." });
  }
  if (!adminEmail?.trim()) {
    return res.status(400).json({ ok: false, error: "Enter an admin email address first." });
  }

  const port = parseInt(smtpPort?.trim() || "587", 10);
  const transporter = nodemailer.createTransport({
    host: smtpHost.trim(),
    port,
    secure: port === 465,
    auth: smtpUser?.trim()
      ? { user: smtpUser.trim(), pass: smtpPass?.trim() || "" }
      : undefined,
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 10000,
  });

  // Build a valid from address. SMTP usernames (e.g. "resend", "apikey") are
  // not email addresses, so fall back to noreply@<their domain>.
  const cleanDomain = domain?.trim().replace(/^https?:\/\//, "") || smtpHost.trim();
  const isEmail = (s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
  const fromAddr = isEmail(smtpUser?.trim())
    ? smtpUser.trim()
    : `noreply@${cleanDomain}`;

  try {
    await transporter.sendMail({
      from: fromAddr,
      to: adminEmail.trim(),
      subject: "Kowloon SMTP test",
      text: "Your Kowloon email settings are working. You can safely ignore this message.",
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// Database test -- connect to the admin's own MongoDB and ping it.
app.post("/test-mongo", async (req, res) => {
  const { uri, error } = normalizeMongoUri(req.body?.mongoUri);
  if (error) return res.status(400).json({ ok: false, error });
  const result = await testMongo(uri);
  res.status(result.ok ? 200 : 400).json(result);
});

// File storage test -- reach the bucket, then write and delete a small file.
app.post("/test-s3", async (req, res) => {
  const { config, errors } = normalizeS3(req.body || {});
  if (errors.length) return res.status(400).json({ ok: false, error: errors.join(" ") });
  const result = await testS3(config);
  res.status(result.ok ? 200 : 400).json(result);
});

// Main install endpoint
app.post("/setup", async (req, res) => {
  const {
    domain,
    siteTitle,
    adminUsername,
    adminDisplayName,
    adminEmail,
    adminPassword,
    smtpHost,
    smtpPort,
    smtpUser,
    smtpPass,
    manageSsl,   // "on" if user checked the self-managed SSL toggle
    appPort,     // port number when manageSsl is on
    coHost,      // "on" if this server shares a box with another Kowloon server
    edgeNetwork, // shared docker network name the front-door Caddy lives on
    dbMode,      // "own" = the admin's own MongoDB; anything else = bundled
    storageMode, // "own" = the admin's own S3-compatible storage; else bundled
  } = req.body;

  // ── Validate ────────────────────────────────────────────────────────────────
  const errors = [];
  if (!domain?.trim())          errors.push("Domain is required.");
  if (!siteTitle?.trim())       errors.push("Site name is required.");
  if (!adminUsername?.trim())   errors.push("Username is required.");
  if (!/^[a-z0-9_]{2,32}$/.test(adminUsername?.trim() ?? ""))
    errors.push("Username must be 2–32 lowercase letters, numbers, or underscores.");
  if (!adminEmail?.trim())      errors.push("Admin email is required.");
  if (!adminPassword || adminPassword.length < 10)
    errors.push("Password must be at least 10 characters.");

  const ownDb      = dbMode === "own";
  const ownStorage = storageMode === "own";
  let mongoUri = "mongodb://mongo:27017/kowloon";
  if (ownDb) {
    const m = normalizeMongoUri(req.body.mongoUri);
    if (m.error) errors.push(m.error);
    else mongoUri = m.uri;
  }
  let s3 = null;
  if (ownStorage) {
    const n = normalizeS3(req.body);
    errors.push(...n.errors);
    s3 = n.config;
  }

  if (errors.length) return res.status(400).json({ errors });

  // ── Generate secrets ────────────────────────────────────────────────────────
  const jwtSecret    = crypto.randomBytes(48).toString("base64url");
  const s3AccessKey  = crypto.randomBytes(12).toString("hex");
  const s3SecretKey  = crypto.randomBytes(24).toString("hex");
  const cleanDomain  = domain.trim().toLowerCase().replace(/^https?:\/\//, "");
  const cleanTitle   = siteTitle.trim();
  const cleanUser    = adminUsername.trim().toLowerCase();
  const displayName  = (adminDisplayName?.trim()) || cleanUser;
  const selfManagedSsl = manageSsl === "on";
  const port         = Math.min(65535, Math.max(1, parseInt(appPort?.trim() || "3000", 10) || 3000));

  // ── Co-host mode ──────────────────────────────────────────────────────────
  // When this box already runs another Kowloon server, we don't bundle a Caddy
  // (only one container can own :80/:443) and we don't publish a host port.
  // Instead the app joins a shared external network ("${edgeNet}") under a unique
  // alias, and the existing Kowloon stack's Caddy reverse-proxies this domain to
  // that alias. Everything else (Mongo, MinIO, workers) stays private per-stack.
  const isCoHost = coHost === "on";
  const edgeNet  = (edgeNetwork?.trim() || "kowloon-edge").replace(/[^a-zA-Z0-9_.-]/g, "");
  const domainSlug = cleanDomain.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const appAlias   = `app-${domainSlug}`;

  // ── Write .env ──────────────────────────────────────────────────────────────
  // Every value goes through envLine(), which quotes anything that isn't plain
  // (passwords and keys can hold # $ = quotes or spaces). See envValue().
  const smtpLines = smtpHost?.trim()
    ? [
        envLine("SMTP_HOST", smtpHost.trim()),
        envLine("SMTP_PORT", smtpPort?.trim() || "587"),
        envLine("SMTP_USER", smtpUser?.trim() || ""),
        envLine("SMTP_PASS", smtpPass?.trim() || ""),
      ].join("\n")
    : "# SMTP_HOST=\n# SMTP_PORT=587\n# SMTP_USER=\n# SMTP_PASS=";

  const dbLines = ownDb
    ? `# Your own MongoDB (chosen in the installer).\n${envLine("MONGO_URI", mongoUri)}`
    : `# Bundled MongoDB (the "mongo" service in docker-compose.yml).\n${envLine("MONGO_URI", mongoUri)}`;

  const storageLines = ownStorage
    ? [
        "# Your own S3-compatible storage (chosen in the installer). Keep the bucket",
        "# private: files stream through the app at /files/:id, never from storage.",
        s3.endpoint ? envLine("S3_ENDPOINT", s3.endpoint) : "# S3_ENDPOINT is unset: Amazon S3 itself.",
        envLine("S3_BUCKET", s3.bucket),
        envLine("S3_REGION", s3.region),
        envLine("S3_ACCESS_KEY", s3.accessKey),
        envLine("S3_SECRET_KEY", s3.secretKey),
        envLine("S3_FORCE_PATH_STYLE", s3.pathStyle ? "true" : "false"),
      ].join("\n")
    : [
        "# Internal MinIO (S3-compatible). Files are private and stream through the app",
        "# at /files/:id -- there is no public storage endpoint to expose or secure.",
        "S3_ENDPOINT=http://minio:9000",
        "S3_BUCKET=kowloon",
        "S3_REGION=us-east-1",
        envLine("S3_ACCESS_KEY", s3AccessKey),
        envLine("S3_SECRET_KEY", s3SecretKey),
        "S3_FORCE_PATH_STYLE=true",
      ].join("\n");

  const envContent = `# Kowloon -- generated by installer on ${new Date().toISOString()}
# You can edit this file to change settings, then apply them with: docker compose up -d
# ("docker compose restart" does not re-read this file.)
# Values with special characters are in double quotes; inside them, write
# \\ for a backslash, \\" for a quote and \\$ for a dollar sign.

NODE_ENV=production
PORT=3000

# ── Identity ──────────────────────────────────────────────────────────────────
${envLine("DOMAIN", cleanDomain)}
${envLine("SITE_TITLE", cleanTitle)}

# ── Admin account (used on first boot only; safe to remove after setup) ───────
${envLine("ADMIN_EMAIL", adminEmail.trim())}
${envLine("ADMIN_USERNAME", cleanUser)}
${envLine("ADMIN_DISPLAY_NAME", displayName)}
${envLine("ADMIN_PASSWORD", adminPassword)}

# ── Database ──────────────────────────────────────────────────────────────────
${dbLines}

# ── Security ──────────────────────────────────────────────────────────────────
${envLine("JWT_SECRET", jwtSecret)}

# ── File storage ──────────────────────────────────────────────────────────────
${storageLines}

# ── Email (optional -- notifications won't send without this) ─────────────────
${smtpLines}

# ── Workers ───────────────────────────────────────────────────────────────────
# Outbound federation is delivered by the worker-outbox container, so the app
# container must not also poll the outbox queue in-process.
DISABLE_INPROCESS_OUTBOX_WORKER=true
`;

  // ── Compose building blocks ────────────────────────────────────────────────
  // The bundled mongo / minio services exist only when the admin didn't bring
  // their own, and every depends_on names only services that exist. A service
  // with nothing to wait for gets no depends_on block at all (an empty one is
  // invalid).
  const dependsOn = (needs) => {
    const list = needs.filter((n) => (n === "mongo" ? !ownDb : n === "minio" ? !ownStorage : true));
    if (!list.length) return "";
    return "    depends_on:\n" + list.map((n) => `      ${n}:\n        condition: service_healthy\n`).join("");
  };
  const BOTH = ["mongo", "minio"];

  const worker = (name, script, needs) => `
  ${name}:
    image: ${APP_IMAGE}
    restart: unless-stopped
    command: node workers/${script}
    env_file: .env
${dependsOn(needs)}    networks:
      - internal
`;

  const minioService = ownStorage ? "" : `
  # ── Object storage (internal only — files stream through the app) ────────────
  minio:
    # Chainguard's build of MinIO: MinIO stopped publishing its own images
    # (Docker Hub and Quay) in 2026. Same server, settings and data format.
    image: cgr.dev/chainguard/minio:latest
    restart: unless-stopped
    command: server /data --console-address ":9001"
    environment:
      MINIO_ROOT_USER: "\${S3_ACCESS_KEY}"
      MINIO_ROOT_PASSWORD: "\${S3_SECRET_KEY}"
    volumes:
      - minio_data:/data
    healthcheck:
      # No mc or curl in this image; "is it accepting connections" will do.
      test: ["CMD", "bash", "-c", "exec 3<>/dev/tcp/127.0.0.1/9000"]
      interval: 10s
      timeout: 5s
      retries: 5
    networks:
      - internal
`;

  const mongoService = ownDb ? "" : `
  # ── Database ─────────────────────────────────────────────────────────────────
  mongo:
    image: mongo:7
    restart: unless-stopped
    # Mongo keeps a file open per collection and index; Docker's default of
    # 1024 runs out and Mongo crashes (exit 14, "Too many open files").
    ulimits:
      nofile:
        soft: 64000
        hard: 64000
    volumes:
      - mongo_data:/data/db
    healthcheck:
      test: ["CMD", "mongosh", "--eval", "db.adminCommand('ping')"]
      interval: 10s
      timeout: 5s
      retries: 5
    networks:
      - internal
`;

  // ── Shared services snippet (workers + minio + mongo) ──────────────────────
  const sharedServices = `
  # ── Background workers ───────────────────────────────────────────────────────${
    worker("worker-outbox", "outboxPush.js", ["mongo"])}${
    worker("worker-pull", "federationPull.js", ["mongo"])}${
    worker("worker-media", "mediaProcessor.js", BOTH)}${
    worker("worker-backup", "backup.js", BOTH)}${
    minioService}${
    mongoService}`;

  const volumeLines = (extra = []) =>
    [...(ownDb ? [] : ["mongo_data"]), ...(ownStorage ? [] : ["minio_data"]), "uploads", ...extra]
      .map((v) => `  ${v}:`).join("\n");

  const privateBits = [
    ownDb ? null : "Mongo",
    ownStorage ? null : "MinIO",
    "the workers",
  ].filter(Boolean).join(", ").replace(/, ([^,]*)$/, " and $1");

  // ── Write Caddyfile (only when Caddy is managing TLS) ──────────────────────
  const localMode = isLocalName(cleanDomain);
  const caddyContent = `# Managed by Kowloon — do not edit directly.
${localMode
  ? `# Local mode: ${cleanDomain} only exists on your own network, so Caddy signs
# its own certificate (browsers warn once). Reinstall with a public domain to
# get a Let's Encrypt certificate.`
  : "# Caddy will automatically obtain a TLS certificate via Let's Encrypt."}

{
    servers {
        timeouts {
            read_body 120s
        }
    }
}

${cleanDomain} {
${localMode ? "    tls internal\n" : ""}    reverse_proxy app:3000 {
        transport http {
            read_timeout  120s
            write_timeout 120s
        }
    }
}
`;

  // ── Co-host: vhost snippet for the existing stack's Caddy + wiring guide ────
  const vhostBlock = `${cleanDomain} {
    reverse_proxy ${appAlias}:3000 {
        transport http {
            read_timeout  120s
            write_timeout 120s
        }
    }
}
`;

  const coHostReadme = `# Co-hosting ${cleanDomain} behind your existing Kowloon Caddy

This stack has no reverse proxy of its own and publishes no host ports. The
Caddy from the Kowloon server already running on this box will front
${cleanDomain} as well, over the shared "${edgeNet}" docker network.
${privateBits} stay private to this stack.

Run these once, on the box:

1. Create the shared edge network (safe to re-run):
     docker network create ${edgeNet} 2>/dev/null || true

2. Attach your EXISTING Kowloon stack's Caddy to it. In that stack's install
   dir (e.g. ~/kowloon), edit docker-compose.yml:
     - under the "caddy:" service, set:
         networks:
           - internal
           - edge
     - in the top-level "networks:" block at the bottom, add:
         edge:
           external: true
           name: ${edgeNet}

3. Append this block (also saved here as caddy-vhost.caddy) to that stack's
   Caddyfile:

${vhostBlock}
4. Recreate the existing stack's Caddy on the new network:
     cd ~/kowloon && docker compose up -d

5. Start THIS stack (from ${CONFIG_DIR} / this install dir):
     docker network create ${edgeNet} 2>/dev/null || true
     docker compose up -d

Once ${cleanDomain}'s DNS points at this box, Caddy fetches its Let's Encrypt
certificate automatically. Check with:  docker compose logs -f
`;

  // ── Write docker-compose.yml ────────────────────────────────────────────────
  const composeHeader = `# Kowloon — generated by installer on ${new Date().toISOString()}
# Manage with: docker compose up/down/restart/logs

services:`;

  // Co-host: no bundled Caddy, no host ports; the app joins the shared edge
  // network so the existing stack's Caddy can reach it.
  //
  // The app service is named "${appAlias}", NOT "app", on purpose. Docker gives
  // every service its name as a DNS alias on every network it joins. On the
  // shared edge network the existing stack's Caddy resolves "app" to reach its
  // OWN app — so a second service also named "app" would hijack that name and
  // the primary domain would start serving this stack. A unique service name
  // keeps "app" unambiguous for whoever owns it.
  const coHostCompose = `${composeHeader}

  # ── Application (includes web frontend) ─────────────────────────────────────
  # Co-host mode: fronted by the existing Kowloon stack's Caddy over "${edgeNet}".
  # Named "${appAlias}" (not "app") so it doesn't collide with the other stack's
  # "app" on the shared network. See COHOST-SETUP.md for the one-time wiring.
  ${appAlias}:
    image: ${APP_IMAGE}
    restart: unless-stopped
    env_file: .env
${dependsOn(BOTH)}    volumes:
      - uploads:/app/uploads
    networks:
      - internal
      - edge
${sharedServices}
volumes:
${volumeLines()}

networks:
  internal:
    driver: bridge
  edge:
    external: true
    name: ${edgeNet}
`;

  const composeContent = isCoHost
    ? coHostCompose
    : selfManagedSsl
    ? `${composeHeader}

  # ── Application (includes web frontend) ─────────────────────────────────────
  app:
    image: ${APP_IMAGE}
    restart: unless-stopped
    env_file: .env
    ports:
      - "${port}:3000"
${dependsOn(BOTH)}    volumes:
      - uploads:/app/uploads
    networks:
      - internal
${sharedServices}
volumes:
${volumeLines()}

networks:
  internal:
    driver: bridge
`
    : `${composeHeader}

  # ── Application (includes web frontend) ─────────────────────────────────────
  app:
    image: ${APP_IMAGE}
    restart: unless-stopped
    env_file: .env
${dependsOn(BOTH)}    volumes:
      - uploads:/app/uploads
    networks:
      - internal
${sharedServices}
  # ── Reverse proxy + automatic TLS ────────────────────────────────────────────
  caddy:
    image: caddy:2-alpine
    restart: unless-stopped
    ports:
      - "80:80"
      - "443:443"
      - "443:443/udp"
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy_data:/data
      - caddy_config:/config
    depends_on:
      - app
    networks:
      - internal

volumes:
${volumeLines(["caddy_data", "caddy_config"])}

networks:
  internal:
    driver: bridge
`;

  try {
    writeFileSync(join(CONFIG_DIR, ".env"),              envContent,     "utf8");
    if (isCoHost) {
      // No Caddyfile of our own; hand the operator a paste-ready vhost snippet,
      // a wiring guide, and a marker install.sh reads to create the edge network.
      writeFileSync(join(CONFIG_DIR, "caddy-vhost.caddy"), vhostBlock,   "utf8");
      writeFileSync(join(CONFIG_DIR, "COHOST-SETUP.md"),   coHostReadme, "utf8");
      writeFileSync(join(CONFIG_DIR, ".cohost-network"),   edgeNet + "\n", "utf8");
    } else if (!selfManagedSsl) {
      writeFileSync(join(CONFIG_DIR, "Caddyfile"),       caddyContent,   "utf8");
    }
    writeFileSync(join(CONFIG_DIR, "docker-compose.yml"),composeContent, "utf8");
  } catch (err) {
    console.error("Failed to write config files:", err.message);
    return res.status(500).json({ errors: ["Could not write config files: " + err.message] });
  }

  console.log(`Setup complete for ${cleanDomain}. Exiting so install.sh can start the stack.`);
  res.json({
    ok: true,
    domain: cleanDomain,
    selfManagedSsl,
    local: localMode,
    appPort: port,
    coHost: isCoHost,
    edgeNetwork: isCoHost ? edgeNet : undefined,
    appAlias: isCoHost ? appAlias : undefined,
    ownDb,
    ownStorage,
  });

  // Give the response time to reach the browser before the process exits.
  setTimeout(() => process.exit(0), 1500);
});

// ── Start ─────────────────────────────────────────────────────────────────────

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Kowloon installer ready on port ${PORT}`);
});

// ── Helpers ───────────────────────────────────────────────────────────────────

let cachedPublicIp;

// The wizard runs in a container, so os.networkInterfaces() only sees the
// container bridge IP (172.17.x), not the host's public IP — which made the DNS
// check always report a mismatch. Resolve the real public IP instead: prefer
// the value install.sh already detected and passes through, then a public echo
// service (works from inside the container via NAT), then a local interface.
async function getPublicIp() {
  if (cachedPublicIp !== undefined) return cachedPublicIp;

  if (process.env.SERVER_IP?.trim()) {
    cachedPublicIp = process.env.SERVER_IP.trim();
    return cachedPublicIp;
  }

  for (const url of ["https://api.ipify.org", "https://icanhazip.com"]) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 3000);
      const resp = await fetch(url, { signal: ctrl.signal });
      clearTimeout(timer);
      if (resp.ok) {
        const ip = (await resp.text()).trim();
        if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
          cachedPublicIp = ip;
          return ip;
        }
      }
    } catch {}
  }

  cachedPublicIp = getInterfaceIp();
  return cachedPublicIp;
}

function getInterfaceIp() {
  try {
    const ifaces = os.networkInterfaces();
    for (const name of Object.keys(ifaces)) {
      if (name.startsWith("lo")) continue;
      for (const iface of ifaces[name]) {
        if (iface.family === "IPv4" && !iface.internal) return iface.address;
      }
    }
  } catch {}
  return null;
}

// ── .env values ──────────────────────────────────────────────────────────────
// docker compose reads env_file with its own dotenv parser (compose-go):
//   - unquoted values are cut at " #" and have ${VAR} expanded;
//   - single quotes are literal, but a single quote inside can't be written
//     portably;
//   - double quotes take \\ \" \$ \n escapes and expand anything else that
//     starts with $.
// So: plain values stay unquoted (install.sh greps DOMAIN= as-is), and
// anything else goes in double quotes with \ " $ and newlines escaped. Checked
// against docker compose 2.x/5.x with values like  p#a$b=c"d\e ${HOME} 'f' .
const PLAIN_ENV = /^[A-Za-z0-9_.,:/@+%-]*$/;
function envValue(v) {
  const str = String(v ?? "");
  if (PLAIN_ENV.test(str)) return str;
  return '"' + str
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\$/g, "\\$")
    .replace(/\r?\n/g, "\\n") + '"';
}
function envLine(key, value) {
  return `${key}=${envValue(value)}`;
}

// ── Own database ─────────────────────────────────────────────────────────────
// Accepts mongodb:// and mongodb+srv:// strings. If the string names no
// database (nothing after the host, or just "/"), Kowloon's own "kowloon" is
// added; otherwise the database they named is used as-is. Without this the
// driver would quietly use a database called "test".
function normalizeMongoUri(raw) {
  const uri = String(raw ?? "").trim();
  if (!uri) return { error: "Enter your MongoDB connection string." };
  if (!/^mongodb(\+srv)?:\/\//i.test(uri))
    return { error: "The MongoDB connection string must start with mongodb:// or mongodb+srv://." };
  if (/\s/.test(uri)) return { error: "The MongoDB connection string can't contain spaces." };
  const m = uri.match(/^(mongodb(?:\+srv)?:\/\/)([^/?]+)(\/[^?]*)?(\?.*)?$/i);
  if (!m) return { error: "That MongoDB connection string doesn't look right: it needs a host after mongodb://." };
  const [, scheme, hosts, path = "", query = ""] = m;
  const db = path.replace(/^\//, "");
  return { uri: `${scheme}${hosts}/${db || "kowloon"}${query}` };
}

async function testMongo(uri) {
  const host = mongoHosts(uri);
  const client = new MongoClient(uri, {
    serverSelectionTimeoutMS: 8000,
    connectTimeoutMS: 8000,
    socketTimeoutMS: 8000,
  });
  try {
    await client.connect();
    const db = client.db();
    await db.command({ ping: 1 });
    let note = "";
    try {
      const cols = await db.listCollections({}, { nameOnly: true }).toArray();
      if (cols.length) {
        note = ` The database "${db.databaseName}" already has ${cols.length} collection${cols.length === 1 ? "" : "s"} in it -- ` +
          `Kowloon will use it as-is. Use an empty database for a fresh server.`;
      }
    } catch { /* no permission to list -- not a problem */ }
    return { ok: true, database: db.databaseName, message: `Connected to ${host}, database "${db.databaseName}".${note}` };
  } catch (err) {
    return { ok: false, error: mongoError(err, host) };
  } finally {
    await client.close().catch(() => {});
  }
}

function mongoHosts(uri) {
  const m = uri.match(/^mongodb(?:\+srv)?:\/\/(?:[^@/]*@)?([^/?]+)/i);
  return m ? m[1] : "the database";
}

function mongoError(err, host) {
  const text = collectMessages(err);
  if (err?.name === "MongoParseError" || err?.name === "MongoInvalidArgumentError" || err?.name === "MongoAPIError")
    return `That connection string isn't valid: ${err.message}`;
  if (err?.code === 18 || /Authentication failed|auth.*fail|bad auth/i.test(text))
    return `${host} rejected the username or password. Check them (special characters in the password must be URL-encoded, e.g. @ as %40).`;
  if (/querySrv|_mongodb\._tcp/i.test(text))
    return `No MongoDB cluster found at ${host} (the mongodb+srv lookup failed). Check the host name.`;
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(text))
    return `Couldn't find the host ${host}. Check the spelling.`;
  if (/ECONNREFUSED/i.test(text))
    return `${host} refused the connection. Is MongoDB running there, and is the port right?`;
  if (/certificate|SSL|TLS/i.test(text))
    return `Secure connection to ${host} failed: ${err.message}`;
  if (/not authorized|Unauthorized/i.test(text))
    return `Connected, but this user isn't allowed to use that database. Give it the readWrite role on it.`;
  if (err?.name === "MongoServerSelectionError" || /timed out|ETIMEDOUT|timeout/i.test(text))
    return `No answer from ${host} within 8 seconds. Check the host and port, and that the database accepts connections from this server's IP address (on MongoDB Atlas: Network Access).`;
  return `Couldn't connect to ${host}: ${err?.message || err}`;
}

// ── Own file storage ─────────────────────────────────────────────────────────
function normalizeS3(body) {
  const errors = [];
  const endpointRaw = String(body.s3Endpoint ?? "").trim().replace(/\/+$/, "");
  let endpoint = "";
  if (endpointRaw) {
    try {
      const u = new URL(endpointRaw);
      if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error();
      endpoint = endpointRaw;
    } catch {
      errors.push("The storage endpoint must be a web address starting with https:// (or http://), or blank for Amazon S3.");
    }
  }
  const region = String(body.s3Region ?? "").trim() || "us-east-1";
  if (!/^[a-z0-9-]{1,40}$/i.test(region)) errors.push("The storage region should look like us-east-1 (or auto for Cloudflare R2).");
  const bucket = String(body.s3Bucket ?? "").trim();
  if (!bucket) errors.push("Enter your storage bucket name.");
  else if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket))
    errors.push("Bucket names are 3-63 lowercase letters, numbers, dots or hyphens.");
  const accessKey = String(body.s3AccessKey ?? "").trim();
  const secretKey = String(body.s3SecretKey ?? "");
  if (!accessKey) errors.push("Enter your storage access key.");
  if (!secretKey.trim()) errors.push("Enter your storage secret key.");
  const pathStyle = body.s3PathStyle === "on" || body.s3PathStyle === true || body.s3PathStyle === "true";
  return { errors, config: { endpoint, region, bucket, accessKey, secretKey: secretKey.trim(), pathStyle } };
}

async function testS3(cfg) {
  const where = cfg.endpoint || "Amazon S3";
  const client = new S3Client({
    region: cfg.region,
    endpoint: cfg.endpoint || undefined,
    forcePathStyle: cfg.pathStyle,
    credentials: { accessKeyId: cfg.accessKey, secretAccessKey: cfg.secretKey },
    maxAttempts: 1,
    requestHandler: { connectionTimeout: 6000, requestTimeout: 10000 },
  });
  const Bucket = cfg.bucket;
  let created = false;
  try {
    try {
      await client.send(new HeadBucketCommand({ Bucket }));
    } catch (err) {
      const status = err?.$metadata?.httpStatusCode;
      if (status === 404 || err?.name === "NotFound" || err?.name === "NoSuchBucket") {
        try {
          const params = { Bucket };
          if (!cfg.endpoint && cfg.region !== "us-east-1")
            params.CreateBucketConfiguration = { LocationConstraint: cfg.region };
          await client.send(new CreateBucketCommand(params));
          created = true;
        } catch (cerr) {
          if (cerr?.name === "BucketAlreadyOwnedByYou") { /* fine */ }
          else if (cerr?.name === "BucketAlreadyExists")
            return { ok: false, error: `The bucket name "${Bucket}" is taken by someone else. Pick another name.` };
          else if (s3Status(cerr) === 403 || /AccessDenied/i.test(cerr?.name || ""))
            return { ok: false, error: `There's no bucket called "${Bucket}" at ${where}, and these keys aren't allowed to create one. Create it (private) in your storage provider's console, then test again.` };
          else return { ok: false, error: `There's no bucket called "${Bucket}" and creating it failed: ${s3Error(cerr, cfg)}` };
        }
      } else if (status === 403) {
        // HEAD responses carry no error code, so "wrong key" and "no access"
        // look the same. Fall through: the write below says which.
      } else {
        return { ok: false, error: s3Error(err, cfg) };
      }
    }

    const Key = `kowloon-setup-test-${crypto.randomBytes(6).toString("hex")}.txt`;
    try {
      await client.send(new PutObjectCommand({ Bucket, Key, Body: "Kowloon installer test file. Safe to delete.", ContentType: "text/plain" }));
    } catch (err) {
      return { ok: false, error: s3Error(err, cfg, "write a test file to") };
    }
    try {
      await client.send(new DeleteObjectCommand({ Bucket, Key }));
    } catch (err) {
      return { ok: false, error: `Wrote a test file, but couldn't delete it (${s3Error(err, cfg)}). Kowloon needs to delete files too: allow DeleteObject for these keys. The leftover file is ${Key}.` };
    }
    return {
      ok: true,
      created,
      message: created
        ? `Created the bucket "${Bucket}" and wrote and deleted a test file. Check in your provider's console that it's private.`
        : `Reached the bucket "${Bucket}" and wrote and deleted a test file.`,
    };
  } finally {
    client.destroy();
  }
}

function s3Status(err) {
  return err?.$metadata?.httpStatusCode;
}

function s3Error(err, cfg, doing = "reach") {
  const where = cfg.endpoint || "Amazon S3";
  const name = err?.name || err?.Code || "";
  const text = collectMessages(err);
  const status = s3Status(err);
  if (/InvalidAccessKeyId/i.test(name)) return `${where} doesn't recognise that access key.`;
  if (/SignatureDoesNotMatch/i.test(name)) return `The secret key doesn't match the access key.`;
  if (/AuthorizationHeaderMalformed|PermanentRedirect|IllegalLocationConstraint/i.test(name) || status === 301)
    return `The bucket "${cfg.bucket}" is in a different region than "${cfg.region}". Set the region the bucket was created in.`;
  if (/NoSuchBucket/i.test(name) || status === 404) return `There's no bucket called "${cfg.bucket}" at ${where}.`;
  if (/AccessDenied|Forbidden/i.test(name) || status === 403)
    return `Access denied: these keys aren't allowed to ${doing} the bucket "${cfg.bucket}". They need read, write and delete permission on it.`;
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(text))
    return `Couldn't find the host ${hostOf(cfg)}. Check the endpoint${cfg.pathStyle ? "" : " (or try path-style addressing: with it off, the bucket name is added to the host name)"}.`;
  if (/ECONNREFUSED/i.test(text)) return `${hostOf(cfg)} refused the connection. Check the endpoint and port.`;
  if (/certificate|self.signed|SSL|TLS|EPROTO/i.test(text)) return `Secure connection to ${hostOf(cfg)} failed: ${err?.message}`;
  if (/TimeoutError|timed? ?out|ETIMEDOUT|ECONNRESET/i.test(name + " " + text))
    return `No answer from ${hostOf(cfg)} within 10 seconds. Check the endpoint, and that this server can reach it.`;
  if (status === 400 && cfg.endpoint && !cfg.pathStyle)
    return `${hostOf(cfg)} didn't understand the request. Self-hosted storage (MinIO, Ceph, Garage...) usually needs path-style addressing: tick that box and test again.`;
  return `Couldn't ${doing} storage: ${err?.message || name || "unknown error"}${status ? ` (HTTP ${status})` : ""}`;
}

function hostOf(cfg) {
  if (!cfg.endpoint) return `s3.${cfg.region}.amazonaws.com`;
  try { return new URL(cfg.endpoint).host; } catch { return cfg.endpoint; }
}

// Error text plus any nested causes (network errors hide the useful code).
function collectMessages(err) {
  const parts = [];
  const seen = new Set();
  const walk = (e, depth) => {
    if (!e || depth > 5 || seen.has(e)) return;
    seen.add(e);
    if (typeof e === "object") {
      parts.push(e.name, e.code, e.message, e.errno, e.syscall);
      walk(e.cause, depth + 1);
      walk(e.reason, depth + 1);
      if (e.reason?.servers instanceof Map) for (const sd of e.reason.servers.values()) walk(sd?.error, depth + 1);
      if (Array.isArray(e.errors)) e.errors.forEach((x) => walk(x, depth + 1));
    } else parts.push(String(e));
  };
  walk(err, 0);
  return parts.filter(Boolean).join(" | ");
}
