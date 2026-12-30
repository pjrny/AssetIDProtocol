import { createHandler } from "./index";
import { linguaMortalisRoutes } from "./lingua-mortalis";
import { patronjourneyProfileRoutes } from "./patronjourney-profile";
import { backfillVisualRoute, extractAndStore, visualIdentifyRoute } from "./visual-recognition";

/** Phase 2 entry point: Phase 1 handler + optional visual recognition. */
export default createHandler({
  extraRoutes: [linguaMortalisRoutes, patronjourneyProfileRoutes, visualIdentifyRoute, backfillVisualRoute],
  afterRegister: (env) => (assetId, file) => extractAndStore(assetId, file, env),
});
