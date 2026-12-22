import { z } from "zod";
import type { ThreadSummary } from "./types.js";

export const searchInput = z.object({
  profile: z.enum(["api", "official"]),
  archived: z.boolean(),
  term: z.string().trim().max(240),
  folder: z.string().trim().max(1024),
  scope: z.enum(["content", "title"]),
  cursor: z.string().max(4096).optional(),
  since: z.number().finite().optional(),
  until: z.number().finite().optional(),
});
export type SearchInput = z.infer<typeof searchInput>;
export type SearchHit = Pick<ThreadSummary, "id" | "cwd" | "title" | "updatedAt"> & {
  profile: SearchInput["profile"]; snippet: string;
};
export type SearchPage = { hits: SearchHit[]; nextCursor: string | null };
