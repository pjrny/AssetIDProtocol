import { createHandler, type Env } from "./index";
import { linguaMortalisRoutes } from "./lingua-mortalis";
import { likenessRoutes, purgeExpiredLikeness } from "./likeness";
import { patronjourneyProfileRoutes } from "./patronjourney-profile";
import { backfillVisualRoute, extractAndStore, visualIdentifyRoute } from "./visual-recognition";

/** Phase 2 entry point: Phase 1 handler + optional visual recognition. */
const handler = createHandler({
  extraRoutes: [linguaMortalisRoutes, patronjourneyProfileRoutes, likenessRoutes, visualIdentifyRoute, backfillVisualRoute],
  afterRegister: (env) => (assetId, file) => extractAndStore(assetId, file, env),
});

export default {
  fetch: handler.fetch,
  queue: handler.queue,
  scheduled: async (_event: ScheduledEvent, env: Env) => {
    await purgeExpiredLikeness(env);
  },
};
