// methods/parse/normalizeLocation.js
//
// One place that turns whatever a client sends as a location into the
// GeoPoint shape the schemas store ({ name, type: "Point", coordinates:
// [lng, lat] }), or null for "no location".
//
// Accepts: a plain string; { name, lat, lon } (numbers or numeric strings,
// with or without type:"Place"); an existing GeoPoint; { name } alone.
// A name with no coordinates is stored at [0, 0] -- the long-standing
// convention for typed place names. Before 2026-11-29 a { type:"Place",
// name } object (a typed, not picked, place on web) passed through
// unconverted and failed validation, so the post never published.

const num = (v) => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN);

export default function normalizeLocation(loc) {
  if (loc === null || loc === undefined || loc === "") return null;
  if (typeof loc === "string") {
    const name = loc.trim();
    return name ? { name, type: "Point", coordinates: [0, 0] } : null;
  }
  if (typeof loc !== "object") return null;

  const name = typeof loc.name === "string" ? loc.name.trim() : "";
  let lng = NaN;
  let lat = NaN;
  if (Array.isArray(loc.coordinates) && loc.coordinates.length === 2) {
    [lng, lat] = loc.coordinates.map(num);
  } else {
    lat = num(loc.lat ?? loc.latitude);
    lng = num(loc.lon ?? loc.lng ?? loc.longitude);
  }
  const valid = Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
  if (valid) return { name, type: "Point", coordinates: [lng, lat] };
  return name ? { name, type: "Point", coordinates: [0, 0] } : null;
}
