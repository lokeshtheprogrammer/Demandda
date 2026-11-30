import "reflect-metadata";
import { readAuthConfig } from "./auth/config.js";
import { registerAuth } from "./auth/routes.js";
import { randomUUID } from "node:crypto";
import {
  ConsoleLogger,
  Controller,
  Get,
  Header,
  HttpCode,
  Module,
  Req,
} from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from "@nestjs/platform-fastify";

@Controller()
class FoundationController {
  @Get("health")
  health() {
    return { status: "ok", service: "demandda-api" };
  }

  @Get("ready")
  @HttpCode(503)
  @Header("Content-Type", "application/problem+json")
  readiness(@Req() request: { id: string }) {
    return {
      type: "about:blank",
      title: "Service Unavailable",
      status: 503,
      code: "WORKSPACE_NOT_CONFIGURED",
      detail: "Workspace services are unavailable in this build.",
      requestId: request.id,
    };
  }
}

@Module({ controllers: [FoundationController] })
class AppModule {}

export async function createApp(env: NodeJS.ProcessEnv = process.env) {
  const adapter = new FastifyAdapter({
    bodyLimit: 64 * 1024,
    requestIdHeader: false,
    genReqId: () => randomUUID(),
  });
  adapter.getInstance().addHook("onRequest", (request, reply, done) => {
    reply.header("X-Request-Id", request.id);
    reply.header("Cache-Control", "no-store");
    done();
  });

  registerAuth(adapter, readAuthConfig(env));

  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    adapter,
    {
      logger: new ConsoleLogger({ json: true }),
    },
  );
  app.setGlobalPrefix("api/v1");
  return app;
}
