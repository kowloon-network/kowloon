// GET /auth/verify-email?token=xxx
// Verifies a user's email address and issues a JWT on success.

import express from "express";
import route from "#routes/utils/route.js";
import { User } from "#schema";

const verifyEmailHandler = route(
  async ({ query, set, setStatus }) => {
    const { token } = query;
    if (!token || typeof token !== "string") {
      setStatus(400);
      set("error", "Missing verification token");
      return;
    }

    const userDoc = await User.findOne({
      emailVerificationToken: token,
      emailVerificationExpires: { $gt: new Date() },
    }).select("id username type profile prefs publicKey circles emailVerified emailVerificationToken emailVerificationExpires");

    if (!userDoc) {
      setStatus(400);
      set("error", "Invalid or expired verification token");
      return;
    }

    userDoc.emailVerified = true;
    userDoc.emailVerificationToken = undefined;
    userDoc.emailVerificationExpires = undefined;
    await userDoc.save();

    // Verifying an address doesn't sign anyone in. It used to return a full
    // login token, so if someone changed their email to a typo, whoever owned
    // that address could click the link and get into the account
    // (2026-11-29 audit). Clients send people to the sign-in page afterwards.
    set("ok", true);
    set("verified", true);
  },
  { allowUnauth: true, label: "VERIFY_EMAIL" }
);

const router = express.Router({ mergeParams: true });
router.get("/verify-email", verifyEmailHandler);
export default router;
