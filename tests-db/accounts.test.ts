/**
 * Registering, signing in and staying signed in, against a real Postgres.
 *
 * Needs Docker; see support.ts.
 */
import { assertEquals } from "std/assert/mod.ts";
import { Readable } from "node:stream";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { call, closeTest, count, dbTest } from "./support.ts";

const { config } = await import("../src/config.ts");
const { UserAccount } = await import("../src/db/models.ts");
const { createAuthMiddleware } = await import("../src/middleware/auth.ts");

const SECRET = config.secretKey as string;
const NAME = "new-user";
const PHRASE = "placeholder-not-a-credential";

const cache = new Map<string, string>();
let expiredNotices = 0;

const auth = createAuthMiddleware({
  redis: {
    get: (key: string) => Promise.resolve(cache.get(key) ?? null),
    set: (key: string, value: string) => {
      cache.set(key, value);
      return Promise.resolve("OK");
    },
    // deno-lint-ignore no-explicit-any
  } as any,
  hashPassword: async (password) => {
    const salt = await bcrypt.genSalt(4);
    return [salt, await bcrypt.hash(password, salt)];
  },
  generateAuthToken: (user, expiresIn) =>
    jwt.sign(
      { id: user.id, lastPasswordChangeTime: user.updatedAt },
      SECRET,
      // deno-lint-ignore no-explicit-any
      { expiresIn } as any,
    ),
  emitTokenExpired: () => expiredNotices++,
});

/** A request the way the server hands one over: headers and a body stream. */
// deno-lint-ignore no-explicit-any
function request(body: unknown, token?: string): any {
  return Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    socket: { remoteAddress: "127.0.0.1" },
  });
}

const register = (username: string, password = PHRASE) =>
  call(auth.registerUser, request({ username, password }));
const login = (username: string, password = PHRASE) =>
  call(auth.authenticateUser, request({ username, password }));

/** Runs a signed-in request; `reached` is what the handler behind it was told. */
async function signedIn(token?: string) {
  // deno-lint-ignore no-explicit-any
  let reached: any = null;
  const answer = await call(
    (req, res) =>
      auth.authenticateRequest(req, res, (data, response, context) => {
        reached = { data, context };
        response.writeHead(200);
        response.end("{}");
      }),
    request({ hello: 1 }, token),
  );
  return { status: answer.status, message: answer.body.message, reached };
}

/** The seed has one user; room for more unless a test says otherwise. */
const accountTest = (name: string, fn: () => Promise<void>) =>
  dbTest(name, async () => {
    const saved = { ...config.registration };
    config.registration.allowed = true;
    config.registration.maxUsers = 15;
    cache.clear();
    expiredNotices = 0;
    try {
      await fn();
    } finally {
      Object.assign(config.registration, saved);
    }
  });

accountTest("accounts - register, sign in, and use the token", async () => {
  assertEquals((await register(NAME)).status, 201);
  const row = await UserAccount.findOne({ where: { username: NAME } });
  assertEquals(row!.passwordHash.includes(PHRASE), false);

  const { status, body } = await login(NAME);
  assertEquals(status, 200);
  assertEquals(body.expiresAt > Date.now() / 1000, true);

  // Once from the database and once from the cache: both must let it through.
  for (const from of ["database", "cache"]) {
    const { status, reached } = await signedIn(body.token);
    assertEquals(status, 200, from);
    assertEquals(reached.data, { hello: 1 });
    assertEquals(reached.context.userId, row!.id);
    assertEquals(reached.context.userName, NAME);
  }
});

accountTest(
  "accounts - a wrong name and a wrong password look the same",
  async () => {
    await register(NAME);
    const wrongPassword = await login(NAME, `${PHRASE}-no`);
    const wrongName = await login("nobody");
    assertEquals(wrongPassword.status, 401);
    assertEquals(wrongPassword, wrongName);
  },
);

accountTest("accounts - registration refuses what it should", async () => {
  const users = () => count("SELECT count(*) AS n FROM user_accounts");
  await register(NAME);
  const before = await users();

  assertEquals((await register(NAME)).status, 409);
  assertEquals((await register("")).status, 400);

  config.registration.maxUsers = before;
  assertEquals((await register("one-too-many")).status, 403);
  config.registration.maxUsers = before + 1;
  config.registration.allowed = false;
  assertEquals((await register("closed")).status, 403);

  assertEquals(await users(), before);
});

accountTest("accounts - whether registration is open", async () => {
  const ask = async (body: unknown) =>
    (await call(auth.isRegistrationAllowed, request(body))).body;
  assertEquals(await ask({ sendStats: false }), { registrationAllowed: true });
  assertEquals(await ask({ sendStats: true }), {
    registrationAllowed: true,
    currentUsers: 1,
    maxUsers: 15,
  });
  config.registration.maxUsers = 1;
  assertEquals(await ask({}), { registrationAllowed: false });
  config.registration.maxUsers = 15;
  config.registration.allowed = false;
  assertEquals(await ask({}), { registrationAllowed: false });
});

accountTest("accounts - a token stops working when it should", async () => {
  await register(NAME);
  const { token } = (await login(NAME)).body;
  const { id } = jwt.decode(token) as { id: string };

  assertEquals((await signedIn()).status, 401);

  const expired = jwt.sign({ id }, SECRET, { expiresIn: -10 });
  assertEquals((await signedIn(expired)).message, "Token expired");
  assertEquals(expiredNotices, 1);

  const forged = await signedIn(jwt.sign({ id }, `${SECRET}-other`));
  assertEquals(forged.reached, null);
  assertEquals(forged.message, "Authentication failed");

  const gone = await signedIn(
    jwt.sign({ id: crypto.randomUUID() }, SECRET),
  );
  assertEquals([gone.status, gone.reached], [404, null]);

  // The cached user now carries a newer change than the token does.
  assertEquals((await signedIn(token)).status, 200);
  const cached = JSON.parse(cache.get(`user:${id}`)!);
  cached.updatedAt = new Date(Date.now() + 60_000).toISOString();
  cache.set(`user:${id}`, JSON.stringify(cached));
  const changed = await signedIn(token);
  assertEquals([changed.status, changed.reached], [401, null]);
});

accountTest("accounts - sockets follow the same rules", async () => {
  await register(NAME);
  const { token } = (await login(NAME)).body;
  const connect = (token: unknown) =>
    auth.authenticateSocket({ handshake: { auth: { token } } } as never);
  const { id } = jwt.decode(token) as { id: string };

  assertEquals(await connect(token), true);
  assertEquals(await connect("not-a-token"), false);
  assertEquals(await connect(undefined), false);
  assertEquals(
    await connect(jwt.sign({ id }, SECRET, { expiresIn: -10 })),
    false,
  );
  assertEquals(
    await connect(jwt.sign({ id: crypto.randomUUID() }, SECRET)),
    false,
  );
});

accountTest("accounts - renewing a token", async () => {
  await register(NAME);
  const row = await UserAccount.findOne({ where: { username: NAME } });
  const renew = (context?: unknown) => call(auth.refreshAuthToken, {}, context);

  const renewed = await renew({ userId: row!.id, userName: NAME });
  assertEquals(renewed.status, 200);
  assertEquals((await signedIn(renewed.body.token)).status, 200);

  assertEquals((await renew()).status, 401);
  assertEquals((await renew({ userId: crypto.randomUUID() })).status, 404);
});

closeTest("close the accounts test connection");
