const Journey = require('../models/Journey');
const { geocode } = require('../services/geocodeService');
const { getRoutes } = require('../services/osrmService');
const { getWeightsForProfile, scoreRoute } = require('../services/sensoryScore');
const { findNearbyQuietPlaces } = require('../services/overpassService');

// Average speeds (m/s) used to estimate walking time from distance,
// since OSRM (driving profile) only gives us a car-based duration.
// ~5 km/h walking.
const WALKING_SPEED_MPS = 1.39;

// Human-readable label for OSRM's maneuver type + modifier, e.g.
// type="turn", modifier="left" -> "Turn left".
// Kept here (not on the frontend) so the backend owns the single
// source of truth for what a "step" means, matching how distance/
// duration/scoring are also computed server-side.
function labelForManeuver(maneuver) {
  const typeLabels = {
    turn: 'Turn',
    'new name': 'Continue onto',
    depart: 'Head out',
    arrive: 'Arrive at destination',
    merge: 'Merge',
    roundabout: 'Enter roundabout',
    'roundabout turn': 'At the roundabout, turn',
    fork: 'Keep',
    'end of road': 'At the end of the road, turn',
    continue: 'Continue',
  };

  const base = typeLabels[maneuver.type] || 'Continue';
  return maneuver.modifier ? `${base} ${maneuver.modifier}` : base;
}

// Flattens OSRM's legs[].steps[] into a single flat array of simple
// turn-by-turn instructions, used by NavigationScreen for live
// turn-by-turn guidance during the trip.
function extractSteps(route) {
  if (!route.legs) return [];

  return route.legs.flatMap((leg) =>
    (leg.steps || [])
      // OSRM includes a final zero-distance "arrive" step at the end
      // of each leg; keep it (NavigationScreen uses it to detect
      // arrival), but skip any truly empty/duplicate steps.
      .filter((step) => step.maneuver)
      .map((step) => ({
        instruction: `${step.maneuver.type}${
          step.maneuver.modifier ? ' ' + step.maneuver.modifier : ''
        }`,
        label: labelForManeuver(step.maneuver),
        roadName: step.name || null,
        distanceMeters: Math.round(step.distance),
        durationSeconds: Math.round(step.duration),
        // OSRM gives [lng, lat] — kept as-is here; NavigationScreen
        // already expects [lng, lat] and converts internally.
        coordinates: step.maneuver.location,
      }))
  );
}

function buildScoredRoutes(routes, weights) {
  return routes
    .map((route, idx) => {
      const { totalScore, segments } = scoreRoute(route.geometry, weights);
      return {
        id: idx,
        distanceMeters: Math.round(route.distance),
        // Both estimates included so the frontend can toggle instantly,
        // no need to refetch per mode.
        durationSecondsDriving: Math.round(route.duration),
        durationSecondsWalking: Math.round(route.distance / WALKING_SPEED_MPS),
        sensoryScore: totalScore,
        geometry: route.geometry,
        segments,
        steps: extractSteps(route), // <-- turn-by-turn data for NavigationScreen
      };
    })
    .sort((a, b) => a.sensoryScore - b.sensoryScore);
}

// Mongoose stores preferences as camelCase (avoidCrowds, avoidNoise, ...)
// while the sensory scoring engine expects snake_case keys - this bridges the two.
function toSnakeCasePreferences(prefs = {}) {
  return {
    avoid_crowds: prefs.avoidCrowds,
    avoid_noise: prefs.avoidNoise,
    avoid_bright_lights: prefs.avoidBrightLights,
    avoid_construction: prefs.avoidConstruction,
    prefer_parks: prefs.preferParks,
    prefer_safe_routes: prefs.preferSafeRoutes,
  };
}

// POST /api/routes/plan
// Body: { source, destination, profile, preferences }
// Works for guests too; if a Bearer token is present (req.user), the
// journey is saved to history for that user.
exports.planRoute = async (req, res) => {
  const { source, destination, profile, preferences } = req.body;

  if (!source || !destination) {
    return res.status(400).json({ error: 'source and destination are required' });
  }

  try {
    const sourceCoords = await geocode(source);
    const destCoords = await geocode(destination);

    const rawRoutes = await getRoutes(sourceCoords, destCoords);
    const weights = getWeightsForProfile(profile, toSnakeCasePreferences(preferences || {}));
    const scoredRoutes = buildScoredRoutes(rawRoutes, weights);

    const best = scoredRoutes[0];
    const alternatives = scoredRoutes.slice(1);

    let nearbyQuietPlaces = [];
    try {
      nearbyQuietPlaces = await findNearbyQuietPlaces(destCoords.lat, destCoords.lng);
    } catch (placesErr) {
      console.warn('Could not fetch nearby quiet places:', placesErr.message);
    }

    let journeyId = null;
    if (req.user) {
      const journey = await Journey.create({
        user: req.user.id,
        sourceText: source,
        destinationText: destination,
        sourceLat: sourceCoords.lat,
        sourceLng: sourceCoords.lng,
        destinationLat: destCoords.lat,
        destinationLng: destCoords.lng,
        sensoryScore: best.sensoryScore,
        travelTimeSeconds: best.durationSecondsDriving,
        distanceMeters: best.distanceMeters,
      });
      journeyId = journey._id;
    }

    res.json({
      journeyId,
      recommendedRoute: best,
      alternativeRoutes: alternatives,
      nearbyQuietPlaces,
      explanation: `This route was chosen for a ${profile || 'General User'} profile because it has the lowest estimated sensory load (score: ${best.sensoryScore}), balancing traffic, crowd density, noise, brightness, construction and weather along the way.`,
    });
  } catch (err) {
    console.error('Route planning error:', err.message);
    res.status(500).json({ error: err.message || 'Could not plan a route for these locations' });
  }
};

// POST /api/routes/reevaluate
// Simulates the "Agentic AI" step: given the user's current position,
// re-checks conditions and recommends whether to reroute.
// Body: { journeyId?, currentLat, currentLng, destination, profile, preferences }
exports.reevaluateRoute = async (req, res) => {
  const { journeyId, currentLat, currentLng, destination, profile, preferences } = req.body;

  if (currentLat === undefined || currentLng === undefined || !destination) {
    return res.status(400).json({ error: 'currentLat, currentLng and destination are required' });
  }

  try {
    const destCoords = await geocode(destination);
    const rawRoutes = await getRoutes({ lat: currentLat, lng: currentLng }, destCoords);
    const weights = getWeightsForProfile(profile, toSnakeCasePreferences(preferences || {}));
    const scoredRoutes = buildScoredRoutes(rawRoutes, weights);

    res.json({
      journeyId: journeyId || null,
      updatedRoute: scoredRoutes[0],
      alternatives: scoredRoutes.slice(1),
      rerouted: true,
    });
  } catch (err) {
    console.error('Route re-evaluation error:', err.message);
    res.status(500).json({ error: err.message || 'Could not re-evaluate the route' });
  }
};

// GET /api/routes/history (protected)
exports.getHistory = async (req, res) => {
  try {
    const journeys = await Journey.find({ user: req.user.id })
      .sort({ createdAt: -1 })
      .limit(50)
      .select('sourceText destinationText sensoryScore travelTimeSeconds distanceMeters createdAt');
    res.json({ journeys });
  } catch (err) {
    console.error('History fetch error:', err.message);
    res.status(500).json({ error: 'Could not fetch journey history' });
  }
};