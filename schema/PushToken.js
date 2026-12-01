// PushToken — a device's push registration for a user.
//
// `provider` tags HOW the token is delivered so we can swap the backend later
// without a flag day: "expo" goes through Expo's push service now; "native"
// (raw APNs/FCM device token) will go through our own push.kowloon.network
// gateway once it exists. Both can coexist during migration — sendPush routes
// each token to the right backend by its provider.

import mongoose from "mongoose";

const { Schema } = mongoose;

const PushTokenSchema = new Schema({
  userId: { type: String, required: true, index: true },
  // One row per (device, account): a phone signed into two accounts on the
  // same server gets both accounts' notifications. `token` alone used to be
  // unique, so switching accounts moved every push to the newer one
  // (2026-11-29 audit). Compound unique index below.
  token: { type: String, required: true, index: true },
  provider: { type: String, enum: ["expo", "native"], default: "expo" },
  platform: { type: String, enum: ["ios", "android", "web"], default: "android" },
  // The device's language as the app reported it (a BCP 47 tag such as
  // "es-MX"; "" = unknown, e.g. an app build from before this field). Used
  // for push text when the user's prefs.lang is "" (Automatic): sendPush
  // resolves it against the enabled languages at send time, so switching a
  // language on later reaches existing devices without a re-register.
  lang: { type: String, default: "" },
  createdAt: { type: Date, default: Date.now },
  lastSeenAt: { type: Date, default: Date.now },
});

PushTokenSchema.index({ token: 1, userId: 1 }, { unique: true });

export default mongoose.models.PushToken ||
  mongoose.model("PushToken", PushTokenSchema);
