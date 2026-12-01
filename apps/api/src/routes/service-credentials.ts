import {
  clearServiceCredentials,
  fetchApifyActors,
  fetchDecisionModels,
  getServiceCredentials,
  updateServiceCredentials,
} from "../service-credentials-config.js";
import type { RouterContext } from "./context.js";

export function serviceCredentialsRoutes(ctx: RouterContext) {
  const { deps, authed } = ctx;
  return {
    serviceCredentials: {
      get: authed.serviceCredentials.get.handler(({ context }) =>
        getServiceCredentials(deps, context.actor),
      ),
      update: authed.serviceCredentials.update.handler(({ context, input }) =>
        updateServiceCredentials(deps, context.actor, input),
      ),
      clear: authed.serviceCredentials.clear.handler(({ context, input }) =>
        clearServiceCredentials(deps, context.actor, input),
      ),
      fetchDecisionModels: authed.serviceCredentials.fetchDecisionModels.handler(
        ({ context, input }) => fetchDecisionModels(deps, context.actor, input),
      ),
      fetchApifyActors: authed.serviceCredentials.fetchApifyActors.handler(({ context, input }) =>
        fetchApifyActors(deps, context.actor, input),
      ),
    },
  };
}
