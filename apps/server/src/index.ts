import fs from "node:fs";
import path from "node:path";
import express from "express";
import cors from "cors";
import {
  ensureFoodKnowledge,
  foodClassificationImageDir,
  foodImageDir,
} from "./agent/food-knowledge.js";
import { env, REPO_ROOT } from "./env.js";
import { initDatabase, getDbDriver } from "./db/index.js";
import { runMigrations } from "./db/migrate.js";
import { seedDatabase } from "./db/seed.js";
import { trainAndImportSwiggy } from "./db/import-swiggy.js";
import { trainExternalDatasets } from "./db/train-external.js";
import { createApiRouter } from "./api/routes.js";
import { handleMcpHttpRequest } from "./mcp/server.js";
import { startOrderSimulator, stopOrderSimulator } from "./simulator/order-simulator.js";

export function createExpressApp(isReady: () => boolean = () => true) {
  const app = express();
  const allowedOrigins = new Set(
    [
      ...env.CORS_ORIGIN.split(",").map((s) => s.trim()),
      process.env.APP_URL?.trim(),
      process.env.SITE_URL?.trim(),
      process.env.NEXT_PUBLIC_APP_URL?.trim(),
      process.env.RENDER_EXTERNAL_URL?.trim(),
    ].filter((s): s is string => Boolean(s)),
  );

  app.use(
    cors({
      origin: (origin, cb) => {
        if (!origin || allowedOrigins.has("*") || allowedOrigins.has(origin)) {
          cb(null, true);
          return;
        }
        cb(null, false);
      },
      credentials: true,
      allowedHeaders: ["Content-Type", "Authorization", "Mcp-Session-Id"],
      exposedHeaders: ["Mcp-Session-Id"],
    }),
  );
  app.use(express.json({ limit: "2mb" }));
  app.use((req, res, next) => {
    if (isReady()) {
      next();
      return;
    }
    res.status(503).json({
      ok: false,
      service: "twiggy-genie-server",
      error: "Server is initializing.",
    });
  });
  app.use("/food-images", express.static(foodImageDir()));
  app.use("/food-classification-images", express.static(foodClassificationImageDir()));

  // MCP Streamable HTTP endpoint (authenticated per request via Bearer token)
  app.all("/mcp", handleMcpHttpRequest);

  // REST API & Health
  app.use(createApiRouter());

  // Serve Next.js static export in production (single-port deployment)
  const webOutDir = path.join(REPO_ROOT, "apps", "web", "out");
  if (fs.existsSync(webOutDir)) {
    app.use(express.static(webOutDir));
    app.get(/^(?!\/(?:api|mcp|health|food-images|food-classification-images)(?:\/|$)).*/, (_req, res) => {
      res.sendFile(path.join(webOutDir, "index.html"));
    });
  }

  return app;
}

async function main() {
  let ready = false;
  const app = createExpressApp(() => ready);
  const server = app.listen(env.PORT, "0.0.0.0", () => {
    console.log(`Twiggy Genie server listening on 0.0.0.0:${env.PORT}; initializing database and catalog.`);
  });

  const shutdown = (): void => {
    ready = false;
    stopOrderSimulator();
    server.close(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  try {
    await initDatabase();
    await runMigrations();
    const seedInfo = await seedDatabase();
    if (!env.AUTO_IMPORT_CATALOG) {
      console.log("[catalog] automatic dataset imports are disabled.");
    }
    const swiggyInfo = env.AUTO_IMPORT_CATALOG
      ? await trainAndImportSwiggy().catch((err) => {
          console.warn("[swiggy] auto-import skipped:", err instanceof Error ? err.message : err);
          return { skipped: true, restaurantsImported: 0, dishesImported: 0, vocabTerms: 0 };
        })
      : { skipped: true, restaurantsImported: 0, dishesImported: 0, vocabTerms: 0 };
    const externalInfo = env.AUTO_IMPORT_CATALOG
      ? await trainExternalDatasets().catch((err) => {
          console.warn("[train] external catalog skipped:", err instanceof Error ? err.message : err);
          return { skipped: true, rowsScanned: 0, restaurantsImported: 0, dishesImported: 0, vocabTerms: 0 };
        })
      : { skipped: true, rowsScanned: 0, restaurantsImported: 0, dishesImported: 0, vocabTerms: 0 };
    if (!externalInfo.skipped) {
      console.log(
        `[train] learned from data.json, swiggy.csv, and Zomato files: +${externalInfo.restaurantsImported} restaurants, +${externalInfo.dishesImported} dishes, ${externalInfo.vocabTerms} terms.`,
      );
    }
    ensureFoodKnowledge();
    startOrderSimulator();
    ready = true;
    console.log(
      `Twiggy Genie ready (db=${getDbDriver()}, restaurants=${seedInfo.restaurants + swiggyInfo.restaurantsImported}, dishes=${seedInfo.dishes + swiggyInfo.dishesImported}, mcp=/mcp)`,
    );
  } catch (err) {
    console.error("Server failed to initialize:", err);
    stopOrderSimulator();
    server.close(() => process.exit(1));
  }
}

const isDirectRun =
  process.argv[1] &&
  process.argv[1].replace(/\\/g, "/").endsWith("/src/index.ts") ||
  process.argv[1]?.replace(/\\/g, "/").endsWith("/dist/index.js");

if (isDirectRun) {
  main().catch((err) => {
    console.error("Server failed to start:", err);
    process.exit(1);
  });
}

