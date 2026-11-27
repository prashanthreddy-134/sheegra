
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return Response.json({
        status: "ok",
        message: "Sheegra Worker is running",
      });
    }

    if (url.pathname === "/db-health") {
      if (!env.HYPERDRIVE?.connectionString) {
        return Response.json(
          { status: "error", message: "Hyperdrive binding missing" },
          { status: 500 }
        );
      }

      const adapter = new PrismaPg({
        connectionString: env.HYPERDRIVE.connectionString,
      });

      const prisma = new PrismaClient({ adapter });

      try {
        await prisma.$queryRaw`SELECT 1`;

        return Response.json({
          status: "ok",
          database: "connected",
          provider: "Neon PostgreSQL via Hyperdrive",
        });
      } catch (error) {
        return Response.json(
          {
            status: "error",
            message: "Database connection failed",
            detail: error.message,
          },
          { status: 500 }
        );
      } finally {
        await prisma.$disconnect();
      }
    }

    return Response.json(
      { error: "Not found" },
      { status: 404 }
    );
  },
};
