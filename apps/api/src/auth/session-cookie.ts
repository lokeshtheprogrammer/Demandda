import { timingSafeEqual } from "node:crypto";
import { digest } from "./store.js";

export const sessionCookie = "__Host-growth_session";

export function readCookie(header: string | undefined, name: string) {
  const values = header
    ?.split(";")
    .map((item) => item.trim())
    .filter((item) => item.startsWith(name + "="));
  const value = values?.length === 1 ? values[0].slice(name.length + 1) : "";
  return /^[a-zA-Z0-9_-]{43}$/.test(value) ? value : undefined;
}

export const readSessionCookie = (header?: string) =>
  readCookie(header, sessionCookie);
export const csrfToken = (session: string) => digest("csrf:" + session);
export const validCsrf = (session: string, actual: unknown) =>
  typeof actual === "string" &&
  /^[0-9a-f]{64}$/.test(actual) &&
  timingSafeEqual(
    Buffer.from(csrfToken(session), "hex"),
    Buffer.from(actual, "hex"),
  );
