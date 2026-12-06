import type { FastifyAdapter } from "@nestjs/platform-fastify";
import { digest, type IdentityStore } from "./store.js";
import { readSessionCookie } from "./session-cookie.js";
import { call, errors, type Result } from "./ai-routes.js";
import { callChat, chatErrors } from "./chat-routes.js";

// Read-only task progress through the guarded workspace_ai_tasks function.
async function callTasks(
  store: IdentityStore,
  session: string,
  workspaceId: string,
): Promise<Result> {
  const { rows } = await store.pool.query<{ result: Result }>(
    "SELECT workspace_ai_tasks($1,$2::uuid) AS result",
    [digest(session), workspaceId],
  );
  return rows[0].result;
}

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
type ChatProposal = { id: string; status: string };
type ChatMessage = { id: string; proposals: ChatProposal[] };
type ChatSnapshot = { messages: ChatMessage[] };

// Reads the run snapshot and the chat transcript together, both through guarded
// functions, so the tenant and role checks run on every poll.
async function readBoth(
  store: IdentityStore,
  session: string,
  workspaceId: string,
): Promise<{ runs: Result; chat: Result; tasks: Result }> {
  const [runs, chat, tasks] = await Promise.all([
    call(store, session, workspaceId, "list", null, null),
    callChat(store, session, workspaceId, "list_chat", null, null),
    callTasks(store, session, workspaceId),
  ]);
  return { runs, chat, tasks };
}

type AgentTask = { id: string; status: string };
type TaskSnapshot = { tasks: AgentTask[] };

const taskKeyOf = (snapshot: TaskSnapshot) =>
  JSON.stringify(snapshot.tasks.map((task) => [task.id, task.status]));

const chatKeyOf = (snapshot: ChatSnapshot) =>
  JSON.stringify(
    snapshot.messages.map((message) => [
      message.id,
      message.proposals.map((proposal) => [proposal.id, proposal.status]),
    ]),
  );

// Live run, budget and chat updates for one workspace. The stream is read-only
// and tenant-bound: every poll goes through guarded functions, so a revoked
// member or another tenant's workspace id gets the same 404 as a read.
//
// `?events=N` (1..20) bounds the stream to N events, so a client can take a
// single snapshot and close. Without it the stream runs until `maxMs` elapses.
// Events: `snapshot` (budget and runs), `runs` (changed runs), `chat` (the
// transcript with its typed proposals, sent when a message or decision changes),
// `agent_task` (task progress for the workspace, sent when a task changes).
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

      let first: { runs: Result; chat: Result; tasks: Result };
      try {
        first = await readBoth(store, session, workspaceId);
      } catch {
        return reply.code(503).send({ code: "AI_SERVICE_UNAVAILABLE" });
      }
      if ("code" in first.runs)
        return reply.code(errors[first.runs.code] ?? 422).send(first.runs);
      if ("code" in first.chat)
        return reply.code(chatErrors[first.chat.code] ?? 422).send(first.chat);
      if ("code" in first.tasks)
        return reply.code(errors[first.tasks.code] ?? 422).send(first.tasks);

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
      let lastChatKey = "";
      let lastTaskKey = "";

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

      const initial = (first.runs as { data: Snapshot }).data;
      const initialChat = (first.chat as { data: ChatSnapshot }).data;
      const initialTasks = (first.tasks as { data: TaskSnapshot }).data;
      lastKey = keyOf(initial);
      lastChatKey = chatKeyOf(initialChat);
      lastTaskKey = taskKeyOf(initialTasks);
      emit("snapshot", initial);
      if (finished) return;
      emit("chat", initialChat);
      if (finished) return;
      emit("agent_task", initialTasks);
      if (finished) return;

      // The response closes when the client disconnects; stop polling then.
      raw.on("close", () => finish("client_closed"));
      timers.push(
        setInterval(() => {
          if (busy || finished) return;
          busy = true;
          readBoth(store, session, workspaceId)
            .then((next) => {
              if (finished) return;
              for (const result of [next.runs, next.chat, next.tasks]) {
                if ("code" in result) {
                  raw.write(
                    `event: error\ndata: ${JSON.stringify({ code: result.code })}\n\n`,
                  );
                  finish("error");
                  return;
                }
              }
              const snapshot = (next.runs as { data: Snapshot }).data;
              const key = keyOf(snapshot);
              if (key !== lastKey) {
                lastKey = key;
                emit("runs", snapshot);
              }
              const chat = (next.chat as { data: ChatSnapshot }).data;
              const chatKey = chatKeyOf(chat);
              if (chatKey !== lastChatKey) {
                lastChatKey = chatKey;
                emit("chat", chat);
              }
              const tasks = (next.tasks as { data: TaskSnapshot }).data;
              const taskKey = taskKeyOf(tasks);
              if (taskKey !== lastTaskKey) {
                lastTaskKey = taskKey;
                emit("agent_task", tasks);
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
