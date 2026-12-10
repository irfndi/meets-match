const TO_RAD = Math.PI / 180;

/**
 * Great-circle distance in km. The haversine term `a` is clamped to
 * [0, 1]: for near-antipodal points float rounding can push it
 * slightly above 1, and `sqrt(1 - a)` would otherwise produce NaN
 * distances that poison match scoring.
 */
export function haversineDistanceKm(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  const R = 6371; // Earth radius in km
  const dLat = (lat2 - lat1) * TO_RAD;
  const dLon = (lon2 - lon1) * TO_RAD;
  const lat1Rad = lat1 * TO_RAD;
  const lat2Rad = lat2 * TO_RAD;
  const aRaw =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.sin(dLon / 2) *
      Math.sin(dLon / 2) *
      Math.cos(lat1Rad) *
      Math.cos(lat2Rad);
  const a = Math.min(1, Math.max(0, aRaw));
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}
