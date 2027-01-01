/**
 * The schema `initializeDatabase` leaves behind, against a real Postgres.
 *
 * It runs on every boot, so whatever it adds twice it adds forever: a
 * deployment collected 271 copies of the same unique index on usernames.
 */
import { assertEquals, assertRejects } from "std/assert/mod.ts";
import { closeTest, count, dbTest, sequelize } from "./support.ts";

const { initializeDatabase, UserAccount } = await import(
  "../src/db/models.ts"
);

const USERNAME_INDEXES = `
  SELECT count(*) AS n FROM pg_index i
  JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
  WHERE i.indrelid = 'user_accounts'::regclass
    AND a.attname = 'username' AND i.indisunique`;

const ALL_INDEXES =
  "SELECT count(*) AS n FROM pg_indexes WHERE schemaname = 'public'";

async function assertUsernamesStayUnique() {
  const fields = { username: "twice", passwordHash: "h", passwordSalt: "s" };
  // deno-lint-ignore no-explicit-any
  await UserAccount.create(fields as any);
  await assertRejects(
    // deno-lint-ignore no-explicit-any
    () => UserAccount.create(fields as any),
    Error,
    "Validation error",
  );
}

dbTest("booting again adds no indexes", async () => {
  await initializeDatabase();
  const before = await count(ALL_INDEXES);
  await initializeDatabase();
  await initializeDatabase();

  assertEquals(await count(ALL_INDEXES), before);
  assertEquals(await count(USERNAME_INDEXES), 1);
  await assertUsernamesStayUnique();
});

dbTest("a boot removes the copies earlier versions left", async () => {
  for (const suffix of ["", "1", "2", "17"]) {
    await sequelize.query(
      `ALTER TABLE user_accounts
         ADD CONSTRAINT user_accounts_legacy_username_key${suffix}
         UNIQUE (username)`,
    );
  }
  const users = await count("SELECT count(*) AS n FROM user_accounts");

  await initializeDatabase();

  assertEquals(await count(USERNAME_INDEXES), 1);
  assertEquals(await count("SELECT count(*) AS n FROM user_accounts"), users);
  await assertUsernamesStayUnique();
});

closeTest("close the schema test connection");
