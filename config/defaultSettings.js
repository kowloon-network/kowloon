// /config/defaultSettings.js
// Each entry: { value, summary, to, canEdit, ui: { type, label, group, order, options? } }
// to: @public | @server | @admin | @private  (read visibility)
// canEdit: @public | @server | @admin | @private  (write permission)
//
// ui.type values:
//   text | textarea | boolean | number | select | multiselect |
//   email | url | color | json | markdown | image | redacted

import crypto from "crypto";

const defaultSettings = (ctx) => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

  return {
    // ── Server identity ──────────────────────────────────────────────────────
    actorId: {
      value: ctx.domain ? `@${ctx.domain}` : null,
      summary: "Canonical server actor ID. Set automatically — do not edit.",
      to: "@public",
      canEdit: "@private",
      ui: { type: "redacted", label: "Server Actor ID", group: "server", order: 10 },
    },

    domain: {
      value: ctx.domain,
      summary: "The fully-qualified domain name this server is reachable at.",
      to: "@public",
      canEdit: "@admin",
      ui: { type: "text", label: "Domain", group: "server", order: 1 },
    },

    adminEmail: {
      value: ctx.adminEmail,
      summary: "Contact email address for server administration.",
      to: "@admin",
      canEdit: "@admin",
      ui: { type: "email", label: "Admin Email", group: "server", order: 2 },
    },

    adminCircle: {
      value: "",
      summary: "ID of the circle whose members have server admin privileges. Managed automatically.",
      to: "@admin",
      canEdit: "@private",
      ui: { type: "redacted", label: "Admin Circle ID", group: "server", order: 11 },
    },

    modCircle: {
      value: "",
      summary: "ID of the circle whose members have server moderator privileges. Managed automatically.",
      to: "@admin",
      canEdit: "@private",
      ui: { type: "redacted", label: "Moderator Circle ID", group: "server", order: 12 },
    },

    // ── Appearance ───────────────────────────────────────────────────────────
    profile: {
      value: {
        name: ctx.siteTitle,
        subtitle: "My brand new Kowloon server",
        description:
          "<p>This is a new Kowloon server. It's going to be a great place for me and my community to share ideas!</p>",
        location: {
          name: "Kowloon Walled City, Hong Kong",
          type: "Place",
          latitude: "22.332222",
          longitude: "114.190278",
        },
        // /logo.png is a real bundled asset (already the app's own fallback
        // icon elsewhere, e.g. Header.jsx) — the old default here,
        // /images/icons/server.png, was never actually shipped anywhere in
        // the repo, so a fresh install's og:image/twitter:image 404'd until
        // an admin uploaded a real custom icon.
        icon: "/logo.png",
        image: "",
        urls: ctx.domain ? [`https://${ctx.domain}`] : [],
      },
      summary: "Public-facing server profile (name, description, icon, etc.).",
      to: "@public",
      canEdit: "@admin",
      ui: { type: "json", label: "Server Profile", group: "appearance", order: 1 },
    },

    // Blurred + darkened background image for the Discover screen. Auto-generated
    // from the server hero image (profile.image), or a solid Klein-blue fallback
    // when no hero is set. Later an admin can upload a dedicated image; the same
    // generator bakes in blur + a legibility gradient and stores the file URL here.
    discoverBackground: {
      value: "",
      summary: "Background image for the Discover screen (auto-generated: blurred + darkened).",
      to: "@public",
      canEdit: "@admin",
      ui: { type: "image", label: "Discover Background", group: "appearance", order: 2 },
    },

    reactEmojis: {
      value: [
        { name: "Like",    emoji: "👍" },
        { name: "Laugh",   emoji: "😂" },
        { name: "Love",    emoji: "❤️" },
        { name: "Sad",     emoji: "😭" },
        { name: "Angry",   emoji: "🤬" },
        { name: "Shocked", emoji: "😮" },
        { name: "Puke",    emoji: "🤮" },
      ],
      summary: "Emoji reactions available to users. Each entry: { name, emoji }.",
      to: "@public",
      canEdit: "@admin",
      ui: { type: "json", label: "React Emojis", group: "appearance", order: 2 },
    },

    // ── Users & defaults ─────────────────────────────────────────────────────
    defaultPronouns: {
      value: {
        subject: "they",
        object: "them",
        possAdj: "their",
        possPro: "theirs",
        reflexive: "themselves",
      },
      summary: "Default pronouns pre-filled when a new user registers.",
      to: "@public",
      canEdit: "@admin",
      ui: { type: "json", label: "Default Pronouns", group: "users", order: 1 },
    },

    // ── Uploads ──────────────────────────────────────────────────────────────
    // Error reporting for the WEB frontend. Deliberately a server setting
    // rather than a build-time VITE_ var: Kowloon is self-hosted software,
    // so every operator must be able to point the browser client at their
    // OWN error tracker (or leave it empty for none) without rebuilding the
    // image. Served via /config.json and read at startup by the frontend.
    // The server's own reporting is separate -- that's the SENTRY_DSN env
    // var, see methods/utils/errorReporting.js.
    // A DSN is a publishable key: it necessarily ships inside the JS bundle,
    // so @public read visibility is correct and not a leak.
    errorReportingDsn: {
      value: "",
      summary:
        "Sentry/GlitchTip DSN for browser error reporting. Leave empty to disable. Self-hosters should use their own.",
      to: "@public",
      canEdit: "@admin",
      ui: {
        type: "url",
        label: "Browser Error Reporting DSN",
        group: "integrations",
        order: 20,
      },
    },

    maxUploadSize: {
      value: 100,
      summary: "Maximum allowed file upload size in megabytes.",
      to: "@public",
      canEdit: "@admin",
      ui: {
        type: "number",
        label: "Max Upload Size (MB)",
        group: "uploads",
        order: 1,
        options: { min: 1, max: 2048, step: 1 },
      },
    },

    // ── Moderation ───────────────────────────────────────────────────────────
    blockedCircle: {
      value: "",
      summary: "ID of the server's Blocked circle (banned people, blocked servers). Managed automatically.",
      to: "@admin",
      canEdit: "@private",
      ui: { type: "redacted", label: "Blocked Circle ID", group: "moderation", order: 90 },
    },

    defederatedCircle: {
      value: "",
      summary: "ID of the server's Defederated circle (servers cut off completely). Managed automatically.",
      to: "@admin",
      canEdit: "@private",
      ui: { type: "redacted", label: "Defederated Circle ID", group: "moderation", order: 91 },
    },

    // Emails and email domains that can't be used to sign up, change an
    // account's email, or receive an individual invite. Admin-only. Each
    // entry: { value, note, addedAt }. Managed from Moderation > Emails.
    bannedEmails: {
      value: [],
      summary: "Banned email addresses.",
      to: "@admin",
      canEdit: "@admin",
    },

    bannedEmailDomains: {
      value: [],
      summary: "Banned email domains.",
      to: "@admin",
      canEdit: "@admin",
    },

    rules: {
      value: [
        {
          id: "treat-people-well",
          text: "**Treat people like people.** Disagree with ideas as hard as you want. Don't dehumanize, insult, or pile on the person holding them.",
          html: "<p><strong>Treat people like people.</strong> Disagree with ideas as hard as you want. Don't dehumanize, insult, or pile on the person holding them.</p>",
        },
        {
          id: "no-harassment",
          text: "**No harassment.** No targeted abuse, threats, stalking, or campaigns meant to drive someone off the platform. Repeatedly contacting someone who's asked you to stop is harassment, circle-based or not.",
          html: "<p><strong>No harassment.</strong> No targeted abuse, threats, stalking, or campaigns meant to drive someone off the platform. Repeatedly contacting someone who's asked you to stop is harassment, circle-based or not.</p>",
        },
        {
          id: "no-discrimination",
          text: "**No discrimination or hate.** No content that attacks, demeans, or incites hatred against people for who they are — race, ethnicity, nationality, religion, caste, sex, gender identity, sexual orientation, disability, or age.",
          html: "<p><strong>No discrimination or hate.</strong> No content that attacks, demeans, or incites hatred against people for who they are — race, ethnicity, nationality, religion, caste, sex, gender identity, sexual orientation, disability, or age.</p>",
        },
        {
          id: "no-doxxing",
          text: "**No doxxing or non-consensual exposure.** Don't share someone's private information, location, or intimate images without their consent, regardless of where you got them.",
          html: "<p><strong>No doxxing or non-consensual exposure.</strong> Don't share someone's private information, location, or intimate images without their consent, regardless of where you got them.</p>",
        },
        {
          id: "be-honest",
          text: "**Be honest about who you are.** No impersonating another person or organization to deceive. Parody and satire are fine when they're obviously what they are.",
          html: "<p><strong>Be honest about who you are.</strong> No impersonating another person or organization to deceive. Parody and satire are fine when they're obviously what they are.</p>",
        },
        {
          id: "no-illegal-content",
          text: "**No illegal content.** This one isn't a judgment call: no child sexual abuse material, no credible incitement to violence, no content illegal under the law governing this server.",
          html: "<p><strong>No illegal content.</strong> This one isn't a judgment call: no child sexual abuse material, no credible incitement to violence, no content illegal under the law governing this server.</p>",
        },
        {
          id: "no-manipulation",
          text: "**Don't manipulate the network.** No spam, no fake accounts, no coordinated inauthentic behavior designed to make something look more popular, more organic, or more credible than it is.",
          html: "<p><strong>Don't manipulate the network.</strong> No spam, no fake accounts, no coordinated inauthentic behavior designed to make something look more popular, more organic, or more credible than it is.</p>",
        },
        {
          id: "federation-courtesy",
          text: "**Federation is a courtesy, not a loophole.** Being on a different server from someone doesn't license behavior you'd be removed for locally. Server owners can and will block servers that become a vector for abuse.",
          html: "<p><strong>Federation is a courtesy, not a loophole.</strong> Being on a different server from someone doesn't license behavior you'd be removed for locally. Server owners can and will block servers that become a vector for abuse.</p>",
        },
        {
          id: "accountable-moderation",
          text: "**Moderation here is a person, not a policy engine.** This server's admin makes the judgment calls, can explain their reasoning, and can be appealed to. If that relationship breaks down, you're free to take your identity elsewhere — nothing here locks you in.",
          html: "<p><strong>Moderation here is a person, not a policy engine.</strong> This server's admin makes the judgment calls, can explain their reasoning, and can be appealed to. If that relationship breaks down, you're free to take your identity elsewhere — nothing here locks you in.</p>",
        },
      ],
      summary:
        "Community rules new users must acknowledge at registration. Each entry: { id, text (markdown), html }. The html is rendered server-side on save.",
      to: "@public",
      canEdit: "@admin",
      ui: { type: "rules", label: "Community Rules", group: "moderation", order: 3 },
    },

    flagOptions: {
      value: {
        spam: {
          label: "Spam",
          description: "Unwanted commercial or repetitive content, including unsolicited ads and link farming.",
        },
        harassment: {
          label: "Harassment or Bullying",
          description: "Targeted insults, abusive behavior, or attempts to intimidate or shame an individual or group.",
        },
        hate_speech: {
          label: "Hate Speech",
          description: "Content that attacks or demeans people based on race, ethnicity, national origin, religion, gender, sexual orientation, disability, or other protected characteristics.",
        },
        threats: {
          label: "Threats or Violence",
          description: "Direct or implied threats of harm, or encouragement of violence against individuals or groups.",
        },
        // No "sexually explicit content" reason by default (Josh, 2026-12-06):
        // a server may allow adult content, so reporting it isn't a given. An
        // admin whose server forbids it can add one back here, e.g.
        //   sexual_content: { label: "Sexually Explicit Content",
        //     description: "Pornography or sexually graphic material." },
        // Child sexual exploitation is NEVER allowed anywhere -- keep it.
        child_exploitation: {
          label: "Child Sexual Exploitation",
          description: "Any sexual or exploitative content involving children or minors. This category is handled with the highest urgency.",
        },
        self_harm: {
          label: "Self-Harm or Suicide",
          description: "Content that promotes, depicts, or encourages self-injury, eating disorders, or suicide.",
        },
        misinformation: {
          label: "Misinformation",
          description: "False or misleading claims, including medical, scientific, or civic misinformation that could cause harm.",
        },
        illegal: {
          label: "Illegal Goods or Services",
          description: "Content promoting unlawful activity such as drugs, weapons, counterfeit goods, or other regulated items.",
        },
        impersonation: {
          label: "Impersonation",
          description: "Accounts or content misrepresenting someone else's identity, organization, or brand in a misleading or deceptive way.",
        },
        terrorism: {
          label: "Terrorism or Extremism",
          description: "Content that promotes terrorist organizations, violent extremist groups, or recruitment for such activity.",
        },
        graphic_violence: {
          label: "Graphic Violence or Gore",
          description: "Excessively violent or gory content intended to shock or disturb.",
        },
        other: {
          label: "Other",
          description: "Anything objectionable not covered by the categories above.",
        },
      },
      summary: "Available reasons users can select when flagging content for moderation.",
      to: "@public",
      canEdit: "@admin",
      ui: { type: "json", label: "Flag/Report Options", group: "moderation", order: 2 },
    },

    // ── Email ────────────────────────────────────────────────────────────────
    emailServer: {
      value: {
        protocol: "smtp",
        host: ctx.smtpHost || "localhost",
        port: ctx.smtpPort || 587,
        username: ctx.smtpUser || "",
        password: ctx.smtpPass || "",
        // Optional: the address outgoing mail is sent From. Left blank,
        // sendEmail() falls back to `username` (the SMTP login), which is
        // always deliverable since it's the address the relay actually
        // authenticates as. Only set this to something else if that other
        // address is also authorized to send through this SMTP account
        // (e.g. another verified address on the same Mailgun domain) --
        // otherwise mail lands in spam (From domain won't match the
        // relay's DKIM/SPF-signing domain).
        from: "",
      },
      summary: "Outbound SMTP email server configuration.",
      to: "@admin",
      canEdit: "@admin",
      ui: { type: "json", label: "Email Server", group: "email", order: 1 },
    },

    // On by default for NEW servers (Josh, 2026-12): a confirmed address is
    // the only way to reach someone for a password reset or a moderation
    // notice. init.js only inserts missing settings, so existing servers
    // keep whatever they have stored. Needs working SMTP (emailServer) or
    // self-registered people can't confirm; admin-created accounts and the
    // installer's admin are marked verified and are unaffected. Set
    // REQUIRE_EMAIL_VERIFICATION=false before first boot to start with it off.
    requireEmailVerification: {
      // ctx override: REQUIRE_EMAIL_VERIFICATION=false (string from env, or a boolean).
      value: !(ctx.requireEmailVerification === false || /^(false|0|no|off)$/i.test(String(ctx.requireEmailVerification ?? ""))),
      summary: "Require new users to verify their email address before they can log in.",
      to: "@admin",
      canEdit: "@admin",
      ui: { type: "boolean", label: "Require Email Verification", group: "email", order: 2 },
    },

    // ── Maintenance ──────────────────────────────────────────────────────────
    gcRetentionDays: {
      value: 30,
      summary: "Days to retain soft-deleted objects before the nightly GC job permanently removes them and their associated files.",
      to: "@admin",
      canEdit: "@admin",
      ui: {
        type: "number",
        label: "Deleted Content Retention (days)",
        group: "maintenance",
        order: 1,
        options: { min: 1, max: 365, step: 1 },
      },
    },

    // Automatic backups -- off by default; an admin turns them on in
    // Settings -> Maintenance (methods/backup/manage.js). They use disk
    // space, so it's the admin's (or the host's) call.
    autoBackup: {
      value: { database: "off", full: "off", keep: 7, hour: 3 },
      summary: "Automatic backups: how often to back up the database and everything (off, daily, weekly), how many of each to keep, and the hour (UTC) they run.",
      to: "@admin",
      canEdit: "@admin",
      ui: {
        type: "json",
        label: "Automatic Backups",
        group: "maintenance",
        order: 2,
      },
    },

    // ── Media processing ─────────────────────────────────────────────────────
    mediaProcessor: {
      value: 'local',
      summary: 'Media processing backend. "local" uses Sharp + FFmpeg on this server. "remote" forwards to a dedicated processor URL.',
      to: '@admin',
      canEdit: '@admin',
      ui: { type: 'select', label: 'Media Processor', group: 'media', order: 1,
            options: [{ value: 'local', label: 'Local (Sharp + FFmpeg)' }, { value: 'remote', label: 'Remote processor' }] },
    },

    mediaProcessorUrl: {
      value: '',
      summary: 'URL of the remote media processor endpoint. Required when mediaProcessor is "remote".',
      to: '@admin',
      canEdit: '@admin',
      ui: { type: 'url', label: 'Processor URL', group: 'media', order: 2 },
    },

    mediaProcessorSecret: {
      value: '',
      summary: 'Shared secret for authenticating requests to the remote media processor.',
      to: '@admin',
      canEdit: '@admin',
      ui: { type: 'redacted', label: 'Processor Secret', group: 'media', order: 3 },
    },

    // ── Integrations ────────────────────────────────────────────────────────
    geocodingUrl: {
      value: "https://nominatim.openstreetmap.org",
      summary: "Base URL for the forward/reverse geocoding service. Must be compatible with the Nominatim API. Defaults to the public Nominatim instance; replace with a self-hosted Nominatim or Photon instance if preferred.",
      to: "@public",
      canEdit: "@admin",
      ui: { type: "url", label: "Geocoding Service URL", group: "integrations", order: 1 },
    },

    // ── Security / keys (read-only) ──────────────────────────────────────────
    publicKey: {
      value: publicKey,
      summary: "Server RSA public key (PEM). Generated automatically — do not edit.",
      to: "@public",
      canEdit: "@private",
      ui: { type: "redacted", label: "Server Public Key", group: "security", order: 1 },
    },

    privateKey: {
      value: privateKey,
      summary: "Server RSA private key (PEM). Never exposed via API.",
      to: "@private",
      canEdit: "@private",
      ui: { type: "redacted", label: "Server Private Key", group: "security", order: 2 },
    },
  };
};

export default defaultSettings;
