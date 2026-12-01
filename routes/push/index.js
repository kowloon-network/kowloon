// routes/push — device push-token registration.
//   POST /push/register    { token, provider?, platform?, lang? }  (auth)
//   POST /push/unregister  { token }                                (auth)
//
// The mobile app registers its push token here on login and removes it on
// logout. `provider` tags the delivery backend ("expo" now, "native" later);
// see schema/PushToken.js and methods/push/send.js. `lang` is the device's
// language (BCP 47 tag), used for push text when the user's prefs.lang is
// Automatic; the app re-registers on every start and language change, so it
// stays current. A register without `lang` (older app builds) leaves the
// stored value alone.

import express from "express";
import route from "../utils/route.js";
import { PushToken } from "#schema";
import { cleanLanguageTag } from "#methods/push/send.js";

const router = express.Router({ mergeParams: true });

function requireAuth(user, setStatus, set) {
  if (!user?.id) {
    setStatus(401);
    set("error", "Authentication required");
    return false;
  }
  return true;
}

// POST /push/register
router.post(
  "/register",
  route(async ({ body, user, set, setStatus }) => {
    if (!requireAuth(user, setStatus, set)) return;

    const token = typeof body?.token === "string" ? body.token.trim() : "";
    const provider = body?.provider === "native" ? "native" : "expo";
    const platform = ["ios", "android", "web"].includes(body?.platform)
      ? body.platform
      : "android";
    const lang = cleanLanguageTag(body?.lang);

    if (!token) {
      setStatus(400);
      return set("error", "token is required");
    }

    // One row per (device, account), so every account signed in on this
    // phone keeps getting its notifications. Signing an account out
    // removes only its row (/push/unregister).
    await PushToken.findOneAndUpdate(
      { token, userId: user.id },
      {
        $set: {
          provider,
          platform,
          lastSeenAt: new Date(),
          ...(lang !== null ? { lang } : {}),
        },
        $setOnInsert: { createdAt: new Date() },
      },
      { upsert: true }
    );

    set("ok", true);
  })
);

// POST /push/unregister
router.post(
  "/unregister",
  route(async ({ body, user, set, setStatus }) => {
    if (!requireAuth(user, setStatus, set)) return;

    const token = typeof body?.token === "string" ? body.token.trim() : "";
    if (!token) {
      setStatus(400);
      return set("error", "token is required");
    }

    await PushToken.deleteOne({ token, userId: user.id });
    set("ok", true);
  })
);

export default router;
