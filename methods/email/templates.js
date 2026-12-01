// methods/email/templates.js
// HTML email templates for invite and password reset emails.
//
// The words come from the shared phrasebook (@kowloon/client locales,
// email.*) in the recipient's language: every template takes `lang`
// (default English; see languageFor() in #methods/i18n). The markup stays
// here.

import { getSetting } from "#methods/settings/cache.js";
import { t, isRtl, DEFAULT_LANGUAGE } from "#methods/i18n/index.js";

// English keeps the plain <html> it always had; other languages say which
// they are (and their direction) so mail clients render them right.
function htmlTag(lang) {
  if (!lang || lang === DEFAULT_LANGUAGE) return "<html>";
  return `<html lang="${lang}"${isRtl(lang) ? ' dir="rtl"' : ""}>`;
}

function baseLayout(siteName, domain, content, lang = DEFAULT_LANGUAGE) {
  return `<!DOCTYPE html>
${htmlTag(lang)}
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <style>
    body { font-family: sans-serif; background: #f4f4f5; margin: 0; padding: 32px 16px; }
    .card { background: #fff; border-radius: 8px; max-width: 520px; margin: 0 auto; padding: 40px; }
    h1 { font-size: 22px; margin: 0 0 16px; color: #111; }
    p { font-size: 15px; line-height: 1.6; color: #444; margin: 0 0 16px; }
    .btn { display: inline-block; background: #2563eb; color: #fff; text-decoration: none;
           padding: 12px 24px; border-radius: 6px; font-size: 15px; font-weight: 600; }
    .muted { font-size: 13px; color: #888; margin-top: 24px; border-top: 1px solid #e5e7eb; padding-top: 16px; }
    code { background: #f4f4f5; padding: 2px 6px; border-radius: 4px; font-size: 14px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${siteName}</h1>
    ${content}
    <p class="muted">${t(lang, "email.footer", { site: siteName, domain })}</p>
  </div>
</body>
</html>`;
}

export function inviteEmail({ inviteUrl, email, welcomeMessage, note, lang = DEFAULT_LANGUAGE }) {
  const domain = getSetting("domain") || "localhost";
  const siteName = getSetting("profile")?.name || "Kowloon";

  const greeting = welcomeMessage
    ? `<p>${welcomeMessage}</p>`
    : `<p>${t(lang, "email.invite.intro", { site: siteName })}</p>`;

  const noteHtml = note ? `<p><em>${note}</em></p>` : "";

  const content = `
    ${greeting}
    ${noteHtml}
    <p>${t(lang, "email.invite.body", { email })}</p>
    <p><a class="btn" href="${inviteUrl}">${t(lang, "email.invite.button")}</a></p>
    <p>${t(lang, "email.copyLink")}<br><code>${inviteUrl}</code></p>
  `;

  return {
    subject: t(lang, "email.invite.subject", { site: siteName }),
    html: baseLayout(siteName, domain, content, lang),
  };
}

export function verificationEmail({ verifyUrl, lang = DEFAULT_LANGUAGE }) {
  const domain = getSetting("domain") || "localhost";
  const siteName = getSetting("profile")?.name || "Kowloon";

  const content = `
    <p>${t(lang, "email.verify.intro", { site: siteName })}</p>
    <p>${t(lang, "email.verify.body")}</p>
    <p><a class="btn" href="${verifyUrl}">${t(lang, "email.verify.button")}</a></p>
    <p>${t(lang, "email.copyLink")}<br><code>${verifyUrl}</code></p>
    <p>${t(lang, "email.verify.ignore")}</p>
  `;

  return {
    subject: t(lang, "email.verify.subject", { site: siteName }),
    html: baseLayout(siteName, domain, content, lang),
  };
}

// The archive lives on the server; it's downloaded from Settings ->
// Maintenance while signed in as an admin. (The old email linked straight
// to the download, which can't work from a mail client: it needs sign-in.)
export function backupReadyEmail({ pageUrl, kind = 'full', size, lang = DEFAULT_LANGUAGE }) {
  const domain = getSetting("domain") || "localhost";
  const siteName = getSetting("profile")?.name || "Kowloon";
  const what = kind === 'database' ? 'database' : 'full';

  const content = `
    <p>${t(lang, `email.backupReady.${what}${size ? 'Size' : ''}`, { site: siteName, size })}</p>
    <p>${t(lang, "email.backupReady.where")}</p>
    <p><a class="btn" href="${pageUrl}">${t(lang, "email.backupReady.button")}</a></p>
    <p>${t(lang, "email.backupReady.keepCopy")}</p>
  `;

  return {
    subject: t(lang, "email.backupReady.subject", { site: siteName }),
    html: baseLayout(siteName, domain, content, lang),
  };
}

export function exportReadyEmail({ pageUrl, days = 7, lang = DEFAULT_LANGUAGE }) {
  const domain = getSetting("domain") || "localhost";
  const siteName = getSetting("profile")?.name || "Kowloon";

  const content = `
    <p>${t(lang, "email.exportReady.intro", { site: siteName })}</p>
    <p>${t(lang, "email.exportReady.body", { count: days })}</p>
    <p><a class="btn" href="${pageUrl}">${t(lang, "email.exportReady.button")}</a></p>
    <p>${t(lang, "email.exportReady.warning")}</p>
  `;

  return {
    subject: t(lang, "email.exportReady.subject", { site: siteName }),
    html: baseLayout(siteName, domain, content, lang),
  };
}

export function backupFailedEmail({ pageUrl, kind = 'full', scheduled = false, error, lang = DEFAULT_LANGUAGE }) {
  const domain = getSetting("domain") || "localhost";
  const siteName = getSetting("profile")?.name || "Kowloon";
  const what = kind === 'database' ? 'Database' : 'Full';
  const introKey = scheduled ? `scheduled${what}` : what.toLowerCase();
  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  const content = `
    <p>${t(lang, `email.backupFailed.${introKey}`, { site: siteName })}</p>
    <p>${t(lang, "email.backupFailed.error")}<br><code>${esc(error)}</code></p>
    <p>${t(lang, scheduled ? "email.backupFailed.retryScheduled" : "email.backupFailed.retry")}</p>
    <p><a class="btn" href="${pageUrl}">${t(lang, "email.backupFailed.button")}</a></p>
  `;

  return {
    subject: t(lang, "email.backupFailed.subject", { site: siteName }),
    html: baseLayout(siteName, domain, content, lang),
  };
}

export function passwordResetEmail({ resetUrl, lang = DEFAULT_LANGUAGE }) {
  const domain = getSetting("domain") || "localhost";
  const siteName = getSetting("profile")?.name || "Kowloon";

  const content = `
    <p>${t(lang, "email.reset.intro", { site: siteName })}</p>
    <p>${t(lang, "email.reset.body")}</p>
    <p><a class="btn" href="${resetUrl}">${t(lang, "email.reset.button")}</a></p>
    <p>${t(lang, "email.copyLink")}<br><code>${resetUrl}</code></p>
    <p>${t(lang, "email.reset.ignore")}</p>
  `;

  return {
    subject: t(lang, "email.reset.subject", { site: siteName }),
    html: baseLayout(siteName, domain, content, lang),
  };
}
