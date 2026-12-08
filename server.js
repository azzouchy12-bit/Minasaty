// server.js
// Online Tutoring Platform — Express API, static frontend, and Socket.io WebRTC signaling.
//
// WebRTC media does not pass through this server. Socket.io only relays the SDP/ICE
// messages required for each teacher <-> student peer connection.

require("dotenv").config();
const { Sentry, isSentryEnabled } = require("./config/sentry");

const express = require("express");
const http = require("http");
const cors = require("cors");
const helmet = require("helmet");
const path = require("path");
const crypto = require("crypto");
const { ClassroomSessions } = require("./utils/classroomSessions");
const classroomSessions = new ClassroomSessions();
const liveDiagnostics = require("./utils/liveDiagnostics");
const jwt = require("jsonwebtoken");
const { Server } = require("socket.io");
const { createAdapter } = require("@socket.io/redis-adapter");
const pushRoutes = require("./routes/pushRoutes");
const { createClient } = require("redis");
const prisma = require("./lib/prisma");
const { verifyToken, isTeacher } = require("./middleware/authMiddleware");
const { requestMetrics, socketConnected, socketDisconnected, snapshot: metricsSnapshot } = require("./utils/metrics");
const { createDatabaseSnapshot } = require("./utils/backup");
const { createRateLimiter } = require("./middleware/rateLimit");
const { startBackgroundJobs } = require("./utils/backgroundJobs");
const { ensurePublicArchive, recordPublicAttendance, finishPublicArchive, appendPublicChat } = require("./utils/publicArchive");
const { verifySessionToken, setSessionTakeoverNotifier } = require("./utils/sessionAuth");
const { readTeacherChatImageMetadata, setOnGeminiKeyUpdatedCallback } = require("./controllers/liveChatController");
const { saveGeminiApiKey, loadGeminiApiKey } = require("./services/geminiAudioService");
const { sendPushToSession } = require("./utils/push");
const { sendTelegramNotification, configureTelegramWebhook } = require("./services/telegramService");
const { sendVerifiedParentEmail } = require("./services/parentEmailEvents");
const { createSocketNotificationSender, notificationRoom, notificationSessionRoom } = require("./utils/socketNotifications");
const siteAnalyticsRoutes = require("./routes/siteAnalyticsRoutes");
const referralRoutes = require("./routes/referralRoutes");
const telegramRoutes = require("./routes/telegramRoutes");
const messengerRoutes = require("./routes/messengerRoutes");
const { academicLevelCandidates } = require("./utils/studentAudienceFilters");
const ENFORCE_PARENT_MESSENGER_LINK = /^(1|true|yes)$/i.test(String(process.env.ENFORCE_PARENT_MESSENGER_LINK || ""));

/**
 * Socket.io control events must authenticate the teacher independently from
 * socket.data.role. The latter starts as null and is only populated after a
 * successful room join, so it cannot be used as the first authorization check.
 */
async function requireParentMessengerSocketSession(socket, eventName, acknowledgement) {
  if (!ENFORCE_PARENT_MESSENGER_LINK) return true;
  const token = typeof socket.handshake?.auth?.token === "string"
    ? socket.handshake.auth.token.trim()
    : "";
  if (!token) return true;
  try {
    const user = await verifySessionToken(token);
    if (user?.role !== "parent") return true;
    const link = await prisma.messengerLink.findUnique({ where: { parentPhone: user.phone }, select: { status: true } });
    if (link?.status === "LINKED") {
      socket.data.authUser = user;
      return true;
    }
    emitClassroomError(socket, eventName, "يجب ربط حساب Minasaty بـ Facebook Messenger قبل دخول المنصة أو الحصة.", acknowledgement);
    return false;
  } catch (error) {
    emitClassroomError(socket, eventName, "تعذر التحقق من ربط Messenger قبل دخول الحصة.", acknowledgement);
    return false;
  }
}

async function requireTeacherSocketSession(socket, eventName, acknowledgement) {
  const token = typeof socket.handshake?.auth?.token === "string"
    ? socket.handshake.auth.token.trim()
    : "";

  if (!token) {
    emitClassroomError(socket, eventName, "يجب تسجيل دخول الأستاذ قبل التحكم في الحصة.", acknowledgement);
    return null;
  }

  try {
    const user = await verifySessionToken(token);
    if (!user || user.role !== "teacher") {
      emitClassroomError(socket, eventName, "لا تملك صلاحية الأستاذ للتحكم في الحصة.", acknowledgement);
      return null;
    }
    return user;
  } catch (error) {
    emitClassroomError(socket, eventName, "انتهت جلسة الأستاذ. أعد تسجيل الدخول.", acknowledgement);
    return null;
  }
}

const app = express();
const httpServer = http.createServer(app);

// Railway terminates TLS at its proxy. Trusting exactly one proxy is required
// for correct protocol/IP handling without trusting arbitrary forwarded headers.
if (process.env.NODE_ENV === "production") {
  app.set("trust proxy", 1);
}

app.disable("x-powered-by");
app.use(
  helmet({
    crossOriginEmbedderPolicy: false,
    // Google Identity uses a controlled Google popup for the teacher's explicit
    // Drive authorization. Allow popups while retaining same-origin isolation.
    crossOriginOpenerPolicy: { policy: "same-origin-allow-popups" },
    contentSecurityPolicy: {
      useDefaults: true,
      directives: {
        "default-src": ["'self'"],
        "base-uri": ["'self'"],
        "font-src": ["'self'", "https://fonts.gstatic.com", "data:"],
        "style-src": ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
        "img-src": ["'self'", "data:", "blob:", "https://www.facebook.com"],
        "media-src": ["'self'", "blob:"],
        "worker-src": ["'self'", "blob:"],
        "connect-src": ["'self'", "https:", "wss:", "https://www.facebook.com"],
        // Firebase Auth loads official ES modules from gstatic, while its
        // invisible reCAPTCHA challenge uses Google-hosted scripts and frames.
        // Meta Pixel loads fbevents.js from connect.facebook.net.
        "script-src": [
          "'self'",
          "'unsafe-inline'",
          "https://connect.facebook.net",
          "https://www.gstatic.com",
          "https://accounts.google.com",
          "https://apis.google.com",
          "https://www.google.com",
          "https://www.recaptcha.net",
          "https://browser.sentry-cdn.com",
          "https://js.sentry-cdn.com",
        ],
        "frame-src": [
          "'self'",
          "https://www.facebook.com",
          "https://accounts.google.com",
          "https://docs.google.com",
          "https://drive.google.com",
          "https://www.youtube.com",
          "https://www.google.com",
          "https://recaptcha.google.com",
          "https://www.recaptcha.net",
        ],
        // Meta Pixel fbevents.js submits hidden form beacons to facebook.com/tr/.
        "form-action": ["'self'", "https://www.facebook.com"],
        "object-src": ["'none'"],
      },
    },
    // YouTube embedded players require a valid cross-origin Referer.
    // Keep the policy privacy-conscious while sending only the origin cross-site.
    referrerPolicy: { policy: "strict-origin-when-cross-origin" },
  })
);
app.use((_req, res, next) => {
  res.setHeader(
    "Permissions-Policy",
    "camera=(self), microphone=(self), display-capture=(self)"
  );
  next();
});

// Set CLIENT_ORIGIN to the Railway domain (and any custom domains), separated
// by commas. ENABLE_OPEN_CORS=true is a prototype-only escape hatch and must
// not be used for a production deployment handling authenticated data.
const allowedOrigins = (process.env.CLIENT_ORIGIN || "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);
const openCorsEnabled = process.env.ENABLE_OPEN_CORS === "true";

function isOriginAllowed(origin) {
  // Non-browser requests such as Railway health checks do not include Origin.
  return !origin || openCorsEnabled || allowedOrigins.includes(origin);
}

const corsOptions = {
  origin(origin, callback) {
    if (isOriginAllowed(origin)) {
      return callback(null, true);
    }

    return callback(new Error("Origin is not allowed by CORS policy."));
  },
  methods: ["GET", "POST", "PUT", "OPTIONS"],
  allowedHeaders: ["Authorization", "Content-Type", "Accept"],
  optionsSuccessStatus: 204,
};

app.use(cors(corsOptions));
function captureMessengerRawBody(req, _res, buffer) {
  const requestPath = String(req.originalUrl || "").split("?", 1)[0];
  if (requestPath === "/api/messenger/webhook") {
    req.rawBody = Buffer.from(buffer);
  }
}

app.use(express.json({ limit: "100kb", verify: captureMessengerRawBody }));
app.use(express.urlencoded({ extended: true, limit: "100kb" }));
app.use(requestMetrics);
app.use(liveDiagnostics.requestDiagnostics);

// Never log request bodies: registration and payment payloads contain secrets and identity data.
// Skip noisy high-frequency health/polling routes to avoid log and string allocation churn.
app.use((req, _res, next) => {
  if (
    req.path !== "/api/native-alerts/check" &&
    req.path !== "/api/platform-version" &&
    req.path !== "/api/health"
  ) {
    console.log(`${new Date().toISOString()} - ${req.method} ${req.path}`);
  }
  next();
});

// REST API routes. Authentication is mounted before protected student routes
// so both login endpoints and resource endpoints remain available under /api.
const authRoutes = require("./routes/authRoutes");
const studentRoutes = require("./routes/studentRoutes");
const attendanceRoutes = require("./routes/attendanceRoutes");
const liveChatRoutes = require("./routes/liveChatRoutes");
const scheduleRoutes = require("./routes/scheduleRoutes");
const lessonVideoRoutes = require("./routes/lessonVideoRoutes");
const youtubeRoutes = require("./routes/youtubeRoutes");
const messageRoutes = require("./routes/messageRoutes");
const academicRoutes = require("./routes/academicRoutes");
const materialRoutes = require("./routes/materialRoutes");
const certificateRoutes = require("./routes/certificateRoutes");
const paymentRoutes = require("./routes/paymentRoutes");
const webrtcRoutes = require("./routes/webrtcRoutes");
const nativeAlertRoutes = require("./routes/nativeAlertRoutes");

app.use("/api/site-analytics", siteAnalyticsRoutes);
app.use("/api/referrals", referralRoutes);
app.use("/api/auth", authRoutes);
app.use("/api/telegram", telegramRoutes);
app.use("/api/messenger", messengerRoutes);
app.use("/api/students", studentRoutes);
app.use("/api/attendance", attendanceRoutes);
app.use("/api/live-chat", liveChatRoutes);
app.use("/api/schedules", scheduleRoutes);
app.use("/api/lesson-videos", lessonVideoRoutes);
app.use("/api/youtube", youtubeRoutes);
app.use("/api/messages", messageRoutes);
app.use("/api/academic", academicRoutes);
app.use("/api/materials", materialRoutes);
app.use("/api/certificates", certificateRoutes);
app.use("/api/push", pushRoutes);
app.use("/api/payments", paymentRoutes);
app.use("/api/webrtc", webrtcRoutes);
app.use("/api/native-alerts", nativeAlertRoutes);


// Sentry public configuration for client-side error monitoring
app.get("/api/sentry/config", (_req, res) => {
  const dsn = (process.env.SENTRY_FRONTEND_DSN || process.env.SENTRY_DSN || "").trim();
  res.json({
    enabled: Boolean(dsn),
    dsn: dsn || null,
    environment: process.env.NODE_ENV || "development",
  });
});

// Platform Version Endpoint for instant in-app web updates without APK re-download
const PLATFORM_VERSION = process.env.PLATFORM_VERSION || "2026.09.14-v9-instant";
app.get("/api/platform-version", (_req, res) => {
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.json({
    version: PLATFORM_VERSION,
    updatedAt: Date.now(),
    title: "تحديث فوري للمنصة",
    message: "تتوفر الآن تحسينات وميزات جديدة للمنصة تم تطبيقها فوراً.",
    actionText: "تحديث الآن"
  });
});

// APK Version Endpoint for automatic native Android app updates
const APK_VERSION_CODE = parseInt(process.env.APK_VERSION_CODE || "6", 10);
const APK_VERSION_NAME = process.env.APK_VERSION_NAME || "6.0";
app.get("/api/apk-version", (_req, res) => {
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.json({
    versionCode: APK_VERSION_CODE,
    versionName: APK_VERSION_NAME,
    apkUrl: "https://acadimia.africacold.fr/acadimia.apk",
    forceUpdate: true,
    minSupportedVersion: 1,
    releaseNotes: "تحديث رئيسي v6.0: تحويل التنبيهات إلى إشعارات نصية عادية بصوت الهاتف الطبيعي مع صورة الدكتور شارف عز الدين، وإلغاء صفارة الإنذار والنوافذ المنبثقة المزعجة."
  });
});

// Course-material uploads are intentionally disabled. Block the legacy public
// path before the general static middleware so old files cannot be downloaded.
app.use("/uploads", (_req, res) => {
  res.status(410).json({ error: "تم إيقاف ميزة المواد التعليمية." });
});

// Server-side mobile redirect for teacher studio
app.get(["/teacher-live.html", "/teacher-live"], (req, res, next) => {
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  const userAgent = req.headers["user-agent"] || "";
  const isMobile = /Mobi|Android|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(userAgent);
  if (isMobile && req.query.mode !== "desktop") {
    const query = req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : "";
    return res.redirect(302, `/teacher-live-mobile.html${query}`);
  }
  next();
});

app.get(["/teacher-live-mobile.html", "/teacher-live-mobile"], (req, res, next) => {
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  next();
});

// Accept POST callbacks from SATIM (Algérie Poste) and redirect them to the frontend via GET.
app.post("/parent-dashboard.html", (req, res) => {
  const query = new URLSearchParams(req.query);
  if (req.body && typeof req.body === "object") {
    for (const [key, value] of Object.entries(req.body)) {
      query.set(key, String(value));
    }
  }
  res.redirect(303, `/parent-dashboard.html?${query.toString()}`);
});

// Serve index.html, the registration flow, and the portal pages from /public.
app.use(express.static(path.join(__dirname, "public")));
// Keep the public invite page available through an explicit route as well.
app.get("/public-class.html", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "public-class.html"));
});
app.get("/teacher-chat", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "teacher-chat.html"));
});
app.get("/student-chat", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "student-chat.html"));
});
app.get("/application", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "application.html"));
});
app.get("/api/google-picker/config", verifyToken, isTeacher, (_req, res) => {
  const apiKey = String(process.env.GOOGLE_PICKER_API_KEY || "").trim();
  if (!apiKey) {
    return res.status(503).json({
      error: "لم يتم إعداد مفتاح Google Picker بعد. أضف GOOGLE_PICKER_API_KEY إلى متغيرات Railway.",
    });
  }

  return res.status(200).json({
    apiKey,
    appId: "938017291163",
  });
});

app.get("/api/health", (_req, res) => {
  res.status(200).json({ status: "ok", message: "Server is running" });
});



const backupRateLimit = createRateLimiter({ windowMs: 10 * 60 * 1000, max: 2, message: "تم إنشاء نسخ احتياطية كثيرة خلال فترة قصيرة." });

app.get("/api/admin/backup", verifyToken, isTeacher, backupRateLimit, async (req, res) => {
  try {
    const includeDocuments = String(req.query.includeDocuments || "") === "true";
    const snapshot = await createDatabaseSnapshot({ includeDocuments });
    res.type("application/json");
    res.setHeader("Content-Disposition", `attachment; filename=akademiat-altawafuq-backup-${Date.now()}.json`);
    return res.status(200).send(JSON.stringify(snapshot));
  } catch (error) {
    console.error("Database backup failed:", error);
    return res.status(500).json({ error: "تعذر إنشاء النسخة الاحتياطية حالياً." });
  }
});

app.get("/api/health/detailed", verifyToken, isTeacher, async (_req, res) => {
  let database = "ok";
  try {
    await prisma.$queryRaw`SELECT 1`;
  } catch {
    database = "error";
  }
  const relayUrl = String(process.env.FACEBOOK_RELAY_URL || "").trim();
  return res.status(database === "ok" ? 200 : 503).json({
    status: database === "ok" ? "ok" : "degraded",
    database,
    relayConfigured: Boolean(relayUrl),
    metrics: metricsSnapshot(),
  });
});

const io = new Server(httpServer, {
  cors: corsOptions,
  maxHttpBufferSize: 1_500_000,
  // Optimized ping and timeout settings to tolerate transient network congestion
  // during live broadcasts and prevent false teacher disconnects.
  pingInterval: 20_000,
  pingTimeout: 90_000,
  connectTimeout: 45_000,
});

const privateMessagesNamespace = io.of("/private-messages");
privateMessagesNamespace.use(async (socket, next) => {
  try {
    const token = typeof socket.handshake.auth?.token === "string"
      ? socket.handshake.auth.token
      : "";
    if (!token) return next(new Error("يلزم تسجيل الدخول للرسائل."));

    const secret = process.env.JWT_SECRET;
    if (!secret || secret.length < 32) return next(new Error("إعداد المصادقة غير متاح."));
    const decoded = jwt.verify(token, secret, {
      algorithms: ["HS256"],
      issuer: "online-tutoring-platform",
      audience: "online-tutoring-platform-web",
    });

    if (decoded.role === "teacher") {
      socket.data.privateRole = "teacher";
      socket.data.privateStudentId = null;
      return next();
    }

    if (decoded.role !== "parent" || !decoded.phone) {
      return next(new Error("لا تملك صلاحية استخدام الرسائل."));
    }

    const studentId = String(socket.handshake.auth?.studentId || "").trim();
    const student = await prisma.student.findUnique({
      where: { id: studentId },
      select: { id: true, parentPhone: true },
    });
    if (!student || student.parentPhone !== decoded.phone) {
      return next(new Error("لا تملك صلاحية هذه المحادثة."));
    }

    socket.data.privateRole = "student";
    socket.data.privateStudentId = student.id;
    return next();
  } catch (error) {
    return next(new Error("رمز الرسائل غير صالح أو منتهي الصلاحية."));
  }
});

privateMessagesNamespace.on("connection", (socket) => {
  if (socket.data.privateRole === "teacher") {
    socket.join("teacher");
  } else if (socket.data.privateStudentId) {
    socket.join(`student:${socket.data.privateStudentId}`);
  }
});

// REST controllers use this server-owned reference only to publish minimal
// non-sensitive dashboard refresh events after a teacher changes a student.
const sendSocketNotification = createSocketNotificationSender(io);
const { setSocketNotificationSender } = require("./controllers/academicController");
setSocketNotificationSender(sendSocketNotification);
const liveAlertHub = require("./utils/liveAlertHub");
liveAlertHub.setSocketInstances(io, sendSocketNotification);

setSessionTakeoverNotifier(async ({ previousSession, role }) => {
  const payload = {
    title: "تنبيه أمني للحساب",
    body: role === "teacher"
      ? "تم تسجيل دخول الأستاذ من جهاز أو متصفح آخر. سيتم تسجيل خروج هذا الجهاز."
      : "تم تسجيل الدخول إلى حساب الولي من جهاز أو متصفح آخر. سيتم تسجيل خروج هذا الجهاز.",
    link: "/index.html?session=takeover",
    tag: `session-takeover-${previousSession.tokenId}`,
    data: { type: "session_takeover", sessionId: previousSession.tokenId },
  };
  sendSocketNotification({ sessionId: previousSession.tokenId, ...payload });
  void sendPushToSession(previousSession.tokenId, payload).catch((error) => {
    console.warn("Previous-session push alert failed:", error.message);
  });
});
app.set("io", io);
app.set("privateMessagesNamespace", privateMessagesNamespace);
app.set("sendSocketNotification", sendSocketNotification);
app.set("sendTelegramNotification", sendTelegramNotification);

/**
 * Maps each study level to its active teacher socket ID.
 *
 * This is intentionally in-memory for the single-process deployment used in
 * this phase. If the app is horizontally scaled, replace this with a shared
 * Socket.io adapter (such as Redis) plus shared classroom state.
 */
const activeTeachersByLevel = new Map();
// Stores active mobile teacher companion sockets connected alongside the primary PC broadcaster
const activeCompanionsByLevel = new Map();
// Stores the selected class type for each active level: a subject for school levels
// or a subscription type for university students.
const activeSubjectByLevel = new Map();
const activeScheduledClassByLevel = new Map();
// Explicit screen-share state lets students distinguish a real shared screen
// from the static level welcome image that remains local to their page.
const screenShareActiveByLevel = new Map();
// Explicit teacher microphone state lets students know when the teacher is muted
const teacherMicActiveByLevel = new Map();
// A brief signaling outage must not end an otherwise healthy direct WebRTC
// stream. This map reserves a room only for its original teacher while the
// teacher's browser reconnects with its per-class recovery token.
const pendingTeacherRecoveryByLevel = new Map();
// Server-owned microphone state keeps teacher approval authoritative through
// renegotiation and short teacher recovery windows. Media itself remains direct
// WebRTC; this map stores only the current permission state by socket ID.
const openStudentMicsByLevel = new Map();
// Whiteboard authority follows the teacher's microphone decision for the same
// student and classroom. The server remains the source of truth for drawing.
const whiteboardAccessByLevel = new Map();
// Keep a bounded in-memory chat history for the lifetime of an active classroom.
// It is replayed only to the teacher and to the student who authored a message.
const classroomChatHistoryByLevel = new Map();
const MAX_CLASSROOM_CHAT_HISTORY = 100;
// A full browser refresh drops the local screen-share stream. Keep the room
// reserved long enough for the teacher to reload, select the screen again, and
// reclaim the same classroom without forcing students out.
const TEACHER_RECOVERY_GRACE_MS = 180_000;
const HOLD_NOTIFICATION_DEBOUNCE_MS = 4_000;

/**
 * Tracks only active WebRTC classroom sockets, keyed by socket ID. Passive
 * parent lobby sockets are deliberately excluded because they are not peers.
 * Value shape: { role: "teacher" | "student", level: string, name: string }
 */
const users = new Map();
const onlinePresenceUsers = new Map();

function onlinePresenceSnapshot() {
  const uniqueUsers = new Map();
  onlinePresenceUsers.forEach((user) => {
    const key = `${user.sessionId || user.socketId}:${user.role}:${user.name}:${user.level || ""}`;
    if (!uniqueUsers.has(key)) uniqueUsers.set(key, user);
  });
  return Array.from(uniqueUsers.values()).map(({ socketId, sessionId, ...user }) => user);
}

function broadcastOnlinePresence() {
  const users = onlinePresenceSnapshot();
  io.to("online_presence_viewers").emit("online_users_updated", { count: users.length, users });
}

app.get("/api/teacher/online-users", verifyToken, isTeacher, (_req, res) => {
  const users = onlinePresenceSnapshot();
  return res.json({ onlineCount: users.length, users });
});
// Independent public invite rooms. They have no student registration, level,
// payment, or subject information and exist only while the host is connected.
const publicInviteRooms = new Map();

// The homepage only needs a public room ID. Host control tokens never leave the
// teacher-generated host URL or the authenticated Socket.io handshake.
app.get("/api/public-class/archives", verifyToken, isTeacher, async (req, res) => {
  try {
    const take = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 20, 1), 100);
    const archives = await prisma.publicRoomArchive.findMany({ orderBy: { startedAt: "desc" }, take, select: { id: true, roomId: true, title: true, startedAt: true, endedAt: true, recordingUrl: true, recordingDriveFileId: true, attendeeCount: true } });
    return res.json({ status: "success", data: archives });
  } catch (error) {
    console.error("Public archives list failed:", error);
    return res.status(500).json({ error: "تعذر تحميل أرشيف الحصص العامة." });
  }
});

app.get("/api/public-class/archive/:roomId", verifyToken, isTeacher, async (req, res) => {
  try {
    const archive = await prisma.publicRoomArchive.findUnique({ where: { roomId: normalizeText(req.params.roomId) }, include: { attendees: { orderBy: { joinedAt: "asc" } } } });
    if (!archive) return res.status(404).json({ error: "لا يوجد أرشيف لهذه الحصة." });
    return res.json({ status: "success", data: { ...archive, chatArchive: archive.chatArchiveJson ? JSON.parse(archive.chatArchiveJson) : [] } });
  } catch (error) {
    console.error("Public archive load failed:", error);
    return res.status(500).json({ error: "تعذر تحميل أرشيف الحصة." });
  }
});

app.get("/api/public-class/status", (_req, res) => {
  let activeRoomId = null;
  for (const [roomId, room] of publicInviteRooms.entries()) {
    if (room?.hostSocketId && io.sockets.sockets.has(room.hostSocketId)) {
      activeRoomId = roomId;
    }
  }
  return res.status(200).json({ active: Boolean(activeRoomId), roomId: activeRoomId });
});

app.post("/api/public-class/facebook-relay/session", (req, res) => {
  const roomId = normalizeText(req.body?.roomId);
  const hostToken = normalizeText(req.body?.hostToken);
  const room = publicInviteRooms.get(roomId);
  const hostSocket = room?.hostSocketId ? io.sockets.sockets.get(room.hostSocketId) : null;
  const relayUrl = String(process.env.FACEBOOK_RELAY_URL || "").trim();
  const secret = process.env.JWT_SECRET;

  if (!room || !hostSocket || hostSocket.data.publicRole !== "host" || room.hostToken !== hostToken) {
    return res.status(403).json({ error: "لا تملك صلاحية بث هذه الحصة إلى Facebook." });
  }
  if (!relayUrl || !secret || secret.length < 32) {
    return res.status(503).json({ error: "لم يتم إعداد خدمة بث Facebook على الخادم بعد." });
  }

  const relayToken = jwt.sign(
    { role: "public_host", roomId },
    secret,
    {
      algorithm: "HS256",
      expiresIn: "15m",
      issuer: "online-tutoring-platform",
      audience: "facebook-relay",
    }
  );
  return res.json({ relayUrl: relayUrl.replace(/\/$/, ""), relayToken, expiresIn: "15m" });
});

const MAX_LEVEL_LENGTH = 100;
const MAX_NAME_LENGTH = 120;
const MAX_CHAT_MESSAGE_LENGTH = 800;
const MAX_CHAT_IMAGE_DATA_URL_LENGTH = 1_100_000;
const UNIVERSITY_LEVEL = "طالب جامعي";
const GLOBAL_FREE_LEVEL = "FREE";
const LEVEL_ALIASES = Object.freeze({
  "السنة الأولى متوسط": "السنة الأولى",
  "السنة الثانية متوسط": "السنة الثانية",
  "السنة الثالثة متوسط": "السنة الثالثة",
  "السنة الرابعة متوسط": "السنة الرابعة",
  "1am": "السنة الأولى",
  "2am": "السنة الثانية",
  "3am": "السنة الثالثة",
  "4am": "السنة الرابعة",
});
const SCHOOL_SUBJECTS = new Set(["MATH", "PHYSICS", "FREE"]);
const UNIVERSITY_SUBSCRIPTION_TYPES = new Set(["PAID", "FREE"]);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PUBLIC_ROOM_ID_PATTERN = /^[a-zA-Z0-9_-]{16,128}$/;
const PUBLIC_REAL_NAME_PATTERN = /^[\p{L}\p{M}]+(?:[\s'’-]+[\p{L}\p{M}]+)+$/u;
const DISALLOWED_PUBLIC_NAMES = new Set(["guest", "student", "anonymous", "ضيف", "زائر", "مجهول"]);

/** Return a trimmed string, or an empty string for a non-string input. */
function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function canonicalLevel(value) {
  const level = normalizeText(value);
  return LEVEL_ALIASES[level] || LEVEL_ALIASES[level.toLowerCase()] || level;
}

function getLiveSubjectLabel(subject) {
  if (subject === "PHYSICS") return "الفيزياء";
  if (subject === "FREE") return "حصة مجانية";
  return "الرياضيات";
}

function isValidLevel(level) {
  return level.length > 0 && level.length <= MAX_LEVEL_LENGTH;
}

function isValidActiveClassType(level, classType) {
  if (level === GLOBAL_FREE_LEVEL) return classType === "FREE";
  return level === UNIVERSITY_LEVEL
    ? UNIVERSITY_SUBSCRIPTION_TYPES.has(classType)
    : SCHOOL_SUBJECTS.has(classType);
}

function isPaidSubscription(student) {
  return student.paymentStage === "PAID" || student.paymentStatus === true;
}

function isValidStudentName(studentName) {
  return studentName.length > 0 && studentName.length <= MAX_NAME_LENGTH;
}

function isValidPublicRealName(value) {
  const name = normalizeText(value).replace(/\s+/g, " ");
  const words = name.split(" ").filter(Boolean);
  const lowered = name.toLocaleLowerCase("en");
  return (
    name.length >= 5 &&
    name.length <= MAX_NAME_LENGTH &&
    words.length >= 2 &&
    !DISALLOWED_PUBLIC_NAMES.has(lowered) &&
    PUBLIC_REAL_NAME_PATTERN.test(name)
  );
}

function normalizeChatMessage(value) {
  const message = normalizeText(value);
  return message.length > 0 && message.length <= MAX_CHAT_MESSAGE_LENGTH ? message : "";
}

function normalizeTeacherChatImageData(value) {
  const imageData = normalizeText(value);
  if (!imageData || imageData.length > MAX_CHAT_IMAGE_DATA_URL_LENGTH) return "";
  const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/i.exec(imageData);
  if (!match) return "";
  const base64 = match[2];
  const buffer = Buffer.from(base64, "base64");
  if (!buffer.length || buffer.length > 800_000) return "";
  return `data:${match[1].toLowerCase()};base64,${base64}`;
}

function isValidStudentId(studentId) {
  return UUID_PATTERN.test(studentId);
}

function isValidPublicRoomId(roomId) {
  return PUBLIC_ROOM_ID_PATTERN.test(roomId);
}

function publicRoomName(roomId) {
  return `public-invite:${roomId}`;
}

function isInSamePublicRoom(sourceSocket, targetSocket) {
  return Boolean(
    sourceSocket?.data?.publicRoomId &&
      sourceSocket.data.publicRoomId === targetSocket?.data?.publicRoomId
  );
}

function isValidSocketId(socketId) {
  return typeof socketId === "string" && socketId.trim().length > 0;
}

/** Validate the minimum shape of a browser RTCSessionDescriptionInit object. */
function isValidSessionDescription(sdp) {
  return (
    sdp &&
    typeof sdp === "object" &&
    typeof sdp.type === "string" &&
    typeof sdp.sdp === "string" &&
    sdp.sdp.length > 0
  );
}

/**
 * A null ICE candidate is valid and represents end-of-candidates. Otherwise,
 * ensure that the object resembles RTCIceCandidateInit before relaying it.
 */
function isValidIceCandidate(candidate) {
  return (
    candidate === null ||
    (candidate &&
      typeof candidate === "object" &&
      typeof candidate.candidate === "string")
  );
}

/** Validate bounded, normalized teacher annotation data before relaying it. */
function isValidAnnotationSegment(data) {
  const coordinates = [data?.x0, data?.y0, data?.x1, data?.y1];
  const lineWidth = Number(data?.lineWidth);

  return (
    coordinates.every(
      (coordinate) =>
        Number.isFinite(Number(coordinate)) &&
        Number(coordinate) >= 0 &&
        Number(coordinate) <= 1
    ) &&
    typeof data?.color === "string" &&
    /^#[0-9a-fA-F]{6}$/.test(data.color) &&
    Number.isFinite(lineWidth) &&
    lineWidth >= 1 &&
    lineWidth <= 12
  );
}

function acknowledge(acknowledgement, payload) {
  if (typeof acknowledgement === "function") {
    acknowledgement(payload);
  }
}

function emitClassroomError(socket, event, message, acknowledgement) {
  const payload = { event, message };
  socket.emit("classroom_error", payload);
  acknowledge(acknowledgement, { ok: false, ...payload });
}

function isInLevelRoom(socket, level) {
  return Boolean(socket && socket.rooms && socket.rooms.has(level));
}

app.get("/api/live-status/:level", (req, res) => {
  const level = canonicalLevel(req.params.level);
  const teacherSocketId = activeTeachersByLevel.get(level);
  const teacherSocket = teacherSocketId ? io.sockets.sockets.get(teacherSocketId) : null;
  const isClassLive = Boolean(teacherSocket && isInLevelRoom(teacherSocket, level));
  const globalTeacherSocketId = activeTeachersByLevel.get(GLOBAL_FREE_LEVEL);
  const globalTeacherSocket = globalTeacherSocketId ? io.sockets.sockets.get(globalTeacherSocketId) : null;
  const isGlobalFreeLive = Boolean(
    globalTeacherSocket &&
    activeSubjectByLevel.get(GLOBAL_FREE_LEVEL) === "FREE" &&
    isInLevelRoom(globalTeacherSocket, GLOBAL_FREE_LEVEL)
  );
  const subject = isGlobalFreeLive ? "FREE" : (activeSubjectByLevel.get(level) || null);
  return res.json({
    ok: true,
    isClassLive: isClassLive || isGlobalFreeLive,
    globalFree: isGlobalFreeLive,
    level,
    subject,
    subjectLabel: isGlobalFreeLive ? "حصة مجانية مفتوحة للجميع" : getLiveSubjectLabel(subject),
  });
});

/**
 * Verify that the source and target sockets are current members of the same
 * level room. This is the key privacy boundary for direct signaling.
 */
function shareSameClassroom(sourceSocket, targetSocket, level) {
  return (
    Boolean(targetSocket) &&
    sourceSocket.data.roomLevel === level &&
    targetSocket.data.roomLevel === level &&
    isInLevelRoom(sourceSocket, level) &&
    isInLevelRoom(targetSocket, level)
  );
}

function resetClassroomData(socket, level) {
  if (socket.data.roomLevel === level) {
    socket.data.roomLevel = null;
    socket.data.studentAcademicLevel = null;
    socket.data.role = null;
    socket.data.studentName = null;
    socket.data.studentId = null;
    socket.data.classResumeToken = null;
  }
}

function clearPendingTeacherRecovery(level) {
  const recovery = pendingTeacherRecoveryByLevel.get(level);
  if (recovery?.timer) {
    clearTimeout(recovery.timer);
  }
  if (recovery?.notifyTimer) {
    clearTimeout(recovery.notifyTimer);
  }
  pendingTeacherRecoveryByLevel.delete(level);
}

/**
 * Keep an active room reserved when the teacher leaves the studio or loses
 * connectivity. The room is intentionally not auto-closed: only the teacher's
 * explicit “end class” action terminates it for the students.
 */
function holdClassroomForTeacherReturn(level, resumeToken) {
  if (!isValidRecoveryToken(resumeToken)) {
    return false;
  }

  clearPendingTeacherRecovery(level);
  const recovery = {
    resumeToken,
    subject: activeSubjectByLevel.get(level),
    timer: null,
    notifyTimer: null,
  };
  recovery.timer = setTimeout(() => {
    const currentRecovery = pendingTeacherRecoveryByLevel.get(level);
    const activeTeacherSocketId = activeTeachersByLevel.get(level);
    if (currentRecovery?.resumeToken !== resumeToken || activeTeacherSocketId) {
      return;
    }

    // A teacher did not reclaim the room during the advertised three-minute
    // grace period. Close it so the level never stays blocked indefinitely.
    closeClassroom(level, "teacher_recovery_timeout").catch((error) => {
      console.error(`[Socket.io] recovery timeout cleanup failed for ${level}:`, error);
    });
  }, TEACHER_RECOVERY_GRACE_MS);

  // Debounce the student-facing notification by 4s to prevent momentary network
  // jitter or socket transport upgrades from tearing down media on students' devices.
  recovery.notifyTimer = setTimeout(() => {
    const currentRecovery = pendingTeacherRecoveryByLevel.get(level);
    const activeTeacherSocketId = activeTeachersByLevel.get(level);
    if (currentRecovery?.resumeToken !== resumeToken || activeTeacherSocketId) {
      return;
    }
    setScreenShareActive(level, false);
    io.to(level).emit("screen_share_state", { level, active: false });
    io.to(level).emit("teacher_reconnecting", { level });
    io.to(`${level}_lobby`).emit("live_class_recovering", { level });
  }, HOLD_NOTIFICATION_DEBOUNCE_MS);

  pendingTeacherRecoveryByLevel.set(level, recovery);
  console.info(`[Socket.io] Holding room ${level} for ${TEACHER_RECOVERY_GRACE_MS / 1000}s until the teacher returns or ends it.`);
  return true;
}

function isScreenShareActive(level) {
  return screenShareActiveByLevel.get(level) === true;
}

function setScreenShareActive(level, active) {
  if (active) {
    screenShareActiveByLevel.set(level, true);
  } else {
    screenShareActiveByLevel.delete(level);
  }
}

function isTeacherMicActive(level) {
  return teacherMicActiveByLevel.get(level) !== false;
}

function setTeacherMicActive(level, active) {
  if (active === false) {
    teacherMicActiveByLevel.set(level, false);
  } else {
    teacherMicActiveByLevel.set(level, true);
  }
}

const openStudentMicsByStudentIdByLevel = new Map();

function isStudentMicrophoneOpen(level, socketId, studentId = null) {
  if (openStudentMicsByLevel.get(level)?.has(socketId)) return true;
  if (studentId && openStudentMicsByStudentIdByLevel.get(level)?.has(String(studentId))) return true;
  return false;
}

function setStudentMicrophoneOpen(level, socketId, enabled, studentId = null) {
  if (Boolean(enabled) !== Boolean(isStudentMicrophoneOpen(level, socketId, studentId))) {
    liveDiagnostics.logServer("microphone_permission_changed", { sessionId: classroomSessions.get(level)?.id || null,
      targetSocketId: socketId, participantId: studentId, enabled: Boolean(enabled) });
  }
  if (enabled) {
    const openMics = openStudentMicsByLevel.get(level) || new Set();
    openMics.add(socketId);
    openStudentMicsByLevel.set(level, openMics);
    if (studentId) {
      const openStudentIds = openStudentMicsByStudentIdByLevel.get(level) || new Set();
      openStudentIds.add(String(studentId));
      openStudentMicsByStudentIdByLevel.set(level, openStudentIds);
    }
    return;
  }
  const openMics = openStudentMicsByLevel.get(level);
  if (openMics) {
    openMics.delete(socketId);
    if (openMics.size === 0) {
      openStudentMicsByLevel.delete(level);
    }
  }
  if (studentId) {
    const openStudentIds = openStudentMicsByStudentIdByLevel.get(level);
    if (openStudentIds) {
      openStudentIds.delete(String(studentId));
      if (openStudentIds.size === 0) {
        openStudentMicsByStudentIdByLevel.delete(level);
      }
    }
  }
}

function isStudentWhiteboardAllowed(level, socketId) {
  return whiteboardAccessByLevel.get(level)?.has(socketId) || false;
}

function setStudentWhiteboardAccess(level, socketId, enabled) {
  if (enabled) {
    const allowed = whiteboardAccessByLevel.get(level) || new Set();
    allowed.add(socketId);
    whiteboardAccessByLevel.set(level, allowed);
    return;
  }
  const allowed = whiteboardAccessByLevel.get(level);
  if (!allowed) return;
  allowed.delete(socketId);
  if (allowed.size === 0) whiteboardAccessByLevel.delete(level);
}

if (typeof webrtcRoutes?.setStudentMicChecker === "function") {
  webrtcRoutes.setStudentMicChecker((level, studentId) => {
    return isStudentMicrophoneOpen(level, null, studentId);
  });
}
webrtcRoutes.resolveClassroomSession = (level) => classroomSessions.get(canonicalLevel(level));
if (typeof webrtcRoutes?.setClassroomAuthorizer === "function") {
  webrtcRoutes.setClassroomAuthorizer(async (level, studentId, reqUser) => {
    if (!studentId && reqUser?.role === "parent" && reqUser?.phone) {
      try {
        const candidateLevels = [level, ...(typeof academicLevelCandidates === "function" ? academicLevelCandidates(level) : [])];
        const matchingStudent = await prisma.student.findFirst({
          where: { parentPhone: reqUser.phone, level: { in: candidateLevels } },
          select: { id: true },
        });
        if (matchingStudent) studentId = matchingStudent.id;
      } catch (_) {}
    }
    if (!studentId || !isValidLevel(level)) return false;
    try {
      const student = await prisma.student.findUnique({
        where: { id: studentId },
        select: { id: true, level: true, liveAccessEnabled: true, paymentStage: true, paymentStatus: true,
          subscriptionEndDate: true, accountActive: true, mathEnrollment: true, physicsEnrollment: true, parentPhone: true },
      });
      if (!student) return false;
      if (reqUser?.role === "parent" && reqUser?.phone && student.parentPhone && student.parentPhone !== reqUser.phone) {
        return false;
      }
      if (student.subscriptionEndDate) {
        const endDate = new Date(student.subscriptionEndDate);
        const now = new Date();
        if (new Date(endDate.getFullYear(), endDate.getMonth(), endDate.getDate())
          < new Date(now.getFullYear(), now.getMonth(), now.getDate())) return false;
      }
      if (student.level === UNIVERSITY_LEVEL && !student.accountActive) return false;
      const teacherId = activeTeachersByLevel.get(level);
      const teacher = teacherId ? io.sockets.sockets.get(teacherId) : null;
      const recovering = pendingTeacherRecoveryByLevel.get(level);
      const subject = activeSubjectByLevel.get(level) || recovering?.subject;
      if (level === GLOBAL_FREE_LEVEL) return subject === "FREE";
      if (canonicalLevel(student.level) !== canonicalLevel(level)) return false;
      const isSubValid = Boolean(student.subscriptionEndDate && new Date(student.subscriptionEndDate) >= new Date(new Date().setHours(0, 0, 0, 0)));
      const paymentAccess = student.level !== UNIVERSITY_LEVEL && (isSubValid || ["PAID", "PROMISED"].includes(student.paymentStage));
      if (!student.liveAccessEnabled && !paymentAccess && subject !== "FREE") return false;
      if (subject) {
        return student.level === UNIVERSITY_LEVEL
          ? (subject === "PAID" && isPaidSubscription(student)) || subject === "FREE"
          : subject === "FREE" || (subject === "MATH" && student.mathEnrollment)
            || (subject === "PHYSICS" && student.physicsEnrollment);
      }
      return student.level === UNIVERSITY_LEVEL
        ? isPaidSubscription(student) || student.liveAccessEnabled
        : Boolean(student.mathEnrollment || student.physicsEnrollment || student.liveAccessEnabled);
    } catch (_) {
      return false;
    }
  });
}

function clearClassroomChatHistory(level) {
  const existing = classroomChatHistoryByLevel.get(level);
  if (Array.isArray(existing)) {
    for (const entry of existing) {
      if (entry?.id) chatReactionsByMessage.delete(entry.id);
    }
  }
  classroomChatHistoryByLevel.delete(level);
}

const chatReactionsByMessage = new Map();

function appendClassroomChatMessage(level, entry) {
  if (!isValidLevel(level) || !entry?.kind) return;
  const history = classroomChatHistoryByLevel.get(level) || [];
  if (!entry.id) {
    entry.id = `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  }
  if (!entry.reactions) {
    entry.reactions = { love: 0, like: 0, cry: 0, dislike: 0, fire: 0, clap: 0, teacherReacted: {} };
  }
  history.push({ ...entry, sentAt: Date.now() });
  if (history.length > MAX_CLASSROOM_CHAT_HISTORY) {
    const removed = history.splice(0, history.length - MAX_CLASSROOM_CHAT_HISTORY);
    for (const oldEntry of removed) {
      if (oldEntry?.id) chatReactionsByMessage.delete(oldEntry.id);
    }
  }
  if (chatReactionsByMessage.size > 2000) {
    const oldestKey = chatReactionsByMessage.keys().next().value;
    if (oldestKey) chatReactionsByMessage.delete(oldestKey);
  }
  classroomChatHistoryByLevel.set(level, history);
}

function getClassroomChatHistory(level, { role, studentId } = {}) {
  const history = classroomChatHistoryByLevel.get(level) || [];
  return history.filter((entry) => (
    role === "teacher" ||
    (entry.kind === "teacher") ||
    String(entry.studentId || "") === String(studentId || "")
  ));
}

function emitClassroomChatHistory(socket, level) {
  socket.emit("classroom_chat_history", {
    level,
    messages: getClassroomChatHistory(level, {
      role: socket.data.role,
      studentId: socket.data.studentId,
    }),
  });
}

async function getClassParticipation(studentId, sessionKey) {
  if (!isValidStudentId(studentId) || !isValidRecoveryToken(sessionKey)) return null;
  try {
    return await prisma.classParticipation.findUnique({
      where: { studentId_sessionKey: { studentId, sessionKey } },
      select: { id: true, studentId: true, level: true, subject: true, sessionKey: true, count: true, lastParticipatedAt: true },
    });
  } catch (error) {
    console.error("Class participation lookup failed:", error);
    return null;
  }
}

async function getStudent24HourParticipation(studentId) {
  if (!isValidStudentId(studentId)) return 0;
  try {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const [records, studentRec] = await Promise.all([
      prisma.classParticipation.findMany({
        where: {
          studentId,
          OR: [
            { lastParticipatedAt: { gte: since } },
            { updatedAt: { gte: since } },
          ],
        },
        select: { count: true },
      }),
      prisma.student.findUnique({
        where: { id: studentId },
        select: { manualParticipationAdjustment: true },
      }),
    ]);
    const raw = records.reduce((sum, r) => sum + (Number(r.count) || 0), 0);
    return Math.max(0, raw + (studentRec?.manualParticipationAdjustment || 0));
  } catch (error) {
    console.error("24h participation lookup failed:", error);
    return 0;
  }
}

async function sendAttendanceEmail({ student, subject, status, when }) {
  const baseUrl = String(process.env.APP_BASE_URL || process.env.PUBLIC_SITE_URL || "https://dr.africacold.fr").replace(/\/$/, "");
  const className = subject || "الحصة المباشرة";
  return sendVerifiedParentEmail({
    parentPhone: student.parentPhone,
    subject: `تحديث حضور التلميذ ${student.studentName || "التلميذ"}`,
    text: `التلميذ: ${student.studentName || "التلميذ"}\nالحصة: ${className}\nالتاريخ: ${when}\nالحالة: ${status}\nالدخول إلى المنصة: ${baseUrl}/parent-dashboard.html`,
    html: `<p><strong>التلميذ:</strong> ${student.studentName || "التلميذ"}</p><p><strong>الحصة:</strong> ${className}</p><p><strong>التاريخ:</strong> ${when}</p><p><strong>حالة الحضور:</strong> ${status}</p><p><a href="${baseUrl}/parent-dashboard.html">الدخول إلى المنصة</a></p>`,
  });
}

async function sendAbsentStudentEmails({ level, subject, sessionKey }) {
  if (!sessionKey || !isValidRecoveryToken(sessionKey) || level === GLOBAL_FREE_LEVEL) return;
  const [students, attendances] = await Promise.all([
    prisma.student.findMany({ where: { level }, select: { studentName: true, parentPhone: true, id: true } }),
    prisma.attendance.findMany({ where: { sessionKey }, select: { studentId: true } }),
  ]);
  const attended = new Set(attendances.map((attendance) => attendance.studentId));
  const when = new Date().toLocaleString("ar-DZ", { dateStyle: "medium", timeStyle: "short" });
  await Promise.allSettled(students.filter((student) => !attended.has(student.id)).map((student) => sendAttendanceEmail({
    student,
    subject,
    status: "غاب التلميذ عن الحصة",
    when,
  }).catch((error) => console.warn("Absence email failed:", error.message))));
}

async function sendLiveClassStartEmails({ level, subject, startedAt }) {
  const students = await prisma.student.findMany({ where: { level }, select: { studentName: true, parentPhone: true } });
  const baseUrl = String(process.env.APP_BASE_URL || process.env.PUBLIC_SITE_URL || "https://dr.africacold.fr").replace(/\/$/, "");
  const when = new Date(startedAt).toLocaleString("ar-DZ", { dateStyle: "medium", timeStyle: "short" });
  await Promise.allSettled(students.map((student) => sendVerifiedParentEmail({
    parentPhone: student.parentPhone,
    subject: `بدأت الحصة المباشرة: ${subject || "الحصة"}`,
    text: `الحصة: ${subject || "الحصة المباشرة"}\nالوقت: ${when}\nالأستاذ: ${process.env.TEACHER_NAME || "الأستاذ"}\nالدخول إلى الحصة: ${baseUrl}/parent-dashboard.html`,
    html: `<p><strong>الحصة:</strong> ${subject || "الحصة المباشرة"}</p><p><strong>الوقت:</strong> ${when}</p><p><strong>الأستاذ:</strong> ${process.env.TEACHER_NAME || "الأستاذ"}</p><p><a href="${baseUrl}/parent-dashboard.html">الدخول إلى الحصة</a></p>`,
  }).catch((error) => console.warn("Live class email failed:", error.message))));
}

async function recordClassParticipation({ studentId, level, subject, sessionKey }) {
  if (!isValidStudentId(studentId) || !isValidLevel(level) || !isValidActiveClassType(level, subject) || !isValidRecoveryToken(sessionKey)) return null;
  try {
    return await prisma.classParticipation.upsert({
      where: { studentId_sessionKey: { studentId, sessionKey } },
      create: { studentId, level, subject, sessionKey, count: 1 },
      update: { count: { increment: 1 }, lastParticipatedAt: new Date() },
      select: { id: true, studentId: true, level: true, subject: true, sessionKey: true, count: true, lastParticipatedAt: true },
    });
  } catch (error) {
    console.error("Class participation record failed:", error);
    return null;
  }
}

function isValidRecoveryToken(value) {
  return typeof value === "string" && /^[a-zA-Z0-9-]{16,128}$/.test(value);
}

async function findOpenScheduledClass(level, subject) {
  const now = new Date();
  const startOfDay = new Date(now);
  startOfDay.setHours(0, 0, 0, 0);
  const startOfNextDay = new Date(startOfDay);
  startOfNextDay.setDate(startOfNextDay.getDate() + 1);
  return prisma.scheduledClass.findFirst({
    where: {
      level,
      subject,
      status: { not: "COMPLETED" },
      scheduledAt: { gte: startOfDay, lt: startOfNextDay },
    },
    orderBy: { scheduledAt: "desc" },
    select: { id: true, level: true, subject: true, status: true, youtubeVideoId: true, scheduledAt: true },
  });
}

/**
 * Close a class for every currently connected participant. The class-ended
 * event is emitted before sockets leave, ensuring viewer pages can react.
 */
async function closeClassroom(level, reason) {
  const participants = await io.in(level).fetchSockets();
  const classSubject = activeSubjectByLevel.get(level) || null;
  const teacherParticipant = participants.find((participant) => participant.data.role === "teacher");
  void sendAbsentStudentEmails({ level, subject: classSubject, sessionKey: teacherParticipant?.data?.classResumeToken }).catch((error) => console.warn("Absence email job failed:", error.message));

  // Revoke authority first so no signaling event can be accepted while the
  // room is being cleaned up asynchronously.
  clearPendingTeacherRecovery(level);
  activeTeachersByLevel.delete(level);
  classroomSessions.end(level);
  activeCompanionsByLevel.delete(level);
  activeSubjectByLevel.delete(level);
  activeScheduledClassByLevel.delete(level);
  setScreenShareActive(level, false);
  teacherMicActiveByLevel.delete(level);
  openStudentMicsByLevel.delete(level);
  whiteboardAccessByLevel.delete(level);
  clearClassroomChatHistory(level);
  io.to(level).emit("class_ended", { level, reason });
  if (reason === "teacher_ended") {
    io.to(level).emit("class_ended_by_teacher", { level, reason });
  }
  // Parent dashboards join a separate passive lobby. They receive only the
  // live-state change—not attendee data, WebRTC signals, or media.
  io.to(`${level}_lobby`).emit("live_class_ended", { level, globalFree: level === GLOBAL_FREE_LEVEL, reason });
  const canonicalEndedLevel = canonicalLevel(level);
  if (canonicalEndedLevel !== level) {
    io.to(`${canonicalEndedLevel}_lobby`).emit("live_class_ended", { level, canonicalLevel: canonicalEndedLevel, globalFree: level === GLOBAL_FREE_LEVEL, reason });
    activeTeachersByLevel.delete(canonicalEndedLevel);
    activeSubjectByLevel.delete(canonicalEndedLevel);
  }

  await Promise.all(
    participants.map(async (participant) => {
      await participant.leave(level);
      users.delete(participant.id);
      resetClassroomData(participant, level);
    })
  );

  return participants.length;
}

setOnGeminiKeyUpdatedCallback((apiKey) => {
  classroomSessions.updateAllGeminiApiKeys(apiKey);
  io.emit("gemini_key_updated", { apiKey });
});

io.on("connection", (socket) => {
  socketConnected();
  liveDiagnostics.attachClientDiagnostics(socket);

  socket.on("teacher_update_gemini_key", async (data = {}, acknowledgement) => {
    try {
      const authenticatedTeacher = await requireTeacherSocketSession(socket, "teacher_update_gemini_key", acknowledgement);
      if (!authenticatedTeacher) return;
      const apiKey = typeof data.apiKey === "string" ? data.apiKey.trim() : "";
      saveGeminiApiKey(apiKey);
      classroomSessions.updateAllGeminiApiKeys(apiKey);
      io.emit("gemini_key_updated", { apiKey });
      if (typeof acknowledgement === "function") {
        acknowledgement({ ok: true, apiKey });
      }
    } catch (err) {
      if (typeof acknowledgement === "function") {
        acknowledgement({ ok: false, error: err.message });
      }
    }
  });
  socket.on("classroom_roster_request", (_data, acknowledgeRoster) => {
    if (typeof acknowledgeRoster !== "function") return;
    const level = socket.data.roomLevel;
    if (socket.data.role !== "teacher" || activeTeachersByLevel.get(level) !== socket.id) {
      return acknowledgeRoster({ ok: false });
    }
    const session = classroomSessions.get(level);
    if (!session) return acknowledgeRoster({ ok: false });
    const students = new Map();
    for (const peer of io.sockets.sockets.values()) {
      if (!peer.connected || peer.data.role !== "student" || peer.data.roomLevel !== level || !peer.data.studentId) continue;
      if (peer.data.classroomSessionId !== session.id) continue;
      const previous = students.get(peer.data.studentId);
      if (previous && previous.joinedAt > (peer.data.joinedAt || 0)) continue;
      students.set(peer.data.studentId, {
        socketId: peer.id, studentId: peer.data.studentId, studentName: peer.data.studentName,
        joinedAt: peer.data.joinedAt || 0, participationCount: peer.data.participationCount || 0,
        micEnabled: isStudentMicrophoneOpen(level, peer.id, peer.data.studentId),
      });
    }
    acknowledgeRoster({ ok: true, ...classroomSessions.publicInfo(level), students: [...students.values()] });
  });
  console.info(`[Socket.io] Client connected: ${socket.id}`);

  // Socket data is server-owned after room entry and is used for authorization.
  socket.data.role = null;
      socket.data.roomLevel = null;
    socket.data.studentAcademicLevel = null;
    socket.data.studentName = null;
    socket.data.studentId = null;

  socket.data.lobbyLevel = null;
  socket.data.publicRoomId = null;
  socket.data.publicRole = null;
  socket.data.publicNickname = null;
  socket.data.publicApprovalStatus = null;
  socket.data.publicApproved = false;
  socket.data.publicHandRaised = false;
  socket.data.publicMicOpen = false;
  socket.data.notificationRole = null;
  socket.data.notificationRecipientId = null;
  socket.data.notificationSessionId = null;
  socket.data.onlinePresenceSessionId = null;

  socket.on("register_online_presence", async (data = {}, acknowledgement) => {
    try {
      const token = typeof data.token === "string" ? data.token.trim() : "";
      if (!token) throw new Error("AUTH_REQUIRED");
      const user = await verifySessionToken(token);
      const role = String(user?.role || "").toLowerCase();
      if (!role || !["teacher", "admin", "parent"].includes(role)) throw new Error("FORBIDDEN");
      const sessionId = String(user.sessionId || socket.id).trim();
      let profiles = [];
      if (role === "parent") {
        const students = await prisma.student.findMany({ where: { parentPhone: String(user.phone || "") }, select: { id: true, studentName: true, level: true } });
        profiles = students.map((student) => ({ name: student.studentName, role: "student", level: student.level, studentId: student.id, sessionId }));
      } else {
        profiles = [{ name: role === "admin" ? (user.name || "الإدارة") : (process.env.TEACHER_NAME || "الأستاذ"), role, level: null, sessionId }];
      }
      onlinePresenceUsers.forEach((_profile, key) => { if (key.startsWith(`${socket.id}:`)) onlinePresenceUsers.delete(key); });
      profiles.forEach((profile) => onlinePresenceUsers.set(`${socket.id}:${profile.name}`, { ...profile, socketId: socket.id }));
      socket.data.onlinePresenceSessionId = sessionId;
      if (role === "teacher" || role === "admin") await socket.join("online_presence_viewers");
      const snapshot = onlinePresenceSnapshot();
      acknowledgement?.({ ok: true, count: snapshot.length, users: snapshot });
      broadcastOnlinePresence();
    } catch (error) {
      acknowledgement?.({ ok: false, error: "لا تملك صلاحية الاطلاع على المتصلين الآن." });
    }
  });

  socket.on("register_notification_socket", async (data = {}, acknowledgement) => {
    try {
      const token = typeof data.token === "string" ? data.token.trim() : "";
      if (!token) throw new Error("AUTH_REQUIRED");
      const user = await verifySessionToken(token);
      const role = user.role === "teacher" ? "teacher" : user.role === "parent" ? "parent" : "";
      const recipientId = role === "parent" ? String(user.phone || "") : role === "teacher" ? "teacher" : "";
      const sessionId = String(user.sessionId || "").trim();
      const room = notificationRoom(role, recipientId);
      const sessionRoom = notificationSessionRoom(sessionId);
      if (!room || !sessionRoom) throw new Error("INVALID_RECIPIENT");
      if (socket.data.notificationRole && socket.data.notificationRecipientId) {
        await socket.leave(notificationRoom(socket.data.notificationRole, socket.data.notificationRecipientId));
      }
      if (socket.data.notificationSessionId) {
        await socket.leave(notificationSessionRoom(socket.data.notificationSessionId));
      }
      socket.data.notificationRole = role;
      socket.data.notificationRecipientId = recipientId;
      socket.data.notificationSessionId = sessionId;
      await socket.join(room);
      await socket.join(sessionRoom);
      acknowledge?.({ ok: true, role, recipientId, sessionId });
    } catch (error) {
      acknowledge?.({ ok: false, error: "تعذر تسجيل قناة تنبيهات المتصفح." });
    }
  });

  /**
   * Public invite room: independent from all academic level, payment, subject,
   * and registration rules. The room owner shares screen/audio; visitors join
   * anonymously and receive only the public WebRTC signals and chat messages.
   */
  socket.on("public_host_start", async (data = {}, acknowledgement) => {
    const roomId = normalizeText(data.roomId);
    const hostToken = normalizeText(data.hostToken);
    if (!isValidPublicRoomId(roomId) || !isValidPublicRoomId(hostToken)) {
      return emitClassroomError(socket, "public_host_start", "رابط الدعوة غير صالح.", acknowledgement);
    }

    const roomName = publicRoomName(roomId);
    const existing = publicInviteRooms.get(roomId);
    const existingHost = existing?.hostSocketId ? io.sockets.sockets.get(existing.hostSocketId) : null;
    if (existingHost && existingHost.id !== socket.id) {
      return emitClassroomError(socket, "public_host_start", "هذه الدعوة قيد الاستخدام بالفعل.", acknowledgement);
    }
    if (existing?.hostToken && existing.hostToken !== hostToken) {
      return emitClassroomError(socket, "public_host_start", "رمز تحكم المضيف غير صالح.", acknowledgement);
    }

    await socket.join(roomName);
    socket.data.publicRoomId = roomId;
    socket.data.publicRole = "host";
    publicInviteRooms.set(roomId, { hostSocketId: socket.id, hostToken });
    void ensurePublicArchive(roomId).catch((error) => console.warn("Public archive init failed:", error.message));

    const guests = (await io.in(roomName).fetchSockets())
      .filter((peer) => peer.id !== socket.id && peer.data.publicRole === "guest")
      .map((peer) => ({
        socketId: peer.id,
        nickname: peer.data.publicNickname || "",
        approvalStatus: peer.data.publicApprovalStatus || "pending",
        handRaised: Boolean(peer.data.publicHandRaised),
        micOpen: Boolean(peer.data.publicMicOpen),
      }));
    guests.forEach((guest) => {
      socket.emit("public_guest_join_request", guest);
    });
    acknowledge(acknowledgement, { ok: true, roomId, guests });
  });

  socket.on("public_join_room", async (data = {}, acknowledgement) => {
    const roomId = normalizeText(data.roomId);
    const realName = normalizeText(data.realName || data.nickname).replace(/\s+/g, " ");
    if (!isValidPublicRoomId(roomId)) {
      return emitClassroomError(socket, "public_join_room", "رابط الحصة العامة غير صالح.", acknowledgement);
    }
    if (!isValidPublicRealName(realName)) {
      return emitClassroomError(socket, "public_join_room", "أدخل اسمك الحقيقي الكامل، مثل الاسم واللقب.", acknowledgement);
    }

    const room = publicInviteRooms.get(roomId);
    const hostSocketId = room?.hostSocketId || null;
    const hostSocket = hostSocketId ? io.sockets.sockets.get(hostSocketId) : null;
    if (!room || !hostSocket) {
      return emitClassroomError(socket, "public_join_room", "لا توجد حصة مجانية مفتوحة الآن.", acknowledgement);
    }

    const roomName = publicRoomName(roomId);
    await socket.join(roomName);
    socket.data.publicRoomId = roomId;
    socket.data.publicRole = "guest";
    socket.data.publicNickname = realName;
    socket.data.publicApprovalStatus = "pending";
    socket.data.publicApproved = false;
    socket.data.publicHandRaised = false;
    socket.data.publicMicOpen = false;
    void recordPublicAttendance({ roomId, socketId: socket.id, guestName: realName, event: "joined" }).catch((error) => console.warn("Public attendance save failed:", error.message));

    hostSocket.emit("public_guest_join_request", {
      socketId: socket.id,
      nickname: realName,
      approvalStatus: "pending",
      handRaised: false,
      micOpen: false,
    });
    acknowledge(acknowledgement, { ok: true, roomId, isLive: true, pendingApproval: true });
  });

  socket.on("public_approve_guest", async (data = {}, acknowledgement) => {
    const roomId = socket.data.publicRoomId;
    const targetSocketId = normalizeText(data.targetSocketId);
    const room = roomId ? publicInviteRooms.get(roomId) : null;
    const targetSocket = io.sockets.sockets.get(targetSocketId);
    if (
      !roomId || socket.data.publicRole !== "host" || room?.hostSocketId !== socket.id ||
      !targetSocket || targetSocket.data.publicRole !== "guest" ||
      targetSocket.data.publicRoomId !== roomId
    ) {
      return emitClassroomError(socket, "public_approve_guest", "تعذر قبول طلب الدخول.", acknowledgement);
    }

    targetSocket.data.publicApproved = true;
    targetSocket.data.publicApprovalStatus = "approved";
    void recordPublicAttendance({ roomId, socketId: targetSocket.id, guestName: targetSocket.data.publicNickname || "ضيف", event: "approved" }).catch((error) => console.warn("Public approval archive failed:", error.message));
    targetSocket.emit("public_guest_approval", { approved: true, message: "تم قبول دخولك من الأستاذ." });
    io.to(socket.id).emit("public_guest_approved", {
      socketId: targetSocket.id,
      nickname: targetSocket.data.publicNickname,
      approvalStatus: "approved",
      handRaised: false,
      micOpen: false,
    });
    acknowledge(acknowledgement, { ok: true });
  });

  socket.on("public_reject_guest", async (data = {}, acknowledgement) => {
    const roomId = socket.data.publicRoomId;
    const targetSocketId = normalizeText(data.targetSocketId);
    const room = roomId ? publicInviteRooms.get(roomId) : null;
    const targetSocket = io.sockets.sockets.get(targetSocketId);
    if (
      !roomId || socket.data.publicRole !== "host" || room?.hostSocketId !== socket.id ||
      !targetSocket || targetSocket.data.publicRole !== "guest" ||
      targetSocket.data.publicRoomId !== roomId
    ) {
      return emitClassroomError(socket, "public_reject_guest", "تعذر رفض طلب الدخول.", acknowledgement);
    }

    const roomName = publicRoomName(roomId);
    targetSocket.emit("public_guest_approval", {
      approved: false,
      message: "يجب إدخال اسمك الحقيقي الكامل حتى يسمح لك الأستاذ بالدخول.",
    });
    await targetSocket.leave(roomName);
    targetSocket.data.publicRoomId = null;
    targetSocket.data.publicRole = null;
    targetSocket.data.publicNickname = null;
    targetSocket.data.publicApprovalStatus = null;
    targetSocket.data.publicApproved = false;
    io.to(socket.id).emit("public_guest_rejected", { socketId: targetSocket.id });
    acknowledge(acknowledgement, { ok: true });
  });

  socket.on("public_webrtc_offer", (data = {}, acknowledgement) => {
    const targetSocketId = normalizeText(data.targetSocketId);
    const targetSocket = io.sockets.sockets.get(targetSocketId);
    if (
      !["host", "guest"].includes(socket.data.publicRole) ||
      (socket.data.publicRole === "guest" && socket.data.publicApproved !== true) ||
      !targetSocket ||
      !isInSamePublicRoom(socket, targetSocket) ||
      !isValidSessionDescription(data.sdp)
    ) {
      return emitClassroomError(socket, "public_webrtc_offer", "تعذر إرسال بث الدعوة العامة.", acknowledgement);
    }
    targetSocket.emit("public_webrtc_offer", { fromSocketId: socket.id, sdp: data.sdp });
    acknowledge(acknowledgement, { ok: true });
  });

  socket.on("public_webrtc_answer", (data = {}, acknowledgement) => {
    const targetSocketId = normalizeText(data.targetSocketId);
    const targetSocket = io.sockets.sockets.get(targetSocketId);
    if (
      !["host", "guest"].includes(socket.data.publicRole) ||
      (socket.data.publicRole === "guest" && socket.data.publicApproved !== true) ||
      !targetSocket ||
      !isInSamePublicRoom(socket, targetSocket) ||
      !isValidSessionDescription(data.sdp)
    ) {
      return emitClassroomError(socket, "public_webrtc_answer", "تعذر تأكيد بث الدعوة العامة.", acknowledgement);
    }
    targetSocket.emit("public_webrtc_answer", { fromSocketId: socket.id, sdp: data.sdp });
    acknowledge(acknowledgement, { ok: true });
  });

  socket.on("public_webrtc_ice", (data = {}, acknowledgement) => {
    const targetSocketId = normalizeText(data.targetSocketId);
    const targetSocket = io.sockets.sockets.get(targetSocketId);
    if (
      !targetSocket ||
      (socket.data.publicRole === "guest" && socket.data.publicApproved !== true) ||
      !isInSamePublicRoom(socket, targetSocket) ||
      !isValidIceCandidate(data.candidate)
    ) {
      return emitClassroomError(socket, "public_webrtc_ice", "تعذر ربط بث الدعوة العامة.", acknowledgement);
    }
    targetSocket.emit("public_webrtc_ice", { fromSocketId: socket.id, candidate: data.candidate });
    acknowledge(acknowledgement, { ok: true });
  });

  socket.on("public_raise_hand", (data = {}, acknowledgement) => {
    const roomId = socket.data.publicRoomId;
    if (!roomId || socket.data.publicRole !== "guest" || socket.data.publicApproved !== true) {
      return emitClassroomError(socket, "public_raise_hand", "انتظر موافقة الأستاذ أولًا.", acknowledgement);
    }
    socket.data.publicHandRaised = data.raised !== false;
    const room = publicInviteRooms.get(roomId);
    if (room?.hostSocketId) {
      io.to(room.hostSocketId).emit("public_guest_hand_state", {
        socketId: socket.id,
        nickname: socket.data.publicNickname || "ضيف",
        handRaised: socket.data.publicHandRaised,
      });
    }
    acknowledge(acknowledgement, { ok: true, handRaised: socket.data.publicHandRaised });
  });

  socket.on("public_set_guest_mic", (data = {}, acknowledgement) => {
    const roomId = socket.data.publicRoomId;
    const targetSocketId = normalizeText(data.targetSocketId);
    const targetSocket = io.sockets.sockets.get(targetSocketId);
    const room = roomId ? publicInviteRooms.get(roomId) : null;
    if (
      !roomId || socket.data.publicRole !== "host" || room?.hostSocketId !== socket.id ||
      !targetSocket || targetSocket.data.publicRole !== "guest" || targetSocket.data.publicApproved !== true ||
      !isInSamePublicRoom(socket, targetSocket)
    ) {
      return emitClassroomError(socket, "public_set_guest_mic", "تعذر تحديث مايك الحاضر.", acknowledgement);
    }
    const open = data.open === true;
    targetSocket.data.publicMicOpen = open;
    if (open) targetSocket.data.publicHandRaised = false;
    targetSocket.emit("public_mic_permission", { open });
    io.to(socket.id).emit("public_guest_mic_state", {
      socketId: targetSocket.id,
      nickname: targetSocket.data.publicNickname || "ضيف",
      handRaised: Boolean(targetSocket.data.publicHandRaised),
      micOpen: open,
    });
    acknowledge(acknowledgement, { ok: true, open });
  });

  socket.on("public_chat_message", (data = {}, acknowledgement) => {
    const message = normalizeChatMessage(data.message);
    const roomId = socket.data.publicRoomId;
    if (!roomId || !message || (socket.data.publicRole === "guest" && socket.data.publicApproved !== true)) {
      return emitClassroomError(socket, "public_chat_message", "انتظر موافقة الأستاذ قبل استخدام الدردشة.", acknowledgement);
    }
    const sentAt = new Date().toISOString();
    io.to(publicRoomName(roomId)).emit("public_chat_message", {
      sender: socket.data.publicRole === "host" ? "الأستاذ" : (socket.data.publicNickname || "ضيف"),
      message,
      sentAt,
    });
    void appendPublicChat(roomId, { sender: socket.data.publicRole === "host" ? "الأستاذ" : (socket.data.publicNickname || "ضيف"), message, sentAt }).catch((error) => console.warn("Public chat archive failed:", error.message));
    acknowledge(acknowledgement, { ok: true });
  });

  socket.on("public_host_end", async (_data = {}, acknowledgement) => {
    const roomId = socket.data.publicRoomId;
    const room = roomId ? publicInviteRooms.get(roomId) : null;
    if (!roomId || socket.data.publicRole !== "host" || room?.hostSocketId !== socket.id) {
      return emitClassroomError(socket, "public_host_end", "لا تملك صلاحية إنهاء هذه الدعوة.", acknowledgement);
    }
    const roomName = publicRoomName(roomId);
    publicInviteRooms.delete(roomId);
    void finishPublicArchive(roomId).catch((error) => console.warn("Public archive finish failed:", error.message));
    io.to(roomName).emit("public_room_ended", { roomId });
    const peers = await io.in(roomName).fetchSockets();
    await Promise.all(peers.map(async (peer) => {
      await peer.leave(roomName);
      peer.data.publicRoomId = null;
      peer.data.publicRole = null;
    }));
    acknowledge(acknowledgement, { ok: true });
  });

  /**
   * Parent dashboards observe a passive room for the student's level. Lobby
   * members never join the WebRTC classroom room and receive no peer details.
   * Payload: { level }
   */
  socket.on("join_level_lobby", async (data = {}, acknowledgement) => {
    try {
      const level = canonicalLevel(data.level);
      if (!(await requireParentMessengerSocketSession(socket, "join_level_lobby", acknowledgement))) return;

      if (!isValidLevel(level) || level === GLOBAL_FREE_LEVEL) {
        return emitClassroomError(
          socket,
          "join_level_lobby",
          "المستوى الدراسي غير صالح.",
          acknowledgement
        );
      }

      if (socket.data.lobbyLevel && socket.data.lobbyLevel !== level) {
        await socket.leave(`${socket.data.lobbyLevel}_lobby`);
      }

      await socket.join(`${level}_lobby`);
      if (data.level && normalizeText(data.level) !== level) {
        await socket.join(`${normalizeText(data.level)}_lobby`);
      }
      await socket.join(`${GLOBAL_FREE_LEVEL}_lobby`);
      socket.data.lobbyLevel = level;

      const teacherSocketId = activeTeachersByLevel.get(level) || (data.level ? activeTeachersByLevel.get(normalizeText(data.level)) : null);
      const teacherSocket = teacherSocketId
        ? io.sockets.sockets.get(teacherSocketId)
        : null;
      const globalTeacherSocketId = activeTeachersByLevel.get(GLOBAL_FREE_LEVEL);
      const globalTeacherSocket = globalTeacherSocketId
        ? io.sockets.sockets.get(globalTeacherSocketId)
        : null;
      const isGlobalFreeLive = Boolean(
        globalTeacherSocket &&
        activeSubjectByLevel.get(GLOBAL_FREE_LEVEL) === "FREE" &&
        isInLevelRoom(globalTeacherSocket, GLOBAL_FREE_LEVEL)
      );
      const isClassLive = Boolean(teacherSocket && isInLevelRoom(teacherSocket, level));
      const isClassRecovering = pendingTeacherRecoveryByLevel.has(level);
      const teacherAbsence = await prisma.teacherAbsence.findUnique({
        where: { level },
        select: { isAbsent: true, updatedAt: true },
      });

      const subject = activeSubjectByLevel.get(level) || null;
      const lobbyClassPayload = {
        level,
        subject,
        subjectLabel: getLiveSubjectLabel(subject),
        startedAt: new Date().toISOString(),
      };
      if (isClassLive) {
        socket.emit("live_class_started", lobbyClassPayload);
      } else if (isClassRecovering) {
        socket.emit("live_class_recovering", lobbyClassPayload);
      } else if (teacherSocketId) {
        activeTeachersByLevel.delete(level);
        activeSubjectByLevel.delete(level);
      }

      if (isGlobalFreeLive) {
        socket.emit("live_class_started", {
          level: GLOBAL_FREE_LEVEL,
          subject: "FREE",
          subjectLabel: "حصة مجانية مفتوحة للجميع",
          globalFree: true,
          startedAt: new Date().toISOString(),
        });
      }

      acknowledge(acknowledgement, {
        ok: true,
        level,
        subject: isGlobalFreeLive ? "FREE" : subject,
        isClassLive: isClassLive || isGlobalFreeLive,
        isClassRecovering: isClassRecovering || pendingTeacherRecoveryByLevel.has(GLOBAL_FREE_LEVEL),
        globalFree: isGlobalFreeLive,
        teacherAbsent: Boolean(teacherAbsence?.isAbsent),
        absenceUpdatedAt: teacherAbsence?.updatedAt || null,
      });
    } catch (error) {
      console.error("[Socket.io] join_level_lobby failed:", error);
      emitClassroomError(
        socket,
        "join_level_lobby",
        "تعذر متابعة حالة الحصة الآن. حاول مرة أخرى.",
        acknowledgement
      );
    }
  });

  socket.on("teacher_find_open_class", async (data = {}, acknowledgement) => {
    try {
      const authenticatedTeacher = await requireTeacherSocketSession(socket, "teacher_find_open_class", acknowledgement);
      if (!authenticatedTeacher) return;
      const level = normalizeText(data.level);
      const subject = normalizeText(data.subject).toUpperCase();
      if (!isValidLevel(level) || !isValidActiveClassType(level, subject)) {
        return acknowledge(acknowledgement, { ok: true, scheduledClass: null });
      }
      const scheduledClass = await findOpenScheduledClass(level, subject);
      return acknowledge(acknowledgement, { ok: true, scheduledClass });
    } catch (error) {
      console.error("[Socket.io] teacher_find_open_class failed:", error);
      return acknowledge(acknowledgement, { ok: false, scheduledClass: null });
    }
  });

  /**
   * Teacher starts a classroom for exactly one study level.
   * Payload: { level, subject }
   */
  socket.on("teacher_start_room", async (data = {}, acknowledgement) => {
    try {
      const authenticatedTeacher = await requireTeacherSocketSession(socket, "teacher_start_room", acknowledgement);
      if (!authenticatedTeacher) return;

      const rawLevel = normalizeText(data.level);
      const level = canonicalLevel(rawLevel);
      let subject = normalizeText(data.subject).toUpperCase();
      const resumeToken = normalizeText(data.resumeToken);

      if (!isValidLevel(level)) {
        return emitClassroomError(
          socket,
          "teacher_start_room",
          "المستوى الدراسي غير صالح.",
          acknowledgement
        );
      }

      if (!isValidActiveClassType(level, subject)) {
        const message =
          level === UNIVERSITY_LEVEL
            ? "اختر نوع اشتراك صالحًا للحصة: مدفوع أو مجاني."
            : "اختر مادة صالحة للحصة: الرياضيات أو الفيزياء.";
        return emitClassroomError(socket, "teacher_start_room", message, acknowledgement);
      }

      const pendingRecovery = pendingTeacherRecoveryByLevel.get(level);
      const existingSession = classroomSessions.get(level);
      if (existingSession && (existingSession.teacherId !== String(authenticatedTeacher.id || "teacher") || existingSession.subject !== subject)) {
        return emitClassroomError(socket, "teacher_start_room", "هذه الحصة تخص أستاذًا أو مادة أخرى. أنهِ الحصة الأصلية أولًا.", acknowledgement);
      }
      const recoveryRequested = Boolean(data.isRecovery || data.forceResume || !resumeToken);
      if (!isValidRecoveryToken(resumeToken) && !(pendingRecovery && recoveryRequested)) {
        return emitClassroomError(
          socket,
          "teacher_start_room",
          "تعذر تأكيد جلسة الاستوديو. أعد بدء الحصة.",
          acknowledgement
        );
      }

      // A socket must leave/end its current room instead of silently changing
      // role or level, which avoids orphaned classroom state.
      if (socket.data.roomLevel && socket.data.roomLevel !== level) {
        return emitClassroomError(
          socket,
          "teacher_start_room",
          "أنهِ أو غادر القسم الحالي قبل بدء قسم جديد.",
          acknowledgement
        );
      }

      if (socket.data.role && socket.data.role !== "teacher") {
        return emitClassroomError(
          socket,
          "teacher_start_room",
          "هذه الجلسة منضمة بالفعل إلى القسم كتلميذ.",
          acknowledgement
        );
      }

      const currentTeacherSocketId = activeTeachersByLevel.get(level);
      const currentTeacherSocket = currentTeacherSocketId
        ? io.sockets.sockets.get(currentTeacherSocketId)
        : null;
      const scheduledClass = activeScheduledClassByLevel.get(level) || await findOpenScheduledClass(level, subject);

      // Check if this incoming socket is the teacher resuming the same active session
      const isSameTeacherSession = Boolean(
        currentTeacherSocket &&
        currentTeacherSocket.id !== socket.id &&
        (
          (isValidRecoveryToken(resumeToken) &&
           (currentTeacherSocket.data?.classResumeToken === resumeToken || pendingRecovery?.resumeToken === resumeToken)) ||
          (currentTeacherSocket.data?.teacherId &&
           authenticatedTeacher?.id &&
           String(currentTeacherSocket.data.teacherId) === String(authenticatedTeacher.id)) ||
          recoveryRequested
        )
      );

      if (isSameTeacherSession && currentTeacherSocket) {
        console.info(`[Socket.io] Teacher reconnecting on level ${level}: replacing stale socket ${currentTeacherSocket.id} with ${socket.id}`);
        try {
          currentTeacherSocket.data.replacedByNewSocket = true;
          currentTeacherSocket.leave(level);
          currentTeacherSocket.disconnect(true);
        } catch (ignored) {}
        activeTeachersByLevel.delete(level);
      } else if (currentTeacherSocket && currentTeacherSocket.id !== socket.id) {
        return emitClassroomError(
          socket,
          "teacher_start_room",
          "توجد حصة مباشرة نشطة لهذا المستوى بالفعل.",
          acknowledgement
        );
      }

      const isResuming = Boolean(
        isSameTeacherSession ||
        pendingRecovery ||
        (isValidRecoveryToken(resumeToken) && activeSubjectByLevel.has(level)) ||
        (scheduledClass && (!currentTeacherSocket || isSameTeacherSession))
      );

      // Only the teacher that started this class can reclaim it during the
      // short recovery window. This prevents another browser from hijacking a
      // live room after an interrupted network connection.
      if (pendingRecovery) {
        if (!recoveryRequested && pendingRecovery.resumeToken !== resumeToken) {
          return emitClassroomError(
            socket,
            "teacher_start_room",
            "الحصة تستعيد اتصال الأستاذ. لا يمكن بدء جلسة جديدة لهذا المستوى الآن.",
            acknowledgement
          );
        }
        if (pendingRecovery.subject !== subject) {
          return emitClassroomError(
            socket,
            "teacher_start_room",
            "لا يمكن تغيير مادة الحصة أثناء استعادة الاتصال.",
            acknowledgement
          );
        }
        console.info(`[Recovery] استعادة الحصة بنجاح للمستوى: ${level}`);
        clearPendingTeacherRecovery(level);
      } else if (!currentTeacherSocket && currentTeacherSocketId) {
        // Clear only truly stale state. A room in a pending recovery window is
        // deliberately preserved above.
        activeTeachersByLevel.delete(level);
        activeSubjectByLevel.delete(level);
      }

      const effectiveResumeToken = isValidRecoveryToken(resumeToken)
        ? resumeToken
        : pendingRecovery?.resumeToken;
      const classroomSession = classroomSessions.start(level, authenticatedTeacher.id || "teacher", subject);
      await socket.join(level);
      if (rawLevel && rawLevel !== level) {
        await socket.join(rawLevel);
      }
      socket.data.role = "teacher";
      socket.data.roomLevel = level;
      socket.data.rawRoomLevel = rawLevel;
      socket.data.studentName = null;
      socket.data.classResumeToken = effectiveResumeToken;
      socket.data.teacherId = authenticatedTeacher?.id || null;
      socket.data.classroomSessionId = classroomSession.id;
      activeTeachersByLevel.set(level, socket.id);
      activeSubjectByLevel.set(level, subject);
      if (rawLevel && rawLevel !== level) {
        activeTeachersByLevel.set(rawLevel, socket.id);
        activeSubjectByLevel.set(rawLevel, subject);
      }
      if (scheduledClass?.id) activeScheduledClassByLevel.set(level, scheduledClass);
      if (!isResuming && !currentTeacherSocket) {
        clearClassroomChatHistory(level);
      }
      // A new teacher page has no active display stream until it explicitly
      // publishes screen-share state after the room handshake.
      setScreenShareActive(level, false);
      setTeacherMicActive(level, true);
      users.set(socket.id, { role: "teacher", level, name: "الأستاذ", teacherId: authenticatedTeacher?.id || "teacher" });

      const recoveryStudents = isResuming
        ? await Promise.all((await io.in(level).fetchSockets())
            .filter((participant) => participant.id !== socket.id && participant.data.role === "student")
            .map(async (participant) => {
              const participationCount = await getStudent24HourParticipation(participant.data.studentId);
              participant.data.participationCount = participationCount;
              return {
                socketId: participant.id,
                studentId: participant.data.studentId || null,
                studentName: participant.data.studentName || "تلميذ",
                micEnabled: isStudentMicrophoneOpen(level, participant.id),
                participationCount,
              };
            }))
        : [];

      const isGlobalFreeClass = level === GLOBAL_FREE_LEVEL && subject === "FREE";
      const liveClassPayload = {
        level,
        subject,
        scheduledClassId: scheduledClass?.id || null,
        youtubeVideoId: scheduledClass?.youtubeVideoId || null,
        subjectLabel: isGlobalFreeClass ? "حصة مجانية مفتوحة للجميع" : getLiveSubjectLabel(subject),
        globalFree: isGlobalFreeClass,
        startedAt: new Date().toISOString(),
      };
      if (!isResuming) {
        void sendLiveClassStartEmails(liveClassPayload).catch((error) => console.warn("Live class start email job failed:", error.message));
      }

      if (isResuming) {
        io.to(level).emit("teacher_reconnected", { level, subject, globalFree: isGlobalFreeClass });
        if (isGlobalFreeClass) {
          const lobbySockets = await io.fetchSockets();
          lobbySockets.filter((peer) => peer.data.lobbyLevel).forEach((peer) => peer.emit("live_class_resumed", liveClassPayload));
        } else {
          io.to(`${level}_lobby`).emit("live_class_resumed", liveClassPayload);
          if (rawLevel && rawLevel !== level) {
            io.to(`${rawLevel}_lobby`).emit("live_class_resumed", liveClassPayload);
          }
          const lobbySockets = await io.fetchSockets();
          lobbySockets.forEach((peer) => {
            if (peer.data.lobbyLevel && (peer.data.lobbyLevel === level || canonicalLevel(peer.data.lobbyLevel) === level || peer.data.lobbyLevel === rawLevel)) {
              peer.emit("live_class_resumed", liveClassPayload);
            }
          });
        }
        socket.emit("recovery_students", { level, students: recoveryStudents });
      } else if (isGlobalFreeClass) {
        const lobbySockets = await io.fetchSockets();
        lobbySockets.filter((peer) => peer.data.lobbyLevel).forEach((peer) => peer.emit("live_class_started", liveClassPayload));
      } else {
        // Broadcast immediately without delay across canonical and raw lobby channels
        io.to(`${level}_lobby`).emit("live_class_started", liveClassPayload);
        if (rawLevel && rawLevel !== level) {
          io.to(`${rawLevel}_lobby`).emit("live_class_started", liveClassPayload);
        }
        const lobbySockets = await io.fetchSockets();
        lobbySockets.forEach((peer) => {
          if (peer.data.lobbyLevel && (peer.data.lobbyLevel === level || canonicalLevel(peer.data.lobbyLevel) === level || peer.data.lobbyLevel === rawLevel)) {
            peer.emit("live_class_started", liveClassPayload);
          }
        });
      }

      emitClassroomChatHistory(socket, level);
      socket.emit("room_ready", { ...classroomSessions.publicInfo(level), level, subject, scheduledClassId: scheduledClass?.id || null, youtubeVideoId: scheduledClass?.youtubeVideoId || null, role: "teacher", resumed: isResuming, globalFree: isGlobalFreeClass });
      acknowledge(acknowledgement, { ...classroomSessions.publicInfo(level), ok: true, level, subject, scheduledClassId: scheduledClass?.id || null, youtubeVideoId: scheduledClass?.youtubeVideoId || null, role: "teacher", resumed: isResuming, globalFree: isGlobalFreeClass });
      console.info(`[Socket.io] Teacher ${socket.id} ${isResuming ? "resumed" : "started"} room: ${level} (${subject})`);
    } catch (error) {
      console.error("[Socket.io] teacher_start_room failed:", error);
      emitClassroomError(
        socket,
        "teacher_start_room",
        "تعذر بدء الحصة الآن. حاول مرة أخرى.",
        acknowledgement
      );
    }
  });

  /**
   * Teacher checks whether there is an active classroom being broadcasted from PC.
   * Useful when opening the mobile studio to switch into companion monitor mode.
   */
  socket.on("teacher_check_active_room", async (data = {}, acknowledgement) => {
    try {
      const authenticatedTeacher = await requireTeacherSocketSession(socket, "teacher_check_active_room", acknowledgement);
      if (!authenticatedTeacher) return;

      const requestedLevel = normalizeText(data.level);
      let foundLevel = null;
      let foundSubject = null;
      let teacherSocketId = null;

      const candidateLevels = requestedLevel ? [requestedLevel, ...academicLevelCandidates(requestedLevel)] : [];
      for (const lvl of candidateLevels) {
        if (lvl && isValidLevel(lvl)) {
          const tSockId = activeTeachersByLevel.get(lvl);
          const tSock = tSockId ? io.sockets.sockets.get(tSockId) : null;
          if (tSock && tSock.connected && tSock.id !== socket.id) {
            foundLevel = lvl;
            foundSubject = activeSubjectByLevel.get(lvl) || "MATH";
            teacherSocketId = tSockId;
            break;
          }
        }
      }

      if (!foundLevel) {
        for (const [lvl, tSockId] of activeTeachersByLevel.entries()) {
          const tSock = tSockId ? io.sockets.sockets.get(tSockId) : null;
          if (tSock && tSock.connected && tSock.id !== socket.id) {
            foundLevel = lvl;
            foundSubject = activeSubjectByLevel.get(lvl) || "MATH";
            teacherSocketId = tSockId;
            break;
          }
        }
      }

      if (foundLevel) {
        const candidateRoomLevels = [foundLevel, ...academicLevelCandidates(foundLevel)];
        const presentStudents = [];
        const seenStudentIds = new Set();

        for (const roomLvl of candidateRoomLevels) {
          const roomSockets = io.sockets.adapter.rooms.get(roomLvl);
          if (roomSockets) {
            for (const sid of roomSockets) {
              const s = io.sockets.sockets.get(sid);
              if (s && s.data && s.data.role === "student" && s.id !== socket.id) {
                const sId = s.data.studentId || users.get(s.id)?.studentId || sid;
                if (!seenStudentIds.has(sId)) {
                  seenStudentIds.add(sId);
                  const pCount = s.data.participationCount !== undefined
                    ? s.data.participationCount
                    : (s.data.studentId ? await getStudent24HourParticipation(s.data.studentId) : 0);
                  presentStudents.push({
                    socketId: s.id,
                    studentId: s.data.studentId || users.get(s.id)?.studentId || null,
                    studentName: s.data.studentName || users.get(s.id)?.name || "تلميذ",
                    participationCount: pCount,
                    handRaised: Boolean(s.data.handRaised),
                    micEnabled: isStudentMicrophoneOpen(foundLevel, s.id),
                  });
                }
              }
            }
          }
        }

        return acknowledge(acknowledgement, {
          ok: true,
          active: true,
          hasActiveRoom: true,
          level: foundLevel,
          subject: foundSubject,
          subjectLabel: getLiveSubjectLabel(foundSubject),
          teacherSocketId,
          presentStudents,
        });
      }

      return acknowledge(acknowledgement, {
        ok: true,
        active: false,
        hasActiveRoom: false,
      });
    } catch (err) {
      console.error("[Socket.io] teacher_check_active_room failed:", err);
      acknowledge(acknowledgement, { ok: false, active: false, hasActiveRoom: false });
    }
  });

  /**
   * Teacher joins an active room from mobile as a companion controller & monitor.
   * Receives WebRTC stream from the PC teacher, syncs attendance/chat, and allows
   * calling absentees via WhatsApp or phone.
   */
  socket.on("teacher_companion_join", async (data = {}, acknowledgement) => {
    try {
      const authenticatedTeacher = await requireTeacherSocketSession(socket, "teacher_companion_join", acknowledgement);
      if (!authenticatedTeacher) return;

      const requestedLevel = normalizeText(data.level);
      let level = null;
      let teacherSocketId = null;

      const candidateLevels = requestedLevel ? [requestedLevel, ...academicLevelCandidates(requestedLevel)] : [];
      for (const lvl of candidateLevels) {
        if (lvl && isValidLevel(lvl)) {
          const tSockId = activeTeachersByLevel.get(lvl);
          const tSock = tSockId ? io.sockets.sockets.get(tSockId) : null;
          if (tSock && tSock.connected && tSock.id !== socket.id) {
            level = lvl;
            teacherSocketId = tSockId;
            break;
          }
        }
      }

      if (!level) {
        for (const [lvl, tSockId] of activeTeachersByLevel.entries()) {
          const tSock = tSockId ? io.sockets.sockets.get(tSockId) : null;
          if (tSock && tSock.connected && tSock.id !== socket.id) {
            level = lvl;
            teacherSocketId = tSockId;
            break;
          }
        }
      }

      if (!level || !teacherSocketId) {
        return emitClassroomError(
          socket,
          "teacher_companion_join",
          "لا يوجد بث مباشر نشط من الحاسوب لهذا المستوى حالياً.",
          acknowledgement
        );
      }

      await socket.join(level);
      socket.data.role = "teacher_companion";
      socket.data.roomLevel = level;
      socket.data.teacherId = authenticatedTeacher.id;

      let companions = activeCompanionsByLevel.get(level);
      if (!companions) {
        companions = new Set();
        activeCompanionsByLevel.set(level, companions);
      }
      companions.add(socket.id);

      // Gather all currently present students in this classroom across candidate levels
      const candidateRoomLevels = [level, ...academicLevelCandidates(level)];
      const currentStudents = [];
      const seenStudentIds = new Set();

      for (const roomLvl of candidateRoomLevels) {
        const roomSockets = io.sockets.adapter.rooms.get(roomLvl);
        if (roomSockets) {
          for (const sid of roomSockets) {
            const s = io.sockets.sockets.get(sid);
            if (s && s.data && s.data.role === "student" && s.id !== socket.id) {
              const sId = s.data.studentId || users.get(s.id)?.studentId || sid;
              if (!seenStudentIds.has(sId)) {
                seenStudentIds.add(sId);
                const pCount = s.data.participationCount !== undefined
                  ? s.data.participationCount
                  : (s.data.studentId ? await getStudent24HourParticipation(s.data.studentId) : 0);
                currentStudents.push({
                  socketId: s.id,
                  studentId: s.data.studentId || users.get(s.id)?.studentId || null,
                  studentName: s.data.studentName || users.get(s.id)?.name || "تلميذ",
                  participationCount: pCount,
                  handRaised: Boolean(s.data.handRaised),
                  micEnabled: isStudentMicrophoneOpen(level, s.id),
                });
              }
            }
          }
        }
      }

      // Signal the primary PC broadcaster so its RTCPeerConnection sends screen/video/audio to this companion
      io.to(teacherSocketId).emit("student_joined", {
        socketId: socket.id,
        studentId: `TEACHER_COMPANION_${socket.id}`,
        studentName: "مساعد الأستاذ (الهاتف)",
        isCompanion: true,
      });

      emitClassroomChatHistory(socket, level);

      // Immediately transmit the existing students to the companion so mobile attendance syncs
      for (const st of currentStudents) {
        socket.emit("student_joined", st);
        if (st.handRaised) {
          socket.emit("hand_raised", {
            socketId: st.socketId,
            studentId: st.studentId,
            studentName: st.studentName,
            level,
          });
        }
      }

      acknowledge(acknowledgement, {
        ok: true,
        companion: true,
        level,
        subject: activeSubjectByLevel.get(level) || "MATH",
        teacherSocketId,
        screenShareActive: isScreenShareActive(level),
        currentStudents,
      });
      console.info(`[Socket.io] Teacher companion joined room ${level} from ${socket.id} (${currentStudents.length} students present)`);
    } catch (err) {
      console.error("[Socket.io] teacher_companion_join failed:", err);
      emitClassroomError(socket, "teacher_companion_join", "تعذر الانضمام كمساعد.", acknowledgement);
    }
  });

  /**
   * Student joins the live class for one level.
   * Payload: { level, studentId }. The server resolves the name and level from
   * the database; a client-supplied name is never used for attendance logging.
   */
  socket.on("student_join_room", async (data = {}, acknowledgement) => {
    const joinStartedAt = Date.now();
    const joinTiming = {};
    try {
      const level = canonicalLevel(data.level);
      const studentId = normalizeText(data.studentId);
      if (!(await requireParentMessengerSocketSession(socket, "student_join_room", acknowledgement))) return;
      joinTiming.sessionCheckMs = Date.now() - joinStartedAt;

      if (!isValidLevel(level) || !isValidStudentId(studentId)) {
        return emitClassroomError(
          socket,
          "student_join_room",
          "بيانات الالتحاق بالحصة غير صالحة.",
          acknowledgement
        );
      }

      const student = await prisma.student.findUnique({
        where: { id: studentId },
        select: {
          id: true,
          studentName: true,
          parentPhone: true,
          level: true,
          liveAccessEnabled: true,
          paymentStatus: true,
          paymentStage: true,
          subscriptionEndDate: true,
          accountActive: true,
          cardReuploadRequested: true,
          mathEnrollment: true,
          physicsEnrollment: true,
        },
      });
      joinTiming.studentLookupMs = Date.now() - joinStartedAt - joinTiming.sessionCheckMs;

      if (!student || canonicalLevel(student.level) !== level || !isValidStudentName(student.studentName)) {
        return emitClassroomError(
          socket,
          "student_join_room",
          "تعذر التحقق من بيانات التلميذ لهذا المستوى.",
          acknowledgement
        );
      }

      if (student.subscriptionEndDate) {
        const endDate = new Date(student.subscriptionEndDate);
        const now = new Date();
        const endCalendar = new Date(endDate.getFullYear(), endDate.getMonth(), endDate.getDate());
        const nowCalendar = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        if (endCalendar.getTime() - nowCalendar.getTime() < 0) {
          return emitClassroomError(
            socket,
            "student_join_room",
            "انتهت فترة اشتراك التلميذ. يرجى تسديد الاشتراك وتجديده للدخول إلى الحصص.",
            acknowledgement
          );
        }
      }

      const globalTeacherSocketId = activeTeachersByLevel.get(GLOBAL_FREE_LEVEL);
      const globalTeacherSocket = globalTeacherSocketId
        ? io.sockets.sockets.get(globalTeacherSocketId)
        : null;
      const isGlobalFreeActive = Boolean(
        globalTeacherSocket &&
        activeSubjectByLevel.get(GLOBAL_FREE_LEVEL) === "FREE" &&
        isInLevelRoom(globalTeacherSocket, GLOBAL_FREE_LEVEL)
      );
      const classroomLevel = isGlobalFreeActive ? GLOBAL_FREE_LEVEL : level;
      const activeSubject = activeSubjectByLevel.get(classroomLevel);
      const isFreeClass = isGlobalFreeActive || activeSubject === "FREE";

      // Normal classes retain their existing payment rules. A global FREE class
      // is open to every registered student, regardless of payment status.
      const hasSecondaryPaymentAccess =
        student.level !== UNIVERSITY_LEVEL && (Boolean(student.subscriptionEndDate && new Date(student.subscriptionEndDate) >= new Date(new Date().setHours(0, 0, 0, 0))) || ["PAID", "PROMISED"].includes(student.paymentStage));
      if (!isGlobalFreeActive && !student.liveAccessEnabled && !hasSecondaryPaymentAccess && !isFreeClass) {
        return emitClassroomError(
          socket,
          "student_join_room",
          "لم تقم بالدفع ولم تخبر الأستاذ أنك ستدفع. يجب الاتصال به على الرقم 0556960950 فورًا.",
          acknowledgement
        );
      }

      if (student.level === UNIVERSITY_LEVEL && !student.accountActive) {
        const message = student.cardReuploadRequested
          ? "يجب رفع بطاقة جديدة قبل دخول الحصة."
          : "حسابك في انتظار تأكيد هوية البطاقة من الأستاذ.";
        return emitClassroomError(socket, "student_join_room", message, acknowledgement);
      }

      const studentName = student.studentName;

      if (socket.data.roomLevel && socket.data.roomLevel !== classroomLevel) {
        return emitClassroomError(
          socket,
          "student_join_room",
          "هذه الجلسة منضمة بالفعل إلى قسم آخر.",
          acknowledgement
        );
      }

      if (socket.data.role && socket.data.role !== "student") {
        return emitClassroomError(
          socket,
          "student_join_room",
          "هذه الجلسة مخصّصة للأستاذ ولا يمكنها الانضمام كتلميذ.",
          acknowledgement
        );
      }

      const teacherSocketId = activeTeachersByLevel.get(classroomLevel);
      const teacherSocket = teacherSocketId
        ? io.sockets.sockets.get(teacherSocketId)
        : null;

      // Do not add students to a room without a reachable broadcaster. During
      // the teacher's short reconnection window, preserve the room state and
      // tell the viewer to retry automatically rather than treating it as ended.
      if (!teacherSocket || !isInLevelRoom(teacherSocket, classroomLevel)) {
        if (pendingTeacherRecoveryByLevel.has(classroomLevel)) {
          const recoveryMessage = "الأستاذ يعيد الاتصال الآن. جارٍ استعادة الحصة تلقائياً…";
          socket.emit("room_recovering", { level, classroomLevel, globalFree: isGlobalFreeActive, message: recoveryMessage });
          return acknowledge(acknowledgement, {
            ok: false,
            recovering: true,
            error: recoveryMessage,
          });
        }
        activeTeachersByLevel.delete(classroomLevel);
        activeSubjectByLevel.delete(classroomLevel);
        socket.emit("room_unavailable", {
          level,
          globalFree: isGlobalFreeActive,
          message: isGlobalFreeActive ? "لا توجد حصة مجانية مفتوحة الآن." : "لا توجد حصة مباشرة نشطة لهذا المستوى حالياً.",
        });

        return acknowledge(acknowledgement, {
          ok: false,
          error: isGlobalFreeActive ? "لا توجد حصة مجانية مفتوحة الآن." : "لا توجد حصة مباشرة نشطة لهذا المستوى حالياً.",
        });
      }

      const isUniversityClass = student.level === UNIVERSITY_LEVEL;
      const isEligibleForActiveSubject = isGlobalFreeActive || (isUniversityClass
        ? (activeSubject === "PAID" && isPaidSubscription(student)) || activeSubject === "FREE"
        : activeSubject === "FREE" ||
          (activeSubject === "MATH" && student.mathEnrollment) ||
          (activeSubject === "PHYSICS" && student.physicsEnrollment));

      if (!isEligibleForActiveSubject) {
        const message = isUniversityClass
          ? activeSubject === "PAID"
            ? "هذه الحصة مخصصة لأصحاب الاشتراك المدفوع."
            : activeSubject === "FREE"
              ? "هذه الحصة مخصصة لأصحاب الاشتراك المجاني."
              : "تعذر التحقق من نوع اشتراك الحصة الحالية. يرجى إعادة المحاولة."
          : activeSubject === "PHYSICS"
            ? "حصة اليوم فيزياء وأنت مشترك في الرياضيات فقط."
            : activeSubject === "MATH"
              ? "حصة اليوم رياضيات وأنت مشترك في الفيزياء فقط."
              : "تعذر التحقق من مادة الحصة الحالية. يرجى إعادة المحاولة.";
        return emitClassroomError(socket, "student_join_room", message, acknowledgement);
      }

      const isAlreadyJoined =
        socket.data.role === "student" &&
        socket.data.roomLevel === classroomLevel &&
        isInLevelRoom(socket, classroomLevel);

      const sessionKey = teacherSocket.data.classResumeToken || null;
      // A repeated join emit from the same socket must not inflate history.
      // A genuinely new connection creates a separate attendance visit.
      await socket.join(classroomLevel);
      const joinedAt = Date.now();
      socket.data.joinedAt = joinedAt;
      socket.data.role = "student";
      socket.data.roomLevel = classroomLevel;
      socket.data.studentAcademicLevel = student.level;
      socket.data.studentName = studentName;
      socket.data.studentId = student.id;
      socket.data.classroomSessionId = classroomSessions.get(classroomLevel)?.id;
      users.set(socket.id, { role: "student", level: student.level, classroomLevel, name: studentName, studentId: student.id });
      joinTiming.beforeConfirmationMs = Date.now() - joinStartedAt;
      // Attendance history and the participation badge are useful, but neither
      // should hold up room entry or the teacher's first notification.
      const participationCount = Number(socket.data.participationCount) || 0;
      socket.data.participationCount = participationCount;

      socket.emit("room_joined", {
        ...classroomSessions.publicInfo(classroomLevel),
        level: student.level,
        classroomLevel,
        globalFree: isGlobalFreeActive,
        role: "student",
        teacherSocketId,
        teacherId: users.get(teacherSocketId)?.teacherId || "teacher",
        participationCount,
        screenShareActive: isScreenShareActive(classroomLevel),
        teacherMicActive: isTeacherMicActive(classroomLevel),
      });
      emitClassroomChatHistory(socket, classroomLevel);
      // When a student joins or rejoins, check if their microphone was already approved
      const wasMicOpen = isStudentMicrophoneOpen(classroomLevel, socket.id) || (student?.id && isStudentMicrophoneOpen(classroomLevel, null, student.id));
      if (wasMicOpen) {
        // Retain student's approved microphone state during reconnect or stream recovery
        setStudentMicrophoneOpen(classroomLevel, socket.id, true, student.id);
        socket.emit("permission_granted", { level: student.level, classroomLevel });
      } else {
        setStudentMicrophoneOpen(classroomLevel, socket.id, false, student.id);
        setStudentWhiteboardAccess(classroomLevel, socket.id, false);
      }

      // Only the active teacher receives the student identity/socket ID.
      // Other students receive no attendee or signaling information.
      if (!isAlreadyJoined || data.rejoin === true) {
        const isRecoveringStudent = Boolean(data.rejoin === true || data.preferredTransport === "p2p");
        const studentJoinedPayload = {
          ...classroomSessions.publicInfo(classroomLevel),
          micEnabled: wasMicOpen,
          socketId: socket.id,
          studentId: student.id,
          studentName,
          participationCount,
          recovering: isRecoveringStudent,
          preferredTransport: data.preferredTransport || (data.rejoin ? "p2p" : undefined),
        };
        io.to(teacherSocketId).emit("student_joined", studentJoinedPayload);
        const companions = activeCompanionsByLevel.get(classroomLevel);
        if (companions) {
          for (const compId of companions) {
            io.to(compId).emit("student_joined", studentJoinedPayload);
          }
        }
      }

      // The teacher owns the classroom peer connections. Its next offer to this
      // learner includes every currently approved student-audio track.
      io.to(classroomLevel).emit("classroom_track_state", {
        type: "student_joined",
        studentSocketId: socket.id,
      });

      acknowledge(acknowledgement, {
        ok: true,
        level: student.level,
        classroomLevel,
        globalFree: isGlobalFreeActive,
        role: "student",
        teacherSocketId,
      });
      console.info(`[Socket.io] Student joined room: ${classroomLevel}; entry=${Date.now() - joinStartedAt}ms; session-check=${joinTiming.sessionCheckMs}ms; student-lookup=${joinTiming.studentLookupMs}ms; pre-confirmation=${joinTiming.beforeConfirmationMs}ms`);

      if (!isAlreadyJoined) {
        void prisma.attendance.create({
          data: {
            studentId: student.id,
            level: student.level,
            sessionKey,
            subject: activeSubjectByLevel.get(classroomLevel) || "MATH",
          },
        }).then(async (attendance) => {
          socket.data.attendanceId = attendance.id;
          if (!socket.connected) {
            const durationMinutes = Math.floor((Date.now() - joinedAt) / 60000);
            if (durationMinutes > 0) {
              await prisma.attendance.update({
                where: { id: attendance.id },
                data: { durationMinutes: { increment: durationMinutes } },
              });
            }
          }
          return sendAttendanceEmail({
            student,
            subject: activeSubjectByLevel.get(classroomLevel),
            status: "حضر التلميذ الحصة",
            when: new Date().toLocaleString("ar-DZ", { dateStyle: "medium", timeStyle: "short" }),
          });
        }).catch((error) => console.warn("Background attendance save failed:", error.message));
      }

      void getStudent24HourParticipation(student.id).then((count) => {
        socket.data.participationCount = count;
        if (socket.connected && isInLevelRoom(socket, classroomLevel)) {
          socket.emit("participation_count_updated", { level: student.level, count });
        }
        const update = { socketId: socket.id, count };
        io.to(teacherSocketId).emit("student_participation_updated", update);
        const companions = activeCompanionsByLevel.get(classroomLevel);
        if (companions) {
          for (const compId of companions) io.to(compId).emit("student_participation_updated", update);
        }
      }).catch((error) => console.warn("Background participation count lookup failed:", error.message));

      void Promise.all([
        prisma.studentReactionPoint.aggregate({
          where: { studentId: student.id },
          _sum: { points: true },
        }),
        prisma.student.findUnique({
          where: { id: student.id },
          select: { manualPointsAdjustment: true },
        }),
      ]).then(([agg, sRec]) => {
        const points = Math.max(0, (agg?._sum?.points ?? 0) + (sRec?.manualPointsAdjustment ?? 0));
        if (socket.connected && isInLevelRoom(socket, classroomLevel)) {
          socket.emit("reaction_points_updated", { level: student.level, points });
        }
      }).catch((error) => console.warn("Background reaction points lookup failed:", error.message));
    } catch (error) {
      console.error("[Socket.io] student_join_room failed:", error);
      emitClassroomError(
        socket,
        "student_join_room",
        "تعذر الانضمام إلى الحصة الآن. حاول مرة أخرى.",
        acknowledgement
      );
    }
  });

  /**
   * Student reports whether media is being received via central SFU or P2P fallback.
   * Forwarded to the teacher so the broadcaster avoids redundant parallel P2P streams.
   */
  // Treat browser feedback as authenticated observations, never as proof of human hearing.
  socket.on("student_audio_reception_report", (data = {}) => {
    if (!data || typeof data !== "object") return;
    const level = socket.data.roomLevel, teacherId = activeTeachersByLevel.get(level);
    if (socket.data.role !== "student" || !teacherId || !isInLevelRoom(socket, level) ||
        !Array.isArray(data.tracks) || data.tracks.length > 64) return;
    const now = Date.now();
    if (socket.data.lastAudioReceptionReport && now - socket.data.lastAudioReceptionReport < 1000) return;
    socket.data.lastAudioReceptionReport = now;
    const members = io.sockets.adapter.rooms.get(level) || new Set();
    const allowedSpeakers = new Map();
    for (const memberId of members) {
      const member = io.sockets.sockets.get(memberId);
      if (member?.data.role === "student" && member.data.roomLevel === level &&
          isStudentMicrophoneOpen(level, memberId, member.data.studentId)) {
        allowedSpeakers.set(member.data.studentId, memberId);
      }
    }
    const observations = new Map();
    for (const track of data.tracks) {
      if (!track || typeof track.identity !== "string") continue;
      const speakerId = allowedSpeakers.get(track.identity);
      if (!speakerId || speakerId === socket.id) continue;
      const previous = observations.get(speakerId);
      observations.set(speakerId, { speakerSocketId: speakerId,
        confirmed: Boolean(previous?.confirmed || (track.receiving === true && track.playing === true)) });
    }
    io.to(teacherId).emit("student_audio_reception_report", {
      socketId: socket.id,
      micPublished: Boolean(data.micPublished === true && isStudentMicrophoneOpen(level, socket.id, socket.data.studentId)),
      tracks: Array.from(observations.values()),
      p2pMixConfirmed: data.p2pMix?.receiving === true && data.p2pMix?.playing === true,
    });
  });

  socket.on("student_media_transport_status", (data = {}, acknowledgement) => {
    const level = socket.data.roomLevel;
    const transport = String(data?.transport || "").trim().toLowerCase();
    if (socket.data.role !== "student" || !isInLevelRoom(socket, level) || !["sfu", "p2p"].includes(transport)) {
      return acknowledge(acknowledgement, { ok: false });
    }
    const receiving = Boolean(data?.receiving);
    const p2p = {
      receiving: data?.p2p?.receiving === true,
      receivingAudio: data?.p2p?.receivingAudio === true,
      receivingVideo: data?.p2p?.receivingVideo === true,
    };
    socket.data.mediaTransport = transport;
    socket.data.isReceivingMedia = receiving || p2p.receiving;

    const teacherSocketId = activeTeachersByLevel.get(level);
    if (teacherSocketId && teacherSocketId !== socket.id) {
      io.to(teacherSocketId).emit("student_transport_updated", {
        socketId: socket.id,
        transport,
        receiving,
        receivingAudio: Boolean(data?.receivingAudio),
        receivingVideo: Boolean(data?.receivingVideo),
        p2p,
      });
    }
    acknowledge(acknowledgement, {
      ok: true,
      transport,
      receiving,
      receivingAudio: Boolean(data?.receivingAudio),
      receivingVideo: Boolean(data?.receivingVideo),
    });
  });

  socket.on("student_request_p2p_stream", (data = {}, acknowledgement) => {
    const level = socket.data.roomLevel;
    const teacherSocketId = activeTeachersByLevel.get(level);
    if (teacherSocketId && teacherSocketId !== socket.id) {
      io.to(teacherSocketId).emit("student_needs_p2p", {
        socketId: socket.id,
        studentId: socket.data.studentId,
        level,
        reason: data?.reason || "sfu_failed",
        preferredTransport: data?.preferredTransport,
        restartStalled: Boolean(data?.restartStalled),
      });
    }
    acknowledge(acknowledgement, { ok: true });
  });

  /**
   * Relay an SDP offer from the active teacher to exactly one student.
   * Payload: { targetSocketId, sdp }
   */
  socket.on("webrtc_offer", (data = {}, acknowledgement) => {
    const level = socket.data.roomLevel;
    const targetSocketId = normalizeText(data.targetSocketId);
    const targetSocket = io.sockets.sockets.get(targetSocketId);

    if (
      socket.data.role !== "teacher" ||
      activeTeachersByLevel.get(level) !== socket.id ||
      !isValidSocketId(targetSocketId) ||
      !isValidSessionDescription(data.sdp) ||
      !shareSameClassroom(socket, targetSocket, level) ||
      (targetSocket.data.role !== "student" && targetSocket.data.role !== "teacher_companion")
    ) {
      return emitClassroomError(
        socket,
        "webrtc_offer",
        "تعذر توجيه عرض الاتصال إلى هذا التلميذ.",
        acknowledgement
      );
    }

    io.to(targetSocketId).emit("webrtc_offer", {
      sdp: data.sdp,
      fromSocketId: socket.id,
      negotiationId: typeof data.negotiationId === "string" ? data.negotiationId.slice(0, 80) : undefined,
    });
    acknowledge(acknowledgement, { ok: true });
  });

  /**
   * Relay an SDP answer from a student to the active teacher only.
   * Payload: { targetSocketId, sdp }
   */
  socket.on("webrtc_answer", (data = {}, acknowledgement) => {
    const level = socket.data.roomLevel;
    const targetSocketId = normalizeText(data.targetSocketId);
    const targetSocket = io.sockets.sockets.get(targetSocketId);

    if (
      (socket.data.role !== "student" && socket.data.role !== "teacher_companion") ||
      activeTeachersByLevel.get(level) !== targetSocketId ||
      !isValidSocketId(targetSocketId) ||
      !isValidSessionDescription(data.sdp) ||
      !shareSameClassroom(socket, targetSocket, level) ||
      targetSocket.data.role !== "teacher"
    ) {
      return emitClassroomError(
        socket,
        "webrtc_answer",
        "تعذر توجيه رد الاتصال إلى الأستاذ.",
        acknowledgement
      );
    }

    io.to(targetSocketId).emit("webrtc_answer", {
      sdp: data.sdp,
      fromSocketId: socket.id,
      negotiationId: typeof data.negotiationId === "string" ? data.negotiationId.slice(0, 80) : undefined,
    });
    acknowledge(acknowledgement, { ok: true });
  });

  /**
   * Relay a follow-up SDP offer after a teacher has explicitly approved a
   * student's microphone. This route remains student -> active teacher only;
   * it cannot be used to contact another student.
   * Payload: { targetSocketId, sdp }
   */
  socket.on("webrtc_renegotiation_offer", (data = {}, acknowledgement) => {
    const level = socket.data.roomLevel;
    const targetSocketId = normalizeText(data.targetSocketId);
    const targetSocket = io.sockets.sockets.get(targetSocketId);

    if (
      socket.data.role !== "student" ||
      activeTeachersByLevel.get(level) !== targetSocketId ||
      !isValidSocketId(targetSocketId) ||
      !isValidSessionDescription(data.sdp) ||
      !shareSameClassroom(socket, targetSocket, level) ||
      targetSocket.data.role !== "teacher"
    ) {
      return emitClassroomError(
        socket,
        "webrtc_renegotiation_offer",
        "تعذر توجيه عرض تحديث الصوت إلى الأستاذ.",
        acknowledgement
      );
    }

    io.to(targetSocketId).emit("webrtc_renegotiation_offer", {
      sdp: data.sdp,
      fromSocketId: socket.id,
    });
    acknowledge(acknowledgement, { ok: true });
  });

  /**
   * Relay the teacher's answer to a student's approved-microphone offer.
   * Payload: { targetSocketId, sdp }
   */
  socket.on("webrtc_renegotiation_answer", (data = {}, acknowledgement) => {
    const level = socket.data.roomLevel;
    const targetSocketId = normalizeText(data.targetSocketId);
    const targetSocket = io.sockets.sockets.get(targetSocketId);

    if (
      socket.data.role !== "teacher" ||
      activeTeachersByLevel.get(level) !== socket.id ||
      !isValidSocketId(targetSocketId) ||
      !isValidSessionDescription(data.sdp) ||
      !shareSameClassroom(socket, targetSocket, level) ||
      targetSocket.data.role !== "student"
    ) {
      return emitClassroomError(
        socket,
        "webrtc_renegotiation_answer",
        "تعذر توجيه رد تحديث الصوت إلى التلميذ.",
        acknowledgement
      );
    }

    io.to(targetSocketId).emit("webrtc_renegotiation_answer", {
      sdp: data.sdp,
      fromSocketId: socket.id,
    });
    acknowledge(acknowledgement, { ok: true });
  });

  /**
   * The teacher explicitly publishes whether a real display stream is active.
   * The static level image is never represented by this flag.
   */
  socket.on("teacher_screen_share_state", (data = {}, acknowledgement) => {
    const level = normalizeText(data.level);
    const active = Boolean(data.active);
    if (
      !isValidLevel(level) ||
      socket.data.role !== "teacher" ||
      socket.data.roomLevel !== level ||
      activeTeachersByLevel.get(level) !== socket.id ||
      !isInLevelRoom(socket, level)
    ) {
      return emitClassroomError(
        socket,
        "teacher_screen_share_state",
        "لا تملك صلاحية تغيير حالة مشاركة الشاشة لهذه الحصة.",
        acknowledgement
      );
    }

    const revision = Number.isSafeInteger(data.revision) && data.revision > 0
      ? data.revision
      : Date.now();
    setScreenShareActive(level, active);
    io.to(level).emit("screen_share_state", { level, active, revision });
    acknowledge(acknowledgement, { ok: true, level, active, revision });
  });

  /**
   * Teacher broadcasts microphone state changes (muted/unmuted) so students
   * receive an immediate floating visual notice when the teacher is not speaking.
   * Payload: { level, active }
   */
  socket.on("teacher_mic_state", (data = {}, acknowledgement) => {
    const level = normalizeText(data.level);
    const active = Boolean(data.active);
    if (
      !isValidLevel(level) ||
      socket.data.role !== "teacher" ||
      socket.data.roomLevel !== level ||
      activeTeachersByLevel.get(level) !== socket.id ||
      !isInLevelRoom(socket, level)
    ) {
      return emitClassroomError(
        socket,
        "teacher_mic_state",
        "لا تملك صلاحية تغيير حالة مايكروفون الحصة.",
        acknowledgement
      );
    }

    setTeacherMicActive(level, active);
    io.to(level).emit("teacher_mic_state", { level, active });
    acknowledge(acknowledgement, { ok: true, level, active });
  });

  /**
   * Relay one ICE candidate between an active teacher and one of that level's
   * students. Student-to-student routing is rejected by design.
   * Payload: { targetSocketId, candidate }
   */
  socket.on("webrtc_ice_candidate", (data = {}, acknowledgement) => {
    const level = socket.data.roomLevel;
    const targetSocketId = normalizeText(data.targetSocketId);
    const targetSocket = io.sockets.sockets.get(targetSocketId);

    const isTeacherToStudent =
      socket.data.role === "teacher" &&
      activeTeachersByLevel.get(level) === socket.id &&
      (targetSocket?.data.role === "student" || targetSocket?.data.role === "teacher_companion");

    const isStudentToTeacher =
      (socket.data.role === "student" || socket.data.role === "teacher_companion") &&
      activeTeachersByLevel.get(level) === targetSocketId &&
      targetSocket?.data.role === "teacher";

    if (
      !isValidSocketId(targetSocketId) ||
      !isValidIceCandidate(data.candidate) ||
      !shareSameClassroom(socket, targetSocket, level) ||
      (!isTeacherToStudent && !isStudentToTeacher)
    ) {
      return emitClassroomError(
        socket,
        "webrtc_ice_candidate",
        "تعذر توجيه معلومات الاتصال الشبكي.",
        acknowledgement
      );
    }

    io.to(targetSocketId).emit("webrtc_ice_candidate", {
      candidate: data.candidate,
      fromSocketId: socket.id,
    });
    acknowledge(acknowledgement, { ok: true });
  });

  /**
   * A student raises a hand. The level and name in the client payload are not
   * trusted; the server uses the level/name saved at join time instead.
   * Payload: { level, studentName, name } (accepted for frontend compatibility).
   * The relay always uses the authenticated name captured when the student joined.
   */
  socket.on("student_raise_hand", (data = {}, acknowledgement) => {
    const level = socket.data.roomLevel;
    const teacherSocketId = activeTeachersByLevel.get(level);
    const teacherSocket = teacherSocketId
      ? io.sockets.sockets.get(teacherSocketId)
      : null;

    if (
      socket.data.role !== "student" ||
      !isValidLevel(level || "") ||
      !teacherSocket ||
      !shareSameClassroom(socket, teacherSocket, level)
    ) {
      return emitClassroomError(
        socket,
        "student_raise_hand",
        "لا يمكنك رفع اليد خارج حصة نشطة.",
        acknowledgement
      );
    }

    const studentDisplayName = String(socket.data.studentName || "").trim();
    if (!studentDisplayName) {
      return emitClassroomError(
        socket,
        "student_raise_hand",
        "تعذر التحقق من اسم التلميذ. أعد الانضمام إلى الحصة.",
        acknowledgement
      );
    }
    const handRaisedPayload = {
      socketId: socket.id,
      studentId: socket.data.studentId,
      studentName: studentDisplayName,
      name: studentDisplayName,
      fullName: studentDisplayName,
      level,
    };
    io.to(teacherSocketId).emit("hand_raised", handRaisedPayload);
    const companionsRaise = activeCompanionsByLevel.get(level);
    if (companionsRaise) {
      for (const compId of companionsRaise) {
        io.to(compId).emit("hand_raised", handRaisedPayload);
      }
    } /* Telegram hand-raise muted: only live question photos are sent to teacher Telegram */
    acknowledge(acknowledgement, { ok: true });
  });

  /** A student cancels a pending hand-raise request before teacher approval. */
  socket.on("student_lower_hand", (data = {}, acknowledgement) => {
    const level = socket.data.roomLevel;
    const teacherSocketId = activeTeachersByLevel.get(level);
    const teacherSocket = teacherSocketId ? io.sockets.sockets.get(teacherSocketId) : null;

    if (
      socket.data.role !== "student" ||
      !isValidLevel(level || "") ||
      !teacherSocket ||
      !shareSameClassroom(socket, teacherSocket, level)
    ) {
      return emitClassroomError(
        socket,
        "student_lower_hand",
        "تعذر تنزيل اليد خارج حصة نشطة.",
        acknowledgement
      );
    }

    io.to(teacherSocketId).emit("hand_lowered", { socketId: socket.id });
    const companionsLower = activeCompanionsByLevel.get(level);
    if (companionsLower) {
      for (const compId of companionsLower) {
        io.to(compId).emit("hand_lowered", { socketId: socket.id });
      }
    } /* Telegram hand-lower muted: only live question photos are sent to teacher Telegram */
    acknowledge(acknowledgement, { ok: true });
  });

  /**
   * A student updates their preferred video quality (auto, high, medium, low).
   * Relayed to the room's active teacher so the teacher's RTCRtpSender adapts video bitrate/scale.
   * Payload: { quality: 'auto' | 'high' | 'medium' | 'low' }
   */
  socket.on("student_set_video_quality", (data = {}, acknowledgement) => {
    const level = socket.data.roomLevel;
    const teacherSocketId = activeTeachersByLevel.get(level);
    const teacherSocket = teacherSocketId ? io.sockets.sockets.get(teacherSocketId) : null;
    const rawQuality = String(data.quality || "").trim().toLowerCase();
    const quality = ["auto", "high", "medium", "low"].includes(rawQuality) ? rawQuality : "auto";

    socket.data.videoQualityPreference = quality;

    if (
      socket.data.role === "student" &&
      isValidLevel(level || "") &&
      teacherSocket &&
      shareSameClassroom(socket, teacherSocket, level)
    ) {
      io.to(teacherSocketId).emit("student_quality_preference", {
        studentSocketId: socket.id,
        quality,
      });
    }

    acknowledge(acknowledgement, { ok: true, quality });
  });

  /**
   * Teacher directly opens or closes a same-level student's microphone.
   * This command is independent of hand-raising, while preserving the same
   * room and role authorization boundaries.
   * Payload: { targetSocketId, enabled }
   */
  // A student may revoke only their own microphone, never grant publishing rights.
  socket.on("student_close_mic", async (_data = {}, acknowledgement) => {
    const level = socket.data.roomLevel;
    if (socket.data.role !== "student" || !isValidLevel(level || "") || !isInLevelRoom(socket, level)) {
      return emitClassroomError(socket, "student_close_mic", "لا يمكنك تعديل المايك خارج الحصة.", acknowledgement);
    }
    try {
      const studentId = socket.data.studentId;
      setStudentMicrophoneOpen(level, socket.id, false, studentId);
      const micStartedAt = socket.data.micStartedAt;
      socket.data.micStartedAt = null;
      if (micStartedAt && Date.now() - micStartedAt >= 5000) {
        void recordClassParticipation({ studentId, level: socket.data.studentAcademicLevel || level,
          subject: activeSubjectByLevel.get(level), sessionKey: io.sockets.sockets.get(activeTeachersByLevel.get(level))?.data?.classResumeToken })
          .catch((error) => console.warn("Self-mute participation recording failed:", error.message));
      }
      await webrtcRoutes.syncStudentMicrophonePermission(level, studentId, false);
      // A newer teacher grant or a room change takes precedence over this delayed completion.
      if (socket.data.roomLevel !== level || !isInLevelRoom(socket, level) ||
          isStudentMicrophoneOpen(level, socket.id, studentId)) {
        return acknowledge(acknowledgement, { ok: true, superseded: true });
      }
      socket.emit("microphone_revoked", { level, reason: "student_self_mute" });
      io.to(level).emit("classroom_track_state", { type: "student_audio", speakerSocketId: socket.id, enabled: false });
      const teacherId = activeTeachersByLevel.get(level);
      if (teacherId) io.to(teacherId).emit("student_mic_state_changed", { socketId: socket.id, enabled: false });
      for (const companionId of activeCompanionsByLevel.get(level) || []) {
        io.to(companionId).emit("student_mic_state_changed", { socketId: socket.id, enabled: false });
      }
      acknowledge(acknowledgement, { ok: true, enabled: false });
    } catch (error) {
      console.warn("Student self-mute failed:", error.message);
      acknowledge(acknowledgement, { ok: false, error: "تعذر تأكيد إغلاق الميكروفون." });
    }
  });

  socket.on("teacher_set_mic", async (data = {}, acknowledgement) => {
    try {
      const level = socket.data.roomLevel;
      const targetSocketId = normalizeText(data.targetSocketId);
      const targetSocket = io.sockets.sockets.get(targetSocketId);
      const enabled = data.enabled !== false;

      if (
        socket.data.role !== "teacher" ||
        activeTeachersByLevel.get(level) !== socket.id ||
        !isValidSocketId(targetSocketId) ||
        !shareSameClassroom(socket, targetSocket, level) ||
        targetSocket.data.role !== "student"
      ) {
        return emitClassroomError(
          socket,
          "teacher_set_mic",
          "تعذر تغيير حالة مايك هذا التلميذ.",
          acknowledgement
        );
      }

      // Persist the teacher decision before notifying the student. This makes the
      // decision available to the teacher browser during a short reconnection and
      const targetStudentId = targetSocket.data.studentId || null;
      const wasOpen = isStudentMicrophoneOpen(level, targetSocketId, targetStudentId);
      setStudentMicrophoneOpen(level, targetSocketId, enabled, targetStudentId);
      await webrtcRoutes.syncStudentMicrophonePermission(level, targetStudentId, enabled);
      setStudentWhiteboardAccess(level, targetSocketId, enabled);

      const sessionKey = socket.data.classResumeToken;
      if (enabled && !wasOpen) {
        targetSocket.data.micStartedAt = Date.now();
      } else if (!enabled && wasOpen && targetSocket.data.micStartedAt) {
        const micDurationSeconds = Math.floor((Date.now() - targetSocket.data.micStartedAt) / 1000);
        targetSocket.data.micStartedAt = null;
        if (micDurationSeconds >= 5) {
          try {
            await recordClassParticipation({
              studentId: targetSocket.data.studentId,
              level: targetSocket.data.studentAcademicLevel || level,
              subject: activeSubjectByLevel.get(level),
              sessionKey,
            });
            const participationCount = await getStudent24HourParticipation(targetSocket.data.studentId);
            targetSocket.data.participationCount = participationCount;
            io.to(targetSocketId).emit("participation_count_updated", { level, count: participationCount });
            io.to(socket.id).emit("student_participation_updated", { socketId: targetSocketId, count: participationCount });
            const companions = activeCompanionsByLevel.get(level);
            if (companions) {
              for (const compId of companions) {
                io.to(compId).emit("student_participation_updated", { socketId: targetSocketId, count: participationCount });
              }
            }
          } catch (partErr) {
            console.warn("Recording mic participation failed:", partErr.message);
          }
        }
      }

      io.to(targetSocketId).emit(
        enabled ? "permission_granted" : "microphone_revoked",
        { level }
      );
      io.to(targetSocketId).emit(
        enabled ? "whiteboard_access_granted" : "whiteboard_access_revoked",
        { level }
      );

      if (!enabled) {
        io.to(socket.id).emit("hand_lowered", { socketId: targetSocketId });
        const companionsLower = activeCompanionsByLevel.get(level);
        if (companionsLower) {
          for (const compId of companionsLower) {
            io.to(compId).emit("hand_lowered", { socketId: targetSocketId });
          }
        }
      }

      // Tell every page that the room's expected audio tracks changed. The teacher
      // then adds/removes the matching sender on every existing RTCPeerConnection
      // and sends a fresh SDP offer to each student without reloading any page.
      io.to(level).emit("classroom_track_state", {
        type: "student_audio",
        speakerSocketId: targetSocketId,
        enabled,
      });

      // The teacher uses this authoritative event to update the existing stable
      // Web Audio mix. No viewer page reload or peer-per-student route is needed.
      io.to(socket.id).emit("student_mic_state_changed", {
        socketId: targetSocketId,
        enabled,
      });
      acknowledge(acknowledgement, { ok: true, enabled });
    } catch (err) {
      console.error("teacher_set_mic error:", err);
      emitClassroomError(
        socket,
        "teacher_set_mic",
        "حدث خطأ أثناء تعديل حالة المايك.",
        acknowledgement
      );
    }
  });

  /**
   * Teacher mutes all student microphones in the classroom at once.
   * Payload: { level }
   */
  socket.on("teacher_mute_all_mics", async (data = {}, acknowledgement) => {
    try {
      const level = socket.data.roomLevel || normalizeText(data.level);
      const isTeacher =
        socket.data.role === "teacher" ||
        socket.data.role === "teacher_companion" ||
        activeTeachersByLevel.get(level) === socket.id ||
        users.get(socket.id)?.role === "teacher";

      if (!isTeacher || !level) {
        return emitClassroomError(
          socket,
          "teacher_mute_all_mics",
          "لا تملك صلاحية كتم الميكروفونات لهذه الحصة.",
          acknowledgement
        );
      }

      const openMics = openStudentMicsByLevel.get(level);
      const mutedSocketIds = [];

      if (openMics && openMics.size > 0) {
        for (const targetSocketId of Array.from(openMics)) {
          const targetSocket = io.sockets.sockets.get(targetSocketId);
          if (targetSocket) {
            if (targetSocket.data.micStartedAt) {
              const micDurationSeconds = Math.floor((Date.now() - targetSocket.data.micStartedAt) / 1000);
              targetSocket.data.micStartedAt = null;
              if (micDurationSeconds >= 5) {
                void recordClassParticipation({
                  studentId: targetSocket.data.studentId,
                  level: targetSocket.data.studentAcademicLevel || level,
                  subject: activeSubjectByLevel.get(level),
                  sessionKey: socket.data.classResumeToken,
                }).then(async () => {
                  const count = await getStudent24HourParticipation(targetSocket.data.studentId);
                  targetSocket.data.participationCount = count;
                  io.to(targetSocketId).emit("participation_count_updated", { level, count });
                  io.to(socket.id).emit("student_participation_updated", { socketId: targetSocketId, count });
                }).catch(err => console.error("Error recording participation on mute all:", err));
              }
            }

            setStudentMicrophoneOpen(level, targetSocketId, false, targetSocket.data.studentId);
            await webrtcRoutes.syncStudentMicrophonePermission(level, targetSocket.data.studentId, false);
            io.to(targetSocketId).emit("microphone_revoked", { level });
            io.to(targetSocketId).emit("whiteboard_access_revoked", { level });
            mutedSocketIds.push(targetSocketId);
          }
        }
        openStudentMicsByLevel.delete(level);
        whiteboardAccessByLevel.delete(level);
      }

      const retainedStudentIds = Array.from(openStudentMicsByStudentIdByLevel.get(level) || []);
      openStudentMicsByStudentIdByLevel.delete(level);
      await Promise.all(retainedStudentIds.map((studentId) =>
        webrtcRoutes.syncStudentMicrophonePermission(level, studentId, false)));

      // Broadcast to room that all student mics are muted
      io.to(level).emit("classroom_all_mics_muted", { level });

      // Notify teacher and companions
      io.to(socket.id).emit("all_student_mics_muted", { level, mutedSocketIds });
      for (const targetSocketId of mutedSocketIds) {
        io.to(socket.id).emit("hand_lowered", { socketId: targetSocketId });
      }
      const companions = activeCompanionsByLevel.get(level);
      if (companions) {
        for (const compId of companions) {
          io.to(compId).emit("all_student_mics_muted", { level, mutedSocketIds });
          for (const targetSocketId of mutedSocketIds) {
            io.to(compId).emit("hand_lowered", { socketId: targetSocketId });
          }
        }
      }

      acknowledge(acknowledgement, { ok: true, count: mutedSocketIds.length });
    } catch (err) {
      console.error("teacher_mute_all_mics error:", err);
      acknowledge(acknowledgement, { ok: false, error: err.message });
    }
  });

  /**
   * Teacher triggers force resynchronization of audio and video stream for all students in the room.
   */
  socket.on("teacher_force_resync", async (data = {}, acknowledgement) => {
    try {
      const level = socket.data.roomLevel || normalizeText(data.level);
      const isTeacher =
        socket.data.role === "teacher" ||
        socket.data.role === "teacher_companion" ||
        activeTeachersByLevel.get(level) === socket.id ||
        users.get(socket.id)?.role === "teacher";

      if (!isTeacher || !level) {
        return emitClassroomError(
          socket,
          "teacher_force_resync",
          "لا تملك صلاحية إعادة مزامنة البث لهذه الحصة.",
          acknowledgement
        );
      }

      // Broadcast to all students in room to reset/re-play streams
      socket.to(level).emit("classroom_force_resync", {
        level,
        timestamp: Date.now(),
      });

      acknowledge(acknowledgement, { ok: true });
    } catch (err) {
      console.error("teacher_force_resync error:", err);
      acknowledge(acknowledgement, { ok: false, error: err.message });
    }
  });

  /**
   * Teacher triggers force resynchronization for a specific student.
   */
  socket.on("teacher_force_resync_student", async (data = {}, acknowledgement) => {
    try {
      const level = socket.data.roomLevel || normalizeText(data.level);
      const targetSocketId = normalizeText(data.targetSocketId);
      const isTeacher =
        socket.data.role === "teacher" ||
        socket.data.role === "teacher_companion" ||
        activeTeachersByLevel.get(level) === socket.id ||
        users.get(socket.id)?.role === "teacher";

      if (!isTeacher || !level || !targetSocketId) {
        return emitClassroomError(
          socket,
          "teacher_force_resync_student",
          "لا تملك صلاحية إعادة مزامنة هذا التلميذ.",
          acknowledgement
        );
      }

      io.to(targetSocketId).emit("classroom_force_resync", {
        level,
        targetSocketId,
        silent: true,
        reload: false,
        hardReload: false,
        timestamp: Date.now(),
      });

      acknowledge(acknowledgement, { ok: true });
    } catch (err) {
      console.error("teacher_force_resync_student error:", err);
      acknowledge(acknowledgement, { ok: false, error: err.message });
    }
  });

  socket.on("teacher_get_student_session_stats", async (data = {}, acknowledgement) => {
    try {
      const isTeacher =
        socket.data.role === "teacher" ||
        socket.data.role === "teacher_companion";
      if (!isTeacher) {
        return acknowledge(acknowledgement, {
          ok: false,
          message: "غير مسموح بهذا الإجراء لغير الأستاذ.",
        });
      }

      let studentId = typeof data.studentId === "string" ? data.studentId.trim() : "";
      const targetSocketId = typeof data.socketId === "string" ? data.socketId.trim() : "";
      let targetSocket = null;

      if (targetSocketId && isValidSocketId(targetSocketId)) {
        targetSocket = io.sockets.sockets.get(targetSocketId);
        if (targetSocket && targetSocket.data?.studentId && !studentId) {
          studentId = targetSocket.data.studentId;
        }
      }

      if (!studentId && targetSocketId && users.has(targetSocketId)) {
        studentId = users.get(targetSocketId)?.studentId || "";
      }

      if (!studentId || !isValidStudentId(studentId)) {
        return acknowledge(acknowledgement, {
          ok: true,
          studentId: studentId || targetSocketId,
          studentName: targetSocket?.data?.studentName || "تلميذ",
          level: targetSocket?.data?.studentAcademicLevel || "",
          sessionParticipations: targetSocket?.data?.participationCount || 0,
          sessionPoints: 0,
          totalPoints: 0,
          totalParticipations: targetSocket?.data?.participationCount || 0,
        });
      }

      const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000);

      // 1. Participations in this class (last 24 hours) via existing getStudent24HourParticipation
      const sessionParticipations = await getStudent24HourParticipation(studentId);

      // 2. Points in this class (last 24 hours from studentReactionPoint) + Student details + Total aggregates
      const [sessionPointsAgg, totalPointsAgg, studentRec, totalParticipationsAgg] = await Promise.all([
        prisma.studentReactionPoint.aggregate({
          where: {
            studentId,
            createdAt: { gte: since24h },
          },
          _sum: { points: true },
        }),
        prisma.studentReactionPoint.aggregate({
          where: { studentId },
          _sum: { points: true },
        }),
        prisma.student.findUnique({
          where: { id: studentId },
          select: {
            id: true,
            studentName: true,
            level: true,
            manualPointsAdjustment: true,
            manualParticipationAdjustment: true,
          },
        }),
        prisma.classParticipation.aggregate({
          where: { studentId },
          _sum: { count: true },
        }),
      ]);

      const sessionPoints = Math.max(0, sessionPointsAgg?._sum?.points ?? 0);
      const totalPoints = Math.max(0, (totalPointsAgg?._sum?.points ?? 0) + (studentRec?.manualPointsAdjustment ?? 0));
      const totalParticipations = Math.max(0, (totalParticipationsAgg?._sum?.count ?? 0) + (studentRec?.manualParticipationAdjustment ?? 0));
      const studentName = targetSocket?.data?.studentName || studentRec?.studentName || "تلميذ";

      return acknowledge(acknowledgement, {
        ok: true,
        studentId,
        studentName,
        level: studentRec?.level || targetSocket?.data?.studentAcademicLevel || "",
        sessionParticipations,
        sessionPoints,
        totalPoints,
        totalParticipations,
      });
    } catch (err) {
      console.error("[Socket.io] teacher_get_student_session_stats error:", err);
      acknowledge(acknowledgement, {
        ok: false,
        message: "تعذر جلب إحصائيات التلميذ.",
      });
    }
  });

  // Kept as a compatibility route for teacher pages that are still open while
  // the new client bundle is being deployed.
  socket.on("teacher_approve_mic", async (data = {}, acknowledgement) => {
    try {
      const level = socket.data.roomLevel;
      const targetSocketId = normalizeText(data.targetSocketId);
      const targetSocket = io.sockets.sockets.get(targetSocketId);

      if (
        socket.data.role !== "teacher" ||
        activeTeachersByLevel.get(level) !== socket.id ||
        !isValidSocketId(targetSocketId) ||
        !shareSameClassroom(socket, targetSocket, level) ||
        targetSocket.data.role !== "student"
      ) {
        return emitClassroomError(
          socket,
          "teacher_approve_mic",
          "تعذر منح الإذن لهذا التلميذ.",
          acknowledgement
        );
      }

      const wasOpen = isStudentMicrophoneOpen(level, targetSocketId);
      setStudentMicrophoneOpen(level, targetSocketId, true, targetSocket.data.studentId);
      await webrtcRoutes.syncStudentMicrophonePermission(level, targetSocket.data.studentId, true);
      setStudentWhiteboardAccess(level, targetSocketId, true);
      if (!wasOpen) {
        targetSocket.data.micStartedAt = Date.now();
      }
      try {
        const participationCount = await getStudent24HourParticipation(targetSocket.data.studentId);
        targetSocket.data.participationCount = participationCount;
        io.to(targetSocketId).emit("participation_count_updated", { level, count: participationCount });
        io.to(socket.id).emit("student_participation_updated", { socketId: targetSocketId, count: participationCount });
        const companions = activeCompanionsByLevel.get(level);
        if (companions) {
          for (const compId of companions) {
            io.to(compId).emit("student_participation_updated", { socketId: targetSocketId, count: participationCount });
          }
        }
      } catch (countErr) {
        console.warn("Get student participation count error:", countErr.message);
      }
      io.to(targetSocketId).emit("permission_granted", { level });
      io.to(targetSocketId).emit("whiteboard_access_granted", { level });
      io.to(level).emit("classroom_track_state", {
        type: "student_audio",
        speakerSocketId: targetSocketId,
        enabled: true,
      });
      io.to(socket.id).emit("student_mic_state_changed", {
        socketId: targetSocketId,
        enabled: true,
      });
      acknowledge(acknowledgement, { ok: true, enabled: true });
    } catch (err) {
      console.error("teacher_approve_mic error:", err);
      emitClassroomError(
        socket,
        "teacher_approve_mic",
        "حدث خطأ أثناء الموافقة على المايك.",
        acknowledgement
      );
    }
  });

  /**
   * Relay a normalized canvas segment from the active teacher or from a student
   * whose microphone is currently open. The level is always server-owned.
   */
  function relayDrawData(data = {}, acknowledgement, eventName = "draw_data") {
    const level = socket.data.roomLevel;
    const isTeacher = socket.data.role === "teacher" && activeTeachersByLevel.get(level) === socket.id;
    const isAllowedStudent = socket.data.role === "student" && isStudentWhiteboardAllowed(level, socket.id);

    if (
      (!isTeacher && !isAllowedStudent) ||
      !isValidLevel(level || "") ||
      !isInLevelRoom(socket, level) ||
      !isValidAnnotationSegment(data)
    ) {
      return emitClassroomError(
        socket,
        eventName,
        "لا تملك صلاحية إرسال الشروحات إلى هذه الحصة.",
        acknowledgement
      );
    }

    const segment = {
      x0: Number(data.x0),
      y0: Number(data.y0),
      x1: Number(data.x1),
      y1: Number(data.y1),
      color: data.color,
      lineWidth: Number(data.lineWidth),
      authorSocketId: socket.id,
    };

    io.to(level).emit("receive_draw_data", segment);
    acknowledge(acknowledgement, { ok: true });
  }

  socket.on("draw_data", (data = {}, acknowledgement) => relayDrawData(data, acknowledgement, "draw_data"));
  socket.on("draw_line", (data = {}, acknowledgement) => relayDrawData(data, acknowledgement, "draw_line"));

  /** Clear the synchronized canvas for every student in the active room. */
  socket.on("clear_board", (data = {}, acknowledgement) => {
    const level = socket.data.roomLevel;

    if (
      socket.data.role !== "teacher" ||
      !isValidLevel(level || "") ||
      activeTeachersByLevel.get(level) !== socket.id ||
      !isInLevelRoom(socket, level)
    ) {
      return emitClassroomError(
        socket,
        "clear_board",
        "لا تملك صلاحية مسح لوحة هذه الحصة.",
        acknowledgement
      );
    }

    socket.to(level).emit("board_cleared");
    acknowledge(acknowledgement, { ok: true });
  });

  /**
   * Send a student's question only to the active teacher for the student's
   * current room. Client-provided level and name are ignored deliberately.
   */
  socket.on("student_send_message", async (data = {}, acknowledgement) => {
    try {
      const level = socket.data.roomLevel;
      const teacherSocketId = activeTeachersByLevel.get(level);
      const teacherSocket = teacherSocketId
        ? io.sockets.sockets.get(teacherSocketId)
        : null;
      const message = normalizeChatMessage(data.message);
      const imageId = normalizeText(data.imageId);

      if (
        socket.data.role !== "student" ||
        !isValidLevel(level || "") ||
        (!message && !imageId) ||
        !teacherSocket ||
        teacherSocket.data.role !== "teacher" ||
        !shareSameClassroom(socket, teacherSocket, level)
      ) {
        return emitClassroomError(
          socket,
          "student_send_message",
          "تعذر إرسال السؤال إلى الأستاذ. تأكد من اتصال الحصة.",
          acknowledgement
        );
      }

      let approvedImageId = null;
      if (imageId) {
        if (!isValidStudentId(imageId)) {
          return emitClassroomError(
            socket,
            "student_send_message",
            "صورة السؤال غير صالحة.",
            acknowledgement
          );
        }

        const image = await prisma.liveQuestionImage.findUnique({
          where: { id: imageId },
          select: { id: true, studentId: true, level: true },
        });

        if (
          !image ||
          image.studentId !== socket.data.studentId ||
          image.level !== level
        ) {
          return emitClassroomError(
            socket,
            "student_send_message",
            "لا تملك صلاحية إرسال هذه الصورة.",
            acknowledgement
          );
        }

        approvedImageId = image.id;
      }

      const messageId = `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      // Question images are routed strictly to the teacher's Telegram bot to protect live streaming stability.
      // Classroom broadcast chat entries never carry image payloads into the live stream.
      const chatEntry = {
        id: messageId,
        kind: "student",
        level,
        studentId: socket.data.studentId,
        socketId: socket.id,
        studentName: socket.data.studentName,
        message,
        imageId: null,
        reactions: { love: 0, like: 0, cry: 0, dislike: 0, fire: 0, clap: 0, teacherReacted: {} },
      };
      appendClassroomChatMessage(level, chatEntry);
      // This is intentionally a direct socket emission—not a level-room broadcast.
      io.to(teacherSocketId).emit("student_message_received", chatEntry);
      const companionsChat = activeCompanionsByLevel.get(level);
      if (companionsChat) {
        for (const compId of companionsChat) {
          io.to(compId).emit("student_message_received", chatEntry);
        }
      } /* Telegram chat notification muted: only question photos are sent to teacher Telegram */
      acknowledge(acknowledgement, { ok: true, imageId: approvedImageId, messageId });
    } catch (error) {
      console.error("student_send_message failed:", error);
      emitClassroomError(
        socket,
        "student_send_message",
        "تعذر إرسال السؤال المصوّر إلى الأستاذ.",
        acknowledgement
      );
    }
  });

  /** Broadcast an active teacher's reply to only the students in that level. */
  socket.on("teacher_send_message", async (data = {}, acknowledgement) => {
    const level = socket.data.roomLevel;
    const message = normalizeChatMessage(data.message);
    const imageData = normalizeTeacherChatImageData(data.imageData);
    const imageId = typeof data.imageId === "string" ? data.imageId.trim() : "";
    const hasInvalidImage = Boolean(data.imageData) && !imageData;

    const isTeacherBroadcaster = socket.data.role === "teacher" && activeTeachersByLevel.get(level) === socket.id;
    const isTeacherCompanion = socket.data.role === "teacher_companion" && activeTeachersByLevel.get(level);

    if (
      (!isTeacherBroadcaster && !isTeacherCompanion) ||
      !isValidLevel(level || "") ||
      (!message && !imageData && !imageId) ||
      hasInvalidImage ||
      !isInLevelRoom(socket, level)
    ) {
      return emitClassroomError(
        socket,
        "teacher_send_message",
        "تعذر إرسال الرسالة إلى الحصة.",
        acknowledgement
      );
    }

    let originalImage = null;
    if (imageId) {
      originalImage = await readTeacherChatImageMetadata(imageId);
      if (!originalImage || originalImage.level !== level) {
        return emitClassroomError(socket, "teacher_send_message", "الصورة الأصلية غير صالحة أو لا تخص هذا المستوى.", acknowledgement);
      }
    }
    if (data.imageId && !imageId) {
      return emitClassroomError(socket, "teacher_send_message", "معرّف الصورة غير صالح.", acknowledgement);
    }

    const messageId = `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const chatEntry = {
      id: messageId,
      kind: "teacher",
      level,
      message,
      imageId: imageId || null,
      imageName: originalImage?.originalName || null,
      imageData: imageData || null,
      reactions: { love: 0, like: 0, cry: 0, dislike: 0, fire: 0, clap: 0, teacherReacted: {} },
    };
    appendClassroomChatMessage(level, chatEntry);
    socket.to(level).emit("teacher_message_received", chatEntry);
    if (isTeacherCompanion) {
      const primaryTeacherId = activeTeachersByLevel.get(level);
      if (primaryTeacherId) io.to(primaryTeacherId).emit("teacher_message_received", chatEntry);
    }
    acknowledge(acknowledgement, { ok: true, imageSent: Boolean(imageData || imageId), messageId });
  });

  /** Handle chat message reactions (Like 👍, Love ❤️, Fire 🔥, Clap 👏, etc.) from teacher or students */
  socket.on("classroom_chat_react", async (data = {}, acknowledgement) => {
    try {
      const messageId = String(data.messageId || "").trim();
      const reaction = String(data.reaction || "").trim().toLowerCase();
      const level = String(data.level || socket.data.roomLevel || "").trim();

      const VALID_REACTIONS = new Set(["love", "like", "cry", "dislike", "fire", "clap", "tiger", "airplane"]);
      if (!messageId || !VALID_REACTIONS.has(reaction) || !isValidLevel(level)) {
        return acknowledge(acknowledgement, { ok: false, error: "بيانات التفاعل غير صالحة." });
      }

      const isTeacher =
        socket.data.role === "teacher" ||
        socket.data.role === "teacher_companion" ||
        activeTeachersByLevel.get(level) === socket.id ||
        users.get(socket.id)?.role === "teacher";
      const userId = isTeacher ? "teacher" : String(socket.data.studentId || socket.id);
      const userName = isTeacher ? "الأستاذ" : String(socket.data.studentName || "تلميذ");

      if (!chatReactionsByMessage.has(messageId)) {
        chatReactionsByMessage.set(messageId, new Map());
      }
      const messageReactions = chatReactionsByMessage.get(messageId);

      // Each user has a Set of active reactions
      if (!messageReactions.has(userId)) {
        messageReactions.set(userId, new Set());
      }
      const userReactions = messageReactions.get(userId);

      let toggledOn = false;
      if (userReactions.has(reaction)) {
        userReactions.delete(reaction); // toggle off
        toggledOn = false;
      } else {
        userReactions.add(reaction); // toggle on
        toggledOn = true;
      }

      // Calculate aggregated reaction counts
      const counts = {
        tiger: 0,
        airplane: 0,
        love: 0,
        like: 0,
        cry: 0,
        dislike: 0,
        fire: 0,
        clap: 0,
      };
      const teacherReacted = {
        tiger: false,
        airplane: false,
        love: false,
        like: false,
        cry: false,
        dislike: false,
        fire: false,
        clap: false,
      };

      for (const [uid, rSet] of messageReactions.entries()) {
        for (const r of rSet) {
          if (counts[r] !== undefined) {
            counts[r]++;
          }
          if (uid === "teacher") {
            teacherReacted[r] = true;
          }
        }
      }

      // Update cached history
      const history = classroomChatHistoryByLevel.get(level) || [];
      const targetMsg = history.find((m) => m.id === messageId);
      if (targetMsg) {
        targetMsg.reactions = {
          ...counts,
          teacherReacted,
        };
      }

      const targetUserId = data.targetUserId
        ? String(data.targetUserId).trim()
        : (targetMsg && targetMsg.studentId ? String(targetMsg.studentId).trim() : null);
      const targetSocketId = data.targetSocketId
        ? String(data.targetSocketId).trim()
        : (targetMsg && targetMsg.socketId ? String(targetMsg.socketId).trim() : null);

      const updatePayload = {
        messageId,
        level,
        counts,
        tigerCount: counts.tiger,
        airplaneCount: counts.airplane || 0,
        loveCount: counts.love,
        likeCount: counts.like,
        cryCount: counts.cry,
        dislikeCount: counts.dislike,
        fireCount: counts.fire,
        clapCount: counts.clap || 0,
        teacherReacted,
        userReaction: reaction,
        toggledOn,
        lastReactorName: userName,
        lastReaction: reaction,
        isTeacherReactor: isTeacher,
        targetUserId: targetUserId || null,
        targetSocketId: targetSocketId || null,
      };

      // Broadcast to level room
      io.to(level).emit("classroom_chat_reaction_updated", updatePayload);

      // If targetMsg has a specific student socketId, also emit directly to ensure instant arrival
      if (targetSocketId) {
        io.to(targetSocketId).emit("classroom_chat_reaction_updated", updatePayload);
      }

      // Notify teacher and companions
      const primaryTeacherId = activeTeachersByLevel.get(level);
      if (primaryTeacherId) {
        io.to(primaryTeacherId).emit("classroom_chat_reaction_updated", updatePayload);
      }
      const companions = activeCompanionsByLevel.get(level);
      if (companions) {
        for (const compId of companions) {
          io.to(compId).emit("classroom_chat_reaction_updated", updatePayload);
        }
      }

      const TEACHER_REACTION_POINTS = Object.freeze({
        tiger: 10,
        airplane: 7,
        fire: 5,
        clap: 5,
        love: 3,
        like: 2,
        cry: 0,
        dislike: -1,
      });

      // Exclusive Celebration Trigger: If teacher reacted and turned on reaction for student
      if (isTeacher && toggledOn && (targetSocketId || targetUserId)) {
        const celebrationEmojiMap = {
          tiger: "🐯",
          airplane: "✈️",
          fire: "🔥",
          clap: "👏",
          love: "❤️",
          like: "👍",
          cry: "👀",
          dislike: "👎",
        };
        const celebrationPayload = {
          messageId,
          reaction,
          emoji: celebrationEmojiMap[reaction] || "⭐",
          points: TEACHER_REACTION_POINTS[reaction] ?? 0,
          targetUserId: targetUserId || null,
          targetSocketId: targetSocketId || null,
          studentName: targetMsg ? targetMsg.studentName : "",
          messageText: targetMsg ? targetMsg.message || "" : "",
        };

        if (targetSocketId) {
          io.to(targetSocketId).emit("student_celebration_trigger", celebrationPayload);
        }
        if (targetUserId) {
          for (const [sId, s] of io.sockets.sockets) {
            if (s.data && String(s.data.studentId || "") === String(targetUserId) && sId !== targetSocketId) {
              io.to(sId).emit("student_celebration_trigger", celebrationPayload);
            }
          }
        }
        // TikTok gift celebration is sent exclusively to the awarded student (not teacher, not other students)
        if (reaction === "tiger" || reaction === "airplane") {
          if (targetSocketId) {
            io.to(targetSocketId).emit("tiktok_gift_celebration", { ...celebrationPayload, isTarget: true });
          }
          if (targetUserId) {
            for (const [sId, s] of io.sockets.sockets) {
              if (s.data && String(s.data.studentId || "") === String(targetUserId) && sId !== targetSocketId) {
                io.to(sId).emit("tiktok_gift_celebration", { ...celebrationPayload, isTarget: true });
              }
            }
          }
        }
      }

      // If teacher reacted to a student's message, record/update points in database
      const studentTargetId = (targetMsg && targetMsg.studentId) || targetUserId;
      if (isTeacher && studentTargetId && (!targetMsg || targetMsg.kind === "student")) {
        const pointDelta = TEACHER_REACTION_POINTS[reaction] ?? 0;
        try {
          if (toggledOn) {
            await prisma.studentReactionPoint.upsert({
              where: {
                messageId_reaction: {
                  messageId,
                  reaction,
                },
              },
              create: {
                studentId: studentTargetId,
                level: (targetMsg && targetMsg.level) || level,
                messageId,
                reaction,
                points: pointDelta,
              },
              update: {
                points: pointDelta,
              },
            });
          } else {
            await prisma.studentReactionPoint.deleteMany({
              where: {
                messageId,
                reaction,
              },
            });
          }

          // Calculate student's total points across all reactions + manual adjustment
          const [agg, studentRec] = await Promise.all([
            prisma.studentReactionPoint.aggregate({
              where: { studentId: studentTargetId },
              _sum: { points: true },
            }),
            prisma.student.findUnique({
              where: { id: studentTargetId },
              select: { manualPointsAdjustment: true },
            }),
          ]);
          const totalPoints = Math.max(0, (agg?._sum?.points ?? 0) + (studentRec?.manualPointsAdjustment ?? 0));

          const studentReactionEmitData = {
            messageId,
            reaction,
            points: toggledOn ? pointDelta : -pointDelta,
            toggledOn,
            totalPoints,
            messageText: targetMsg ? targetMsg.message || "" : "",
            targetUserId: studentTargetId,
          };

          if (targetSocketId) {
            io.to(targetSocketId).emit("teacher_reacted_to_message", studentReactionEmitData);
          }
          for (const [sId, s] of io.sockets.sockets) {
            if (s.data && String(s.data.studentId || "") === String(studentTargetId) && sId !== targetSocketId) {
              io.to(sId).emit("teacher_reacted_to_message", studentReactionEmitData);
            }
          }
        } catch (dbErr) {
          console.warn("Unable to persist student reaction points:", dbErr.message);
        }
      } else if (isTeacher && toggledOn && (targetSocketId || studentTargetId)) {
        const studentReactionEmitData = {
          messageId,
          reaction,
          points: TEACHER_REACTION_POINTS[reaction] ?? 0,
          toggledOn: true,
          totalPoints: 0,
          messageText: targetMsg ? targetMsg.message || "" : "",
          targetUserId: studentTargetId || null,
        };
        if (targetSocketId) {
          io.to(targetSocketId).emit("teacher_reacted_to_message", studentReactionEmitData);
        }
        if (studentTargetId) {
          for (const [sId, s] of io.sockets.sockets) {
            if (s.data && String(s.data.studentId || "") === String(studentTargetId) && sId !== targetSocketId) {
              io.to(sId).emit("teacher_reacted_to_message", studentReactionEmitData);
            }
          }
        }
      }

      acknowledge(acknowledgement, { ok: true, ...updatePayload });
    } catch (err) {
      console.error("classroom_chat_react error:", err);
      acknowledge(acknowledgement, { ok: false, error: err.message });
    }
  });

  /**
   * Handle direct reaction/reward from teacher to student without a chat message (from student stats modal)
   * Supports: tiger (+10), airplane (+7), fire (+5), clap (+5), love (+3), like (+2), cry (0), dislike (-1)
   */
  socket.on("teacher_direct_student_react", async (data = {}, acknowledgement) => {
    try {
      const level = String(data.level || socket.data.roomLevel || "").trim();
      const isTeacher =
        socket.data.role === "teacher" ||
        socket.data.role === "teacher_companion" ||
        activeTeachersByLevel.get(level) === socket.id ||
        users.get(socket.id)?.role === "teacher";
      if (!isTeacher) {
        return acknowledge(acknowledgement, { ok: false, error: "غير مصرح لغير الأستاذ." });
      }

      const studentId = String(data.studentId || "").trim();
      let targetSocketId = data.socketId ? String(data.socketId).trim() : "";
      const reaction = String(data.reaction || "").trim().toLowerCase();

      const VALID_REACTIONS = new Set(["love", "like", "cry", "dislike", "fire", "clap", "tiger", "airplane"]);
      if (!VALID_REACTIONS.has(reaction) || (!studentId && !targetSocketId)) {
        return acknowledge(acknowledgement, { ok: false, error: "بيانات التفاعل المباشر غير صالحة." });
      }

      const TEACHER_REACTION_POINTS = Object.freeze({
        tiger: 10,
        airplane: 7,
        fire: 5,
        clap: 5,
        love: 3,
        like: 2,
        cry: 0,
        dislike: -1,
      });
      const celebrationEmojiMap = {
        tiger: "🐯",
        airplane: "✈️",
        fire: "🔥",
        clap: "👏",
        love: "❤️",
        like: "👍",
        cry: "👀",
        dislike: "👎",
      };

      const pointDelta = TEACHER_REACTION_POINTS[reaction] ?? 0;
      const directMsgId = `direct_${studentId || targetSocketId}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

      if (!targetSocketId && studentId) {
        for (const [sId, s] of io.sockets.sockets) {
          if (s.data && String(s.data.studentId || "") === String(studentId)) {
            targetSocketId = sId;
            break;
          }
        }
      }

      let studentName = data.studentName || (targetSocketId ? io.sockets.sockets.get(targetSocketId)?.data?.studentName : "") || "تلميذ";

      let totalPoints = 0;
      if (studentId) {
        try {
          await prisma.studentReactionPoint.create({
            data: {
              studentId,
              level: level || "عام",
              messageId: directMsgId,
              reaction,
              points: pointDelta,
            },
          });

          const [agg, studentRec] = await Promise.all([
            prisma.studentReactionPoint.aggregate({
              where: { studentId },
              _sum: { points: true },
            }),
            prisma.student.findUnique({
              where: { id: studentId },
              select: { studentName: true, manualPointsAdjustment: true },
            }),
          ]);
          if (studentRec?.studentName) {
            studentName = studentRec.studentName;
          }
          totalPoints = Math.max(0, (agg?._sum?.points ?? 0) + (studentRec?.manualPointsAdjustment ?? 0));
        } catch (dbErr) {
          console.warn("Direct reaction point save error:", dbErr.message);
        }
      }

      const celebrationPayload = {
        messageId: directMsgId,
        reaction,
        emoji: celebrationEmojiMap[reaction] || "⭐",
        points: pointDelta,
        targetUserId: studentId || null,
        targetSocketId: targetSocketId || null,
        studentName,
        messageText: "",
        isDirectReward: true,
      };

      // Emit exclusive celebration to target student
      if (targetSocketId) {
        io.to(targetSocketId).emit("student_celebration_trigger", celebrationPayload);
      }
      if (studentId) {
        for (const [sId, s] of io.sockets.sockets) {
          if (s.data && String(s.data.studentId || "") === String(studentId) && sId !== targetSocketId) {
            io.to(sId).emit("student_celebration_trigger", celebrationPayload);
          }
        }
      }

      // TikTok gift video celebration (only for target student)
      if (reaction === "tiger" || reaction === "airplane") {
        if (targetSocketId) {
          io.to(targetSocketId).emit("tiktok_gift_celebration", { ...celebrationPayload, isTarget: true });
        }
        if (studentId) {
          for (const [sId, s] of io.sockets.sockets) {
            if (s.data && String(s.data.studentId || "") === String(studentId) && sId !== targetSocketId) {
              io.to(sId).emit("tiktok_gift_celebration", { ...celebrationPayload, isTarget: true });
            }
          }
        }
      }

      // Send direct reaction received event to target student
      const directReactionData = {
        reaction,
        emoji: celebrationEmojiMap[reaction] || "⭐",
        points: pointDelta,
        totalPoints,
      };
      if (targetSocketId) {
        io.to(targetSocketId).emit("teacher_direct_reaction_received", directReactionData);
      }
      if (studentId) {
        for (const [sId, s] of io.sockets.sockets) {
          if (s.data && String(s.data.studentId || "") === String(studentId) && sId !== targetSocketId) {
            io.to(sId).emit("teacher_direct_reaction_received", directReactionData);
          }
        }
      }

      acknowledge(acknowledgement, {
        ok: true,
        points: pointDelta,
        reaction,
        totalPoints,
        studentName,
        emoji: celebrationEmojiMap[reaction] || "⭐",
      });
    } catch (err) {
      console.error("teacher_direct_student_react error:", err);
      acknowledge(acknowledgement, { ok: false, error: err.message });
    }
  });

  /**
   * The teacher can leave the studio without terminating the classroom. The
   * recovery token reserves the room for the same teacher to resume later.
   * Payload: { level, resumeToken }
   */
  socket.on("teacher_leave_studio", async (data = {}, acknowledgement) => {
    try {
      const level = normalizeText(data.level);
      const resumeToken = normalizeText(data.resumeToken);

      if (
        !isValidLevel(level) ||
        socket.data.role !== "teacher" ||
        socket.data.roomLevel !== level ||
        activeTeachersByLevel.get(level) !== socket.id ||
        !isInLevelRoom(socket, level) ||
        !isValidRecoveryToken(resumeToken) ||
        socket.data.classResumeToken !== resumeToken
      ) {
        return emitClassroomError(
          socket,
          "teacher_leave_studio",
          "تعذر مغادرة الاستوديو مع إبقاء الحصة مفتوحة.",
          acknowledgement
        );
      }

      await socket.leave(level);
      users.delete(socket.id);
      setScreenShareActive(level, false);
      teacherMicActiveByLevel.delete(level);
      io.to(level).emit("screen_share_state", { level, active: false });
      activeTeachersByLevel.delete(level);
      resetClassroomData(socket, level);
      holdClassroomForTeacherReturn(level, resumeToken);

      acknowledge(acknowledgement, { ok: true, level, heldForReturn: true });
      console.info(`[Socket.io] Teacher ${socket.id} left studio; room held: ${level}`);
    } catch (error) {
      console.error("teacher_leave_studio failed:", error);
      emitClassroomError(
        socket,
        "teacher_leave_studio",
        "تعذر حفظ الحصة عند مغادرة الاستوديو.",
        acknowledgement
      );
    }
  });

  /**
   * Active teacher ends their class and removes every socket from the level.
   * Payload: { level }
   */
  socket.on("teacher_end_class", async (data = {}, acknowledgement) => {
    try {
      const authenticatedTeacher = await requireTeacherSocketSession(socket, "teacher_end_class", acknowledgement);
      if (!authenticatedTeacher) return;

      const level = normalizeText(data.level);

      if (
        !isValidLevel(level) ||
        socket.data.role !== "teacher" ||
        socket.data.roomLevel !== level ||
        activeTeachersByLevel.get(level) !== socket.id ||
        !isInLevelRoom(socket, level)
      ) {
        return emitClassroomError(
          socket,
          "teacher_end_class",
          "لا تملك صلاحية إنهاء هذه الحصة.",
          acknowledgement
        );
      }

      const participantCount = await closeClassroom(level, "teacher_ended");
      acknowledge(acknowledgement, { ok: true, level, participantCount });
      console.info(`[Socket.io] Teacher ${socket.id} ended room: ${level}`);
    } catch (error) {
      console.error("[Socket.io] teacher_end_class failed:", error);
      emitClassroomError(
        socket,
        "teacher_end_class",
        "تعذر إنهاء الحصة الآن. حاول مرة أخرى.",
        acknowledgement
      );
    }
  });

  /**
   * Resolve classroom departure using the presence map. A student departure is
   * sent only to the active teacher; a teacher departure alerts viewers before
   * the existing class-close path removes every remaining socket and record.
   */
  socket.on("disconnect", (reason) => {
    socketDisconnected();
    const publicRoomId = socket.data.publicRoomId;
    const publicRole = socket.data.publicRole;
    if (publicRoomId) {
      const roomName = publicRoomName(publicRoomId);
      const publicRoom = publicInviteRooms.get(publicRoomId);
      if (publicRole === "host" && publicRoom?.hostSocketId === socket.id) {
        publicInviteRooms.delete(publicRoomId);
        void finishPublicArchive(publicRoomId).catch((error) => console.warn("Public archive disconnect finish failed:", error.message));
        io.to(roomName).emit("public_room_ended", { roomId: publicRoomId });
      } else if (publicRole === "guest" && publicRoom?.hostSocketId) {
        void recordPublicAttendance({ roomId: publicRoomId, socketId: socket.id, guestName: socket.data.publicNickname || "ضيف", event: "left" }).catch((error) => console.warn("Public attendance leave save failed:", error.message));
        io.to(publicRoom.hostSocketId).emit("public_guest_left", { socketId: socket.id });
      }
    }

    const user = users.get(socket.id);
    users.delete(socket.id);
    const hadOnlinePresence = Array.from(onlinePresenceUsers.keys()).some((key) => key.startsWith(`${socket.id}:`));
    if (hadOnlinePresence) {
      onlinePresenceUsers.forEach((_profile, key) => { if (key.startsWith(`${socket.id}:`)) onlinePresenceUsers.delete(key); });
      broadcastOnlinePresence();
    }
    console.info(`[Socket.io] Client disconnected: ${socket.id} (${reason})`);

    if (!user) {
      return;
    }

    const { role, level, name } = user;

    if (role === "student") {
      // Global FREE classes keep the student's academic level in `level` but
      // use classroomLevel="FREE" for the actual teacher room.
      const classroomLevel = user.classroomLevel || socket.data.roomLevel || level;
      setStudentMicrophoneOpen(classroomLevel, socket.id, false);
      setStudentWhiteboardAccess(classroomLevel, socket.id, false);

      // Record final attendance duration for this session
      const attendanceId = socket.data.attendanceId;
      const joinedAt = socket.data.joinedAt;
      if (attendanceId && joinedAt) {
        const durationMinutes = Math.floor((Date.now() - joinedAt) / 60000);
        if (durationMinutes > 0) {
          void prisma.attendance.update({
            where: { id: attendanceId },
            data: { durationMinutes: { increment: durationMinutes } }
          }).catch(err => console.error("Failed to update attendance duration on disconnect:", err));
        }
      }

      // Record final mic participation if still open
      if (socket.data.micStartedAt) {
        const micDurationSeconds = Math.floor((Date.now() - socket.data.micStartedAt) / 1000);
        if (micDurationSeconds >= 5) {
          const teacherSocketId = activeTeachersByLevel.get(classroomLevel);
          const teacherSocket = teacherSocketId ? io.sockets.sockets.get(teacherSocketId) : null;
          const sessionKey = teacherSocket?.data?.classResumeToken;
          if (sessionKey) {
            void recordClassParticipation({
              studentId: socket.data.studentId,
              level: socket.data.studentAcademicLevel || level,
              subject: activeSubjectByLevel.get(classroomLevel),
              sessionKey,
            }).catch(err => console.error("Failed to record final mic participation on disconnect:", err));
          }
        }
      }

      const teacherSocketId = activeTeachersByLevel.get(classroomLevel);
      const teacherSocket = teacherSocketId
        ? io.sockets.sockets.get(teacherSocketId)
        : null;

      if (teacherSocket && teacherSocket.id !== socket.id) {
        const studentLeftPayload = {
          socketId: socket.id,
          studentId: socket.data.studentId || user.studentId || null,
          studentName: name,
        };
        io.to(teacherSocket.id).emit("student_left", studentLeftPayload);
        const companions = activeCompanionsByLevel.get(classroomLevel);
        if (companions) {
          for (const compId of companions) {
            io.to(compId).emit("student_left", studentLeftPayload);
          }
        }
      }
      return;
    }

    if (role === "teacher_companion") {
      const companions = activeCompanionsByLevel.get(level);
      if (companions) {
        companions.delete(socket.id);
        if (companions.size === 0) activeCompanionsByLevel.delete(level);
      }
      return;
    }

    if (role === "teacher" && activeTeachersByLevel.get(level) === socket.id) {
      if (socket.data?.replacedByNewSocket) {
        console.info(`[Socket.io] Stale teacher socket ${socket.id} closed after replacement for level ${level}.`);
        return;
      }
      const resumeToken = socket.data.classResumeToken;

      if (holdClassroomForTeacherReturn(level, resumeToken)) {
        activeTeachersByLevel.delete(level);
        return;
      }

      // A malformed session has no recovery token, so it cannot safely retain
      // the room and follows the normal closure path.
      closeClassroom(level, "teacher_disconnected").catch((error) => {
        console.error("[Socket.io] disconnect cleanup failed:", error);
      });
    }
  });
});

if (isSentryEnabled) {
  Sentry.setupExpressErrorHandler(app);
}

// Terminal Express error handler. Route-specific handlers can return useful
// 4xx responses; unexpected errors are logged server-side and never expose a
// stack trace or internal database detail to clients.
app.use((error, req, res, next) => {
  if (res.headersSent) {
    return next(error);
  }

  const incidentId = crypto.randomUUID();
  if (isSentryEnabled) {
    Sentry.captureException(error, {
      tags: { incidentId },
      user: req.user ? { id: req.user.sessionId || req.user.id, role: req.user.role } : undefined,
    });
  }
  console.error(`Unhandled Express error [${incidentId}]:`, error);
  void prisma.auditLog.create({
    data: {
      actorRole: req.user?.role || "system",
      actorId: req.user?.sessionId || null,
      action: "HTTP_UNHANDLED_ERROR",
      entityType: "HttpRequest",
      entityId: incidentId,
      metadata: JSON.stringify({ method: req.method, path: req.path, code: error?.code || null }),
      ipAddress: req.ip || null,
      userAgent: req.get("user-agent") || null,
    },
  }).catch(() => {});
  res.setHeader("X-Incident-ID", incidentId);
  return res.status(500).json({
    status: "error",
    incidentId,
    error: "حدث خطأ غير متوقع في الخادم. حاول مرة أخرى لاحقاً.",
  });
});

const PORT = process.env.PORT || 3000;

function assertProductionConfiguration() {
  if (process.env.NODE_ENV !== "production") return;
  const required = ["DATABASE_URL", "JWT_SECRET", "TEACHER_PASSCODE", "CLIENT_ORIGIN"];
  const missing = required.filter((name) => !String(process.env[name] || "").trim());
  if (missing.length) {
    throw new Error(`Missing required production configuration: ${missing.join(", ")}`);
  }
  if (process.env.ENABLE_OPEN_CORS === "true") {
    console.warn("WARNING: ENABLE_OPEN_CORS=true in production; restrict CLIENT_ORIGIN before handling sensitive traffic.");
  }
}

let stopBackgroundJobs = null;
let memoryWatchdogTimer = null;
let redisClients = [];

async function configureSocketScaling() {
  const redisUrl = String(process.env.REDIS_URL || "").trim();
  if (!redisUrl) {
    console.info("REDIS_URL is not set; Socket.io is running in single-instance mode.");
    return;
  }
  try {
    const pubClient = createClient({ url: redisUrl });
    const subClient = pubClient.duplicate();
    pubClient.on("error", (error) => console.warn("Redis pub client error:", error.message));
    subClient.on("error", (error) => console.warn("Redis sub client error:", error.message));
    await Promise.all([pubClient.connect(), subClient.connect()]);
    io.adapter(createAdapter(pubClient, subClient));
    redisClients = [pubClient, subClient];
    console.info("Socket.io Redis adapter enabled.");
  } catch (error) {
    console.warn("Redis adapter unavailable; continuing in single-instance mode:", error.message);
  }
}

async function shutdown(signal) {
  liveDiagnostics.logServer("shutdown_requested", { signal });
  console.info(`Received ${signal}; closing HTTP server and Prisma connection.`);
  if (memoryWatchdogTimer) {
    clearInterval(memoryWatchdogTimer);
    memoryWatchdogTimer = null;
  }
  stopBackgroundJobs?.();
  await Promise.allSettled(redisClients.map((client) => client.quit()));
  redisClients = [];

  httpServer.close(async (serverError) => {
    try {
      await prisma.$disconnect();
    } catch (prismaError) {
      console.error("Prisma shutdown error:", prismaError);
    }

    process.exit(serverError ? 1 : 0);
  });

  // Do not allow a hung WebRTC/Socket.io connection to prevent Railway from
  // terminating the process without Prisma cleanup.
  setTimeout(() => process.exit(1), 10_000).unref();
}

if (require.main === module) {
  liveDiagnostics.startRuntimeDiagnostics();
  void (async () => {
    assertProductionConfiguration();
    await configureSocketScaling();
    stopBackgroundJobs = startBackgroundJobs();
    if (process.env.NODE_ENV === "production") {
      const MEMORY_WATCHDOG_RSS_MB = Number(process.env.MEMORY_WATCHDOG_RSS_MB || 360);
      let consecutiveHighRss = 0;
      memoryWatchdogTimer = setInterval(() => {
        const rssMB = Math.round(process.memoryUsage().rss / 1048576);
        const isIdle =
          activeTeachersByLevel.size === 0 &&
          publicInviteRooms.size === 0 &&
          users.size === 0;
        if (rssMB >= MEMORY_WATCHDOG_RSS_MB && process.uptime() >= 3600 && isIdle) {
          consecutiveHighRss += 1;
          if (consecutiveHighRss >= 2) {
            console.warn(`[MemoryWatchdog] RSS=${rssMB}MB >= ${MEMORY_WATCHDOG_RSS_MB}MB while idle; triggering clean restart.`);
            void shutdown("MEMORY_WATCHDOG");
          }
        } else {
          consecutiveHighRss = 0;
        }
      }, 2 * 60 * 1000);
      memoryWatchdogTimer.unref();
    }
    httpServer.listen(PORT, () => {
      console.info(`Server listening on port ${PORT}`);
      void configureTelegramWebhook()
        .then((result) => {
          if (result?.skipped) console.info(`Telegram webhook skipped: ${result.reason}`);
          else if (result?.ok) console.info("Telegram webhook configured.");
        })
        .catch((error) => console.warn("Telegram webhook setup failed:", error.message));
    });
  })().catch((error) => {
    liveDiagnostics.logServer("startup_failed", { errorName: String(error?.name || "Error").slice(0, 60) });
    console.error("Unable to start server:", error);
    process.exit(1);
  });

  process.on("unhandledRejection", (reason, promise) => {
    if (isSentryEnabled) {
      Sentry.captureException(reason);
    }
    liveDiagnostics.logServer("unhandled_rejection", { errorName: String(reason?.name || "UnknownError").slice(0, 60) });
    console.error("[Process Protection] Unhandled Rejection at:", promise, "reason:", reason);
  });

  process.on("uncaughtException", (error) => {
    if (isSentryEnabled) {
      Sentry.captureException(error);
    }
    console.error("[Process Protection] Uncaught Exception thrown:", error);
  });

  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
}

// Exporting makes the API and Socket.io server testable without binding a port.
module.exports = { app, httpServer, io };
