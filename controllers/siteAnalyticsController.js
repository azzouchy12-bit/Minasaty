const prisma = require("../lib/prisma");

const SITE_VISIT_EVENT = "SITE_VISIT";
const SITE_VISIT_BASELINE_EVENT = "SITE_VISIT_BASELINE";

async function getSiteVisitBaselineCount() {
  const baselines = await prisma.analyticsEvent.findMany({
    where: { eventType: SITE_VISIT_BASELINE_EVENT },
    select: { valueJson: true },
  });
  return baselines.reduce((sum, row) => {
    try {
      const parsed = JSON.parse(row.valueJson || "{}");
      const count = Number(parsed?.count || 0);
      return sum + (Number.isFinite(count) && count > 0 ? count : 0);
    } catch {
      return sum;
    }
  }, 0);
}

async function recordSiteVisit(req, res) {
  try {
    await prisma.analyticsEvent.create({
      data: {
        eventType: SITE_VISIT_EVENT,
        valueJson: JSON.stringify({
          path: req.get("referer") || "/",
          userAgent: String(req.get("user-agent") || "").slice(0, 500),
        }),
      },
    });

    const [recentVisits, baselineVisits] = await Promise.all([
      prisma.analyticsEvent.count({ where: { eventType: SITE_VISIT_EVENT } }),
      getSiteVisitBaselineCount(),
    ]);
    const totalVisits = recentVisits + baselineVisits;

    return res.status(200).json({
      status: "success",
      totalVisits,
    });
  } catch (error) {
    console.error("Site visit counter failed:", error);
    return res.status(503).json({
      status: "unavailable",
      error: "عداد الزيارات غير متاح مؤقتًا.",
    });
  }
}

module.exports = { recordSiteVisit, SITE_VISIT_EVENT, SITE_VISIT_BASELINE_EVENT };
