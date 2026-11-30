// routes/discover/index.js
// GET /discover/feed -- the Discover FEED: a seeded, mostly-random mix of
// posts, groups, circles, people, media rows and curated picks the viewer
// isn't already reading. Signed-out viewers get the public version.
//
// (Not to be confused with GET /discovery -- routes/discovery -- the curated
// shelves, whose items this feed mixes in as "picks".)
//
// Query: seed (int), anchor (ISO time), page (0-based), limit (default 20).
// No params = a fresh shuffle anchored at now; clients echo `next` to page.
// All the logic lives in methods/discover/feed.js.

import express from "express";
import route from "../utils/route.js";
import getDiscoverFeed from "#methods/discover/feed.js";

const router = express.Router({ mergeParams: true });

router.get(
  "/feed",
  route(async ({ req, query, user, set }) => {
    const protocol = req.headers["x-forwarded-proto"] || "https";
    const out = await getDiscoverFeed({ viewerId: user?.id || null, query, protocol });
    set("seed", out.seed);
    set("anchor", out.anchor);
    set("page", out.page);
    set("next", out.next);
    set("items", out.items);
  })
);

export default router;
