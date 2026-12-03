import type { FastifyAdapter } from "@nestjs/platform-fastify";
import type { IdentityStore } from "./store.js";
import { readSessionCookie } from "./session-cookie.js";
import { call, errors, type Result } from "./ai-routes.js";

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

export type StreamOptions = {
  tickMs: number;
  heartbeatMs: number;
  maxMs: number;
};

export const defaultStreamOptions: StreamOptions = {
  tickMs: 2000,
  heartbeatMs: 15000,
  maxMs: 10 * 60 * 1000,
};

type Budget = {
  periodStart: string;
  limitMicro: string | null;
  committedMicro: string;
};
type Run = {
  id: string;
  status: string;
  reservedMicro: string;
  actualMicro: string | null;
  fenceToken: number;
  createdAt: string;
};
type Snapshot = { budget: Budget; runs: Run[] };

// Live run and budget updates for one workspace. The stream is read-only and
// tenant-bound: every poll goes through the guarded `list` operation, so a
// revoked member or another tenant's workspace id gets the same 404 as a read.
//
// `?events=N` (1..20) bounds the stream to N events, so a client can take a
// single snapshot and close. Without it the stream runs until `maxMs` elapses.
export function registerAiStream(
  adapter: FastifyAdapter,
  store: IdentityStore | null,
  origin?: string,
  options: StreamOptions = defaultStreamOptions,
) {
  const server = adapter.getInstance();
  server.route<{ Params: { id: string }; Querystring: { events?: string } }>({
    method: "GET",
    url: "/api/v1/workspaces/:id/ai/stream",
    async handler(request, reply) {
      const session = readSessionCookie(request.headers.cookie);
      if (!store || !session)
        return reply.code(401).send({ code: "UNAUTHENTICATED" });
      // A cross-site read carries a foreign Origin; reject it.
      if (
        request.headers.origin !== undefined &&
        request.headers.origin !== origin
      )
        return reply.code(403).send({ code: "CSRF_REJECTED" });
      if (!uuid.test(request.params.id))
        return reply.code(404).send({ code: "WORKSPACE_NOT_FOUND" });
      const workspaceId = request.params.id;

      const bounded = request.query.events !== undefined;
      const bound = bounded ? Number(request.query.events) : Infinity;
      if (bounded && (!Number.isInteger(bound) || bound < 1 || bound > 20))
        return reply.code(422).send({ code: "INVALID_AI" });

      let first: Result;
      try {
        first = await call(store, session, workspaceId, "list", null, null);
      } catch {
        return reply.code(503).send({ code: "AI_SERVICE_UNAVAILABLE" });
      }
      if ("code" in first)
        return reply.code(errors[first.code] ?? 422).send(first);

      reply.hijack();
      const raw = reply.raw;
      raw.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });

      const timers: NodeJS.Timeout[] = [];
      let sent = 0;
      let busy = false;
      let finished = false;
      let lastKey = "";

      const finish = (reason: string) => {
        if (finished) return;
        finished = true;
        for (const timer of timers) clearInterval(timer);
        raw.write(`event: end\ndata: ${JSON.stringify({ reason })}\n\n`);
        raw.end();
      };
      const emit = (event: string, data: unknown) => {
        if (finished) return;
        raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        sent += 1;
        if (sent >= bound) finish("bounded");
      };
      const keyOf = (snapshot: Snapshot) =>
        JSON.stringify([
          snapshot.budget.committedMicro,
          snapshot.budget.limitMicro,
          snapshot.runs.map((run) => [run.id, run.status, run.actualMicro]),
        ]);

      const initial = (first as { data: Snapshot }).data;
      lastKey = keyOf(initial);
      emit("snapshot", initial);
      if (finished) return;

      // The response closes when the client disconnects; stop polling then.
      raw.on("close", () => finish("client_closed"));
      timers.push(
        setInterval(() => {
          if (busy || finished) return;
          busy = true;
          call(store, session, workspaceId, "list", null, null)
            .then((next) => {
              if (finished) return;
              if ("code" in next) {
                raw.write(
                  `event: error\ndata: ${JSON.stringify({ code: next.code })}\n\n`,
                );
                finish("error");
                return;
              }
              const snapshot = (next as { data: Snapshot }).data;
              const key = keyOf(snapshot);
              if (key !== lastKey) {
                lastKey = key;
                emit("runs", snapshot);
              }
            })
            .catch(() => finish("error"))
            .finally(() => {
              busy = false;
            });
        }, options.tickMs),
      );
      timers.push(
        setInterval(() => {
          if (!finished) raw.write(": heartbeat\n\n");
        }, options.heartbeatMs),
      );
      timers.push(
        setTimeout(
          () => finish("timeout"),
          options.maxMs,
        ) as unknown as NodeJS.Timeout,
      );
    },
  });
}
