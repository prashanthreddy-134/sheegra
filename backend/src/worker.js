import { env } from "cloudflare:workers";
import { httpServerHandler } from "cloudflare:node";
import { initializePrisma } from "./prismaClient.js";
import "./index.js";

initializePrisma(env.HYPERDRIVE.connectionString);

export default httpServerHandler({ port: 4000 });
