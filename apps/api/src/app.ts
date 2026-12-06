import "reflect-metadata";
import { readAuthConfig, type AuthConfig } from "./auth/config.js";
import { registerAuth } from "./auth/routes.js";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import {
  ConsoleLogger,
  Controller,
  Get,
  HttpCode,
  Inject,
  Module,
  Optional,
  Req,
  Res,
} from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from "@nestjs/platform-fastify";

type FastifyReplyLike = {
  code: (status: number) => FastifyReplyLike;
  header: (name: string, value: string) => FastifyReplyLike;
  send: (body: unknown) => unknown;
};

@Controller()
class FoundationController {
  constructor(
    @Optional()
    @Inject("AUTH_READINESS_POOL")
    private readonly readinessPool?: Pool,
  ) {}

  @Get("health")
  health() {
    return { status: "ok", service: "demandda-api" };
  }

  @Get("ready")
  @HttpCode(200)
  async readiness(
    @Req() request: { id: string },
    @Res({ passthrough: true }) reply: FastifyReplyLike,
  ) {
    if (!this.readinessPool) {
      reply.code(503).header("Content-Type", "application/problem+json");
      return {
        type: "about:blank",
        title: "Service Unavailable",
        status: 503,
        code: "WORKSPACE_NOT_CONFIGURED",
        detail: "Workspace services are unavailable in this build.",
        requestId: request.id,
      };
    }
    try {
      await this.readinessPool.query("SELECT 1");
      return { status: "ready", service: "demandda-api", database: "ok" };
    } catch {
      reply.code(503).header("Content-Type", "application/problem+json");
      return {
        type: "about:blank",
        title: "Service Unavailable",
        status: 503,
        code: "DATABASE_UNAVAILABLE",
        detail: "Database readiness check failed.",
        requestId: request.id,
      };
    }
  }
}

function createAppModule(readinessPool?: Pool) {
  @Module({
    controllers: [FoundationController],
    providers: [{ provide: "AUTH_READINESS_POOL", useValue: readinessPool }],
  })
  class AppModule {}
  return AppModule;
}

export async function createApp(env: NodeJS.ProcessEnv = process.env) {
  const authConfig: AuthConfig | null = readAuthConfig(env);
  const readinessPool = authConfig
    ? new Pool({
        connectionString: authConfig.databaseUrl,
        max: 2,
        connectionTimeoutMillis: 2000,
      })
    : undefined;
  const adapter = new FastifyAdapter({
    bodyLimit: 64 * 1024,
    requestIdHeader: false,
    trustProxy: env.TRUST_PROXY === "true",
    genReqId: () => randomUUID(),
  });
  const useHsts = authConfig?.appOrigin.startsWith("https://") ?? false;
  adapter.getInstance().addHook("onRequest", (request, reply, done) => {
    reply.header("X-Request-Id", request.id);
    reply.header("Cache-Control", "no-store");
    if (useHsts) {
      reply.header(
        "Strict-Transport-Security",
        "max-age=31536000; includeSubDomains",
      );
    }
    done();
  });
  if (readinessPool) {
    adapter.getInstance().addHook("onClose", async () => {
      await readinessPool.end();
    });
  }

  registerAuth(adapter, authConfig);

  const app = await NestFactory.create<NestFastifyApplication>(
    createAppModule(readinessPool),
    adapter,
    {
      logger: new ConsoleLogger({ json: true }),
    },
  );
  app.setGlobalPrefix("api/v1");
  return app;
}
