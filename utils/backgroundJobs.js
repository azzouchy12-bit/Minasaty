const prisma = require("../lib/prisma");
const { sendEmail } = require("../services/emailService");
const { SITE_VISIT_EVENT, SITE_VISIT_BASELINE_EVENT } = require("../controllers/siteAnalyticsController");

let lastWeeklyReportKey = "";

const ACTIVE_STUDENT_WHERE = {
  OR: [
    { paymentStatus: true },
    { paymentStage: { in: ["PAID", "PROMISED"] } },
    { liveAccessEnabled: true },
  ],
};

async function sendOptionalPush(role, recipientId, payload) {
  try {
    const { sendPushToRecipient } = require("./push");
    await sendPushToRecipient(role, recipientId, payload);
  } catch {
    // Push is optional; a missing VAPID configuration must not stop jobs.
  }
}

function weekKey(date = new Date()) {
  const first = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((date - first) / 86400000) + first.getUTCDay() + 1) / 7);
  return `${date.getUTCFullYear()}-${week}`;
}

async function sendClassReminders(now = new Date()) {
  const reminderWindows = [
    { key: "120m", fromMinutes: 115, toMinutes: 125, label: "ساعتين تقريبًا" },
    { key: "60m", fromMinutes: 55, toMinutes: 65, label: "ساعة تقريبًا" },
  ];

  for (const reminderWindow of reminderWindows) {
    const from = new Date(now.getTime() + reminderWindow.fromMinutes * 60 * 1000);
    const to = new Date(now.getTime() + reminderWindow.toMinutes * 60 * 1000);
    const classes = await prisma.scheduledClass.findMany({ where: { scheduledAt: { gte: from, lte: to } }, take: 100 });
    for (const scheduledClass of classes) {
      const isFreeClass = String(scheduledClass.subject || "").toUpperCase() === "FREE";
      const students = await prisma.student.findMany({
        where: isFreeClass
          ? { level: scheduledClass.level }
          : { level: scheduledClass.level, ...ACTIVE_STUDENT_WHERE },
        select: { id: true, parentPhone: true, studentName: true },
      });
      if (!students.length) continue;
      const classTime = new Date(scheduledClass.scheduledAt).toLocaleString("ar-DZ", { dateStyle: "medium", timeStyle: "short" });
      const reminderBody = `تبدأ حصة ${scheduledClass.subject} خلال ${reminderWindow.label}.`;
      await Promise.allSettled(students.map(async (student) => {
        const dedupeKey = reminderWindow.key === "60m"
          ? `CLASS_REMINDER:${scheduledClass.id}:${student.id}`
          : `CLASS_REMINDER:${scheduledClass.id}:${student.id}:${reminderWindow.key}`;
        let notificationCreated = false;
        try {
          await prisma.notification.create({
            data: {
              studentId: student.id,
              recipientRole: "parent",
              recipientId: student.parentPhone,
              type: "CLASS_REMINDER",
              title: "تذكير بالحصة",
              body: reminderBody,
              link: "./parent-dashboard.html",
              dedupeKey,
            },
          });
          notificationCreated = true;
        } catch (error) {
          if (error?.code !== "P2002") throw error;
        }

        if (notificationCreated) {
          const credential = await prisma.parentCredential.findUnique({
            where: { parentPhone: student.parentPhone },
            select: { email: true, emailVerifiedAt: true },
          }).catch(() => null);
          if (credential?.email && credential.emailVerifiedAt) {
            const baseUrl = String(process.env.APP_BASE_URL || process.env.PUBLIC_SITE_URL || "https://dr.africacold.fr").replace(/\/$/, "");
            await sendEmail({
              to: credential.email,
              subject: `تذكير بحصة ${scheduledClass.subject}`,
              text: `التلميذ: ${student.studentName || "التلميذ"}\nالحصة: ${scheduledClass.subject}\nالوقت: ${classTime}\nالتذكير: ${reminderBody}\nالدخول إلى المنصة: ${baseUrl}/parent-dashboard.html`,
              html: `<p><strong>التلميذ:</strong> ${student.studentName || "التلميذ"}</p><p><strong>الحصة:</strong> ${scheduledClass.subject}</p><p><strong>الوقت:</strong> ${classTime}</p><p>${reminderBody}</p><p><a href="${baseUrl}/parent-dashboard.html">الدخول إلى المنصة</a></p>`,
            }).catch((error) => {
              console.warn("Class reminder email failed:", error.message);
            });
          }
        }

        await sendOptionalPush("parent", student.parentPhone, {
          title: "تذكير بالحصة",
          body: reminderBody,
          link: "./parent-dashboard.html",
        });
      }));
    }
  }
}

async function sendWeeklyReports(now = new Date()) {
  const key = weekKey(now);
  if (key === lastWeeklyReportKey || now.getUTCDay() !== 0 || now.getUTCHours() !== 18) return;
  lastWeeklyReportKey = key;
  const since = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const students = await prisma.student.findMany({
    where: {
      OR: [
        ...ACTIVE_STUDENT_WHERE.OR,
        { attendances: { some: { joinedAt: { gte: since } } } },
        { grades: { some: { gradedAt: { gte: since } } } },
        { assignmentSubmissions: { some: { submittedAt: { gte: since } } } },
        { lessonProgress: { some: { updatedAt: { gte: since } } } },
      ],
    },
    select: { id: true, parentPhone: true, studentName: true },
  });
  for (const student of students) {
    const [attendance, grades, submissions, completed] = await Promise.all([
      prisma.attendance.count({ where: { studentId: student.id, joinedAt: { gte: since } } }),
      prisma.grade.findMany({ where: { studentId: student.id, gradedAt: { gte: since } }, select: { score: true, maxScore: true } }),
      prisma.assignmentSubmission.count({ where: { studentId: student.id, submittedAt: { gte: since } } }),
      prisma.lessonProgress.count({ where: { studentId: student.id, completed: true, updatedAt: { gte: since } } }),
    ]);
    const average = grades.length ? Math.round(grades.reduce((sum, item) => sum + (item.score / item.maxScore) * 100, 0) / grades.length) : null;
    await prisma.notification.create({
      data: {
        studentId: student.id,
        recipientRole: "parent",
        recipientId: student.parentPhone,
        type: "WEEKLY_REPORT",
        title: `تقرير أسبوعي: ${student.studentName}`,
        body: `الحضور: ${attendance}، الواجبات: ${submissions}، الدروس المكتملة: ${completed}، متوسط العلامات: ${average == null ? "لا توجد علامات جديدة" : `${average}%`}.`,
        link: "./academic-center.html",
        dedupeKey: `WEEKLY_REPORT:${student.id}:${key}`,
      },
    }).catch((error) => { if (error?.code !== "P2002") throw error; });
  }
}

async function cleanExpiredSessions() {
  const now = new Date();
  const revokedCutoff = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  await prisma.session.deleteMany({
    where: {
      OR: [
        { expiresAt: { lt: now } },
        { revokedAt: { lt: revokedCutoff } },
      ],
    },
  });
}

async function pruneStaleRecords(now = new Date()) {
  const notificationCutoff = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  const auditCutoff = new Date(now.getTime() - 60 * 24 * 60 * 60 * 1000);
  const visitCutoff = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);

  await prisma.notification.deleteMany({
    where: { createdAt: { lt: notificationCutoff } },
  });
  await prisma.auditLog.deleteMany({
    where: { createdAt: { lt: auditCutoff } },
  });

  const staleVisitCount = await prisma.analyticsEvent.count({
    where: { eventType: SITE_VISIT_EVENT, createdAt: { lt: visitCutoff } },
  });
  if (staleVisitCount > 0) {
    await prisma.$transaction(async (tx) => {
      const existingBaselines = await tx.analyticsEvent.findMany({
        where: { eventType: SITE_VISIT_BASELINE_EVENT },
        select: { id: true, valueJson: true },
      });
      const existingCount = existingBaselines.reduce((sum, row) => {
        try {
          const n = Number(JSON.parse(row.valueJson || "{}")?.count || 0);
          return sum + (Number.isFinite(n) && n > 0 ? n : 0);
        } catch {
          return sum;
        }
      }, 0);
      const deleted = await tx.analyticsEvent.deleteMany({
        where: { eventType: SITE_VISIT_EVENT, createdAt: { lt: visitCutoff } },
      });
      if (deleted.count > 0) {
        if (existingBaselines.length > 0) {
          await tx.analyticsEvent.update({
            where: { id: existingBaselines[0].id },
            data: { valueJson: JSON.stringify({ count: existingCount + deleted.count }) },
          });
          if (existingBaselines.length > 1) {
            await tx.analyticsEvent.deleteMany({
              where: { id: { in: existingBaselines.slice(1).map((b) => b.id) } },
            });
          }
        } else {
          await tx.analyticsEvent.create({
            data: {
              eventType: SITE_VISIT_BASELINE_EVENT,
              valueJson: JSON.stringify({ count: deleted.count }),
            },
          });
        }
      }
    });
  }
}

async function processTeacherAnnouncements() {
  try {
    const { processScheduledTeacherAnnouncements } = require("../controllers/academicController");
    await processScheduledTeacherAnnouncements();
  } catch (error) {
    console.error("Teacher announcements background job failed:", error.message);
  }
}

async function reconcileSofizPayPayments() {
  try {
    const { reconcilePendingSofizPayPayments } = require("../controllers/paymentController");
    await reconcilePendingSofizPayPayments();
  } catch (error) {
    console.error("SofizPay background reconciliation failed:", error.message);
  }
}

let isRunningJobs = false;

function startBackgroundJobs() {
  let tickCount = 0;
  const run = async () => {
    if (isRunningJobs) return;
    isRunningJobs = true;
    try {
      tickCount++;
      // Reminders checked every 2 minutes
      if (tickCount % 2 === 0) {
        await sendClassReminders().catch((err) => console.warn("Background class reminders failed:", err.message));
      }
      // Weekly reports checked every 30 minutes
      if (tickCount % 30 === 0) {
        await sendWeeklyReports().catch((err) => console.warn("Background weekly reports failed:", err.message));
      }
      // Expired sessions cleaned every 15 minutes
      if (tickCount % 15 === 0) {
        await cleanExpiredSessions().catch((err) => console.warn("Background clean sessions failed:", err.message));
      }
      // Payment reconciliation checked every 5 minutes
      if (tickCount % 5 === 0) {
        await reconcileSofizPayPayments().catch((err) => console.warn("Background SofizPay reconciliation failed:", err.message));
      }
      // Teacher announcements checked every 2 minutes
      if (tickCount % 2 === 0) {
        await processTeacherAnnouncements().catch((err) => console.warn("Background announcements failed:", err.message));
      }
      // Prune old notifications, audit logs, and compacted visit rows shortly after boot and every 6 hours
      if (tickCount === 2 || tickCount % 360 === 0) {
        await pruneStaleRecords().catch((err) => console.warn("Background record pruning failed:", err.message));
      }
    } catch (error) {
      console.warn("Background job cycle caught error:", error.message);
    } finally {
      isRunningJobs = false;
    }
  };

  // Initial delayed start after 10 seconds to let server boot smoothly
  const initialTimer = setTimeout(() => {
    void run();
  }, 10_000);
  initialTimer.unref();

  const timer = setInterval(run, 60 * 1000);
  timer.unref();
  return () => {
    clearTimeout(initialTimer);
    clearInterval(timer);
  };
}

module.exports = { sendClassReminders, sendWeeklyReports, cleanExpiredSessions, pruneStaleRecords, reconcileSofizPayPayments, processTeacherAnnouncements, startBackgroundJobs };
