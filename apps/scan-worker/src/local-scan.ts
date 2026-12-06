import type { DatabaseSync } from "node:sqlite";
import {
  recallByKeyword,
  type KeywordRecallRow,
} from "../../../packages/duplicate-detection/src/index.js";

/**
 * 本地单机版巡检候选召回：把服务器版的向量召回替换为 FTS5 关键词召回。
 * 返回结构与现有巡检候选（`RelatedIssueRow`）一致，调用方可直接复用。
 */
export type LocalDuplicateCandidate = KeywordRecallRow;

export function findDuplicateCandidatesLocal(input: {
  database: DatabaseSync;
  repositoryId: string | null;
  text: string;
  limit?: number;
}): LocalDuplicateCandidate[] {
  return recallByKeyword(input.database, {
    text: input.text,
    repositoryId: input.repositoryId,
    ...(input.limit === undefined ? {} : { limit: input.limit }),
  });
}
