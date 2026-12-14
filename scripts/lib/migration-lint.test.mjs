import { describe, expect, it } from "vitest";
import { classifyMigrationSql, lintMigrations, readJournalTags, readMetadata } from "./migration-lint.mjs";
import { readFileSync } from "node:fs";
import { MIGRATIONS_DIR } from "./migration-lint.mjs";
import { join } from "node:path";

const kind = (sql) => classifyMigrationSql(sql).kind;

describe("classifyMigrationSql", () => {
  it.each([
    'CREATE TABLE "a" ("id" uuid PRIMARY KEY);',
    'CREATE TABLE "a" ("id" uuid);\n--> statement-breakpoint\nCREATE UNIQUE INDEX "a_idx" ON "a" ("id");',
    'ALTER TABLE "t" ADD COLUMN "c" text;',
    'ALTER TABLE "t" ADD COLUMN "c" boolean NOT NULL DEFAULT false;',
    'CREATE INDEX "i" ON "t" ("c");',
  ])("additive: %s", (sql) => expect(kind(sql)).toBe("additive"));

  it.each([
    'DROP TABLE "t";',
    'ALTER TABLE "t" DROP COLUMN "c";',
    'ALTER TABLE "t" RENAME COLUMN "a" TO "b";',
    'ALTER TABLE "t" ALTER COLUMN "c" SET NOT NULL;',
    'ALTER TABLE "t" ALTER COLUMN "c" TYPE integer;',
    'ALTER TABLE "t" ADD COLUMN "c" text NOT NULL;',
    'ALTER TABLE "t" ADD COLUMN "c" uuid REFERENCES "u"("id");',
    'ALTER TABLE "t" ADD CONSTRAINT "k" CHECK ("c" > 0);',
    'CREATE UNIQUE INDEX "u" ON "t" ("c");',
    'UPDATE "t" SET "c" = NULL;',
  ])("breaking: %s", (sql) => expect(kind(sql)).toBe("breaking"));
});

describe("lintMigrations", () => {
  const sql = { "0001_a": "CREATE TABLE a (id int);", "0002_b": "DROP TABLE a;" };
  const run = (metadata, newTags = []) =>
    lintMigrations({ tags: ["0001_a", "0002_b"], metadata, readSql: (tag) => sql[tag], newTags });

  it("passes when declarations match the SQL", () => {
    expect(run({ migrations: { "0001_a": "additive", "0002_b": "breaking" }, allowBreaking: [] })).toEqual([]);
  });
  it("fails on an undeclared migration", () => {
    expect(run({ migrations: { "0001_a": "additive" }, allowBreaking: [] }).join()).toContain("0002_b");
  });
  it("fails when additive is claimed for a destructive migration", () => {
    expect(run({ migrations: { "0001_a": "additive", "0002_b": "additive" }, allowBreaking: [] }).join()).toContain("破坏性");
  });
  it("fails on a newly added breaking migration unless acknowledged", () => {
    const metadata = { migrations: { "0001_a": "additive", "0002_b": "breaking" }, allowBreaking: [] };
    expect(run(metadata, ["0002_b"]).join()).toContain("三个版本");
    expect(run({ ...metadata, allowBreaking: ["0002_b"] }, ["0002_b"])).toEqual([]);
  });
});

describe("repository migrations", () => {
  it("are all declared consistently", () => {
    expect(
      lintMigrations({
        tags: readJournalTags(),
        metadata: readMetadata(),
        readSql: (tag) => readFileSync(join(MIGRATIONS_DIR, `${tag}.sql`), "utf8"),
      }),
    ).toEqual([]);
  });
});
