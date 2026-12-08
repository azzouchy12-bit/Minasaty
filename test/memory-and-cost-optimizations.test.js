"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");

test("Dockerfile and package.json configure bounded V8 heap and MALLOC_ARENA_MAX=2", () => {
  const dockerfile = fs.readFileSync(path.join(root, "Dockerfile"), "utf8");
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  assert.match(dockerfile, /ENV MALLOC_ARENA_MAX=2/);
  assert.match(dockerfile, /--max-old-space-size=384/);
  assert.match(pkg.scripts.start, /--max-old-space-size=384/);
});

test("server.js cleans chat reactions on history clear and wires idle-only memory watchdog", () => {
  const server = fs.readFileSync(path.join(root, "server.js"), "utf8");
  assert.match(
    server,
    /function clearClassroomChatHistory\(level\)[\s\S]*?chatReactionsByMessage\.delete\(entry\.id\)/
  );
  assert.match(server, /MEMORY_WATCHDOG/);
  assert.match(server, /activeTeachersByLevel\.size === 0/);
  assert.match(server, /publicInviteRooms\.size === 0/);
});

test("sessionAuth and authMiddleware bound in-memory caches with periodic pruning", () => {
  const sessionAuth = fs.readFileSync(path.join(root, "utils/sessionAuth.js"), "utf8");
  const authMiddleware = fs.readFileSync(path.join(root, "middleware/authMiddleware.js"), "utf8");
  assert.match(sessionAuth, /SESSION_CACHE_MAX_ENTRIES/);
  assert.match(sessionAuth, /pruneSessionVerificationCache/);
  assert.match(authMiddleware, /CREDENTIAL_CACHE_MAX_ENTRIES/);
  assert.match(authMiddleware, /pruneParentCredentialStatusCache/);
});

test("siteAnalyticsController preserves baseline visit count alongside recent visits", async () => {
  const prismaPath = require.resolve("../lib/prisma");
  const controllerPath = require.resolve("../controllers/siteAnalyticsController");
  const originalPrismaCache = require.cache[prismaPath];
  const originalControllerCache = require.cache[controllerPath];

  let created = null;
  require.cache[prismaPath] = {
    id: prismaPath,
    filename: prismaPath,
    loaded: true,
    exports: {
      analyticsEvent: {
        async create(arg) {
          created = arg.data;
          return created;
        },
        async count() {
          return 15;
        },
        async findMany() {
          return [{ valueJson: JSON.stringify({ count: 44314 }) }];
        },
      },
    },
  };
  delete require.cache[controllerPath];

  try {
    const { recordSiteVisit } = require("../controllers/siteAnalyticsController");
    let statusCode = 0;
    let payload = null;
    await recordSiteVisit(
      { get: (h) => (h === "referer" ? "/" : "TestAgent") },
      {
        status(code) {
          statusCode = code;
          return this;
        },
        json(data) {
          payload = data;
          return this;
        },
      }
    );
    assert.equal(statusCode, 200);
    assert.equal(created.eventType, "SITE_VISIT");
    assert.equal(payload.totalVisits, 44329);
  } finally {
    if (originalPrismaCache) require.cache[prismaPath] = originalPrismaCache;
    else delete require.cache[prismaPath];
    if (originalControllerCache) require.cache[controllerPath] = originalControllerCache;
    else delete require.cache[controllerPath];
  }
});

test("backgroundJobs cleans revoked sessions and compacts stale records into baseline", async () => {
  const prismaPath = require.resolve("../lib/prisma");
  const jobsPath = require.resolve("../utils/backgroundJobs");
  const originalPrismaCache = require.cache[prismaPath];
  const originalJobsCache = require.cache[jobsPath];

  const calls = [];
  const fakePrisma = {
    session: {
      async deleteMany(arg) {
        calls.push(["session.deleteMany", arg]);
        return { count: 3 };
      },
    },
    notification: {
      async deleteMany(arg) {
        calls.push(["notification.deleteMany", arg]);
        return { count: 10 };
      },
    },
    auditLog: {
      async deleteMany(arg) {
        calls.push(["auditLog.deleteMany", arg]);
        return { count: 2 };
      },
    },
    analyticsEvent: {
      async count() {
        return 50;
      },
      async findMany() {
        return [{ id: "b1", valueJson: JSON.stringify({ count: 100 }) }];
      },
      async deleteMany() {
        return { count: 50 };
      },
      async update(arg) {
        calls.push(["analyticsEvent.update", arg]);
        return arg.data;
      },
    },
    async $transaction(fn) {
      return fn(fakePrisma);
    },
  };

  require.cache[prismaPath] = {
    id: prismaPath,
    filename: prismaPath,
    loaded: true,
    exports: fakePrisma,
  };
  delete require.cache[jobsPath];

  try {
    const { cleanExpiredSessions, pruneStaleRecords } = require("../utils/backgroundJobs");
    await cleanExpiredSessions();
    await pruneStaleRecords(new Date("2026-12-08T12:00:00Z"));

    const sessionCall = calls.find(([name]) => name === "session.deleteMany");
    assert.ok(sessionCall?.[1]?.where?.OR?.some((c) => "revokedAt" in c));
    assert.ok(calls.some(([name]) => name === "notification.deleteMany"));
    assert.ok(calls.some(([name]) => name === "auditLog.deleteMany"));
    const updateCall = calls.find(([name]) => name === "analyticsEvent.update");
    assert.equal(updateCall?.[1]?.data?.valueJson, JSON.stringify({ count: 150 }));
  } finally {
    if (originalPrismaCache) require.cache[prismaPath] = originalPrismaCache;
    else delete require.cache[prismaPath];
    if (originalJobsCache) require.cache[jobsPath] = originalJobsCache;
    else delete require.cache[jobsPath];
  }
});
