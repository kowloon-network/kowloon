import express from "express";
import authorize from "./authorize.js";
import token from "./token.js";
import exchange from "./exchange.js";
import grants from "./grants.js";
import revoke from "./revoke.js";

const router = express.Router({ mergeParams: true });

// Cross-server sign-in is SWITCHED OFF (Josh, 2026-11-29: "weird and clunky
// and obviously prone to failure points"). Remote users see public data and
// do everything else through their own server. The handlers are kept so the
// feature can be brought back deliberately; nothing mints codes or tokens.
const off = (_req, res) =>
  res.status(410).json({ error: "Signing in from another server isn't available." });
router.all("/authorize", off);
router.use("/token", off);
router.all("/exchange", off);
void authorize; void token; void exchange;
router.get("/grants", grants); // local session required — list active grants
router.post("/revoke", revoke); // local session required — revoke one domain's grant

export default router;
