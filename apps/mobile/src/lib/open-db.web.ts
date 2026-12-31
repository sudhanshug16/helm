import type { Sql } from "./chat-store";

/** A browser has no database file: it asks the pod each time. */
export const openDb = (): Sql | undefined => undefined;
