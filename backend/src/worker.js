import { httpServerHandler } from "cloudflare:node";
import { initializePrisma } from "./prismaClient.js";
import { configureOtpRateLimiters } from "./routes/auth.js";
import { sweepStaleReservations } from "./jobs/staleReservationSweep.js";
import "./index.js";

const expressHandler = httpServerHandler({ port: 4000 });

export default {
  fetch(request, workerEnv, ctx) {
    initializePrisma(workerEnv.HYPERDRIVE.connectionString);

    configureOtpRateLimiters(workerEnv);

    return expressHandler(request, workerEnv, ctx);
  },

  scheduled(controller, workerEnv, ctx) {
    initializePrisma(workerEnv.HYPERDRIVE.connectionString);

    ctx.waitUntil(sweepStaleReservations());
  },
};