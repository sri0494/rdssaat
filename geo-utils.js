// geo-utils.js — geospatial helpers + geofence settings (flat structure)
// Distance = Haversine on the WGS-84 mean radius. Accurate to well under a metre at the 500 m scale
// the geofence works at, so no PostGIS dependency is needed.
const EARTH_RADIUS_M = 6371008.8;
const toRad = (d) => (d * Math.PI) / 180;

function haversineM(lat1, lng1, lat2, lng2) {
  const dLat = toRad(lat2 - lat1), dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(a)));
}

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
function validLatLng(lat, lng) {
  return isNum(lat) && isNum(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
}
// Rough India bounding box — catches swapped lat/lng and typos when importing office coordinates.
function inIndia(lat, lng) { return lat >= 6 && lat <= 38 && lng >= 68 && lng <= 98; }

function euclidean(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) { const d = a[i] - b[i]; s += d * d; }
  return Math.sqrt(s);
}

// Same scoring the existing browser flow uses: match% = (1 - distance) * 100, pass at >= 70.
const faceMatchPercent = (dist) => Math.max(0, (1 - dist) * 100);

const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };

// All geofence policy in one place, read from env on each call (so changes apply after a restart).
function geoConfig() {
  const mode = String(process.env.GEOFENCE_MODE || 'optional').toLowerCase();
  return {
    // off      → geofenced flow hidden/disabled, old attendance works as before
    // optional → both flows available (pilot)         [default]
    // enforced → ONLY the geofenced flow; the old POST /api/attendance is refused
    mode: ['off', 'optional', 'enforced'].includes(mode) ? mode : 'optional',
    defaultRadiusM: 500,
    maxAccuracyM: num(process.env.GEO_MAX_ACCURACY_M, 100),
    accuracyMode: process.env.GEO_ACCURACY_MODE === 'strict' ? 'strict' : 'threshold', // strict: distance + accuracy <= radius
    maxLocationAgeSec: num(process.env.GEO_MAX_LOCATION_AGE_SEC, 180),
    verifyTtlMin: num(process.env.GEO_VERIFY_TTL_MIN, 10),
    faceMinPercent: num(process.env.FACE_MATCH_MIN_PERCENT, 70),
    faceMaxTries: num(process.env.GEO_FACE_MAX_TRIES, 5),
    livenessRequired: String(process.env.LIVENESS_REQUIRED || 'true').toLowerCase() !== 'false',
    // after this many liveness scans that failed (server-counted) the employee may ask for a supervisor-review exception
    livenessExceptionAfter: num(process.env.LIVENESS_EXCEPTION_AFTER, 2),
    // extra face templates per employee (beard / haircut / glasses) and how different a new sample may be from the enrolled face
    faceSamplesMax: num(process.env.FACE_SAMPLES_MAX, 5),
    faceSampleMaxDistance: num(process.env.FACE_SAMPLE_MAX_DISTANCE, 0.6),
    duplicateWindowMin: num(process.env.GEO_DUPLICATE_WINDOW_MIN, 10),
    maxAttemptsPer10Min: num(process.env.GEO_MAX_ATTEMPTS_10MIN, 30),
  };
}

module.exports = { haversineM, validLatLng, inIndia, euclidean, faceMatchPercent, geoConfig, isNum };
