const prisma = require('../config/db')
const { resolveClinicIdFromReq } = require('./tenantContext')

// Gemini 2.5 Flash approximate pricing per token (USD)
const PROMPT_TOKEN_USD = 0.15 / 1_000_000
const COMPLETION_TOKEN_USD = 0.60 / 1_000_000

const estimateCostUsd = (promptTokens = 0, completionTokens = 0, totalTokens = 0) => {
  if (promptTokens > 0 || completionTokens > 0) {
    return Number((promptTokens * PROMPT_TOKEN_USD + completionTokens * COMPLETION_TOKEN_USD).toFixed(6))
  }
  return Number((totalTokens * 0.0000003).toFixed(6))
}

const resolveUserClinicContext = async (reqUser) => {
  if (!reqUser) return { clinicId: null, clinicName: null }

  const clinicId = await resolveClinicIdFromReq({ user: reqUser })
  let clinicName = reqUser.profileData?.clinicName || null

  if (clinicId && !clinicName) {
    const clinic = await prisma.clinic.findUnique({ where: { id: clinicId }, select: { name: true } }).catch(() => null)
    if (clinic?.name) clinicName = clinic.name
  }

  return { clinicId, clinicName }
}

const checkClinicAiQuota = async (clinicId) => {
  if (!clinicId) return { allowed: true, limit: null, used: 0, clinic: null }

  const clinic = await prisma.clinic
    .findUnique({
      where: { id: clinicId },
      select: { id: true, name: true, tier: true, aiUsageCount: true, aiUsageLimit: true, featureFlags: true },
    })
    .catch(() => null)

  if (!clinic) return { allowed: true, limit: null, used: 0, clinic: null }

  const flags = clinic.featureFlags && typeof clinic.featureFlags === 'object' ? clinic.featureFlags : {}
  if (flags.aiAssistant === false) {
    return {
      allowed: false,
      disabledByFeatureFlag: true,
      limit: clinic.aiUsageLimit || 0,
      used: clinic.aiUsageCount || 0,
      clinic,
    }
  }

  const used = Number(clinic.aiUsageCount || 0)
  const limit = Number(clinic.aiUsageLimit || 0)
  if (limit > 0 && used >= limit) {
    return { allowed: false, quotaExceeded: true, limit, used, clinic }
  }

  return { allowed: true, limit, used, clinic }
}

const recordAiUsage = async ({
  reqUser = null,
  clinicId = null,
  clinicName = null,
  patientId = null,
  feature = 'AI Chat',
  model = 'gemini-2.5-flash',
  promptTokens = 0,
  completionTokens = 0,
  totalTokens = 0,
  status = 'SUCCESS',
  errorMessage = null,
}) => {
  try {
    let resolvedClinicId = clinicId
    let resolvedClinicName = clinicName
    if (!resolvedClinicId && reqUser) {
      const ctx = await resolveUserClinicContext(reqUser)
      resolvedClinicId = ctx.clinicId
      resolvedClinicName = ctx.clinicName
    }

    const pTok = Math.max(0, Number(promptTokens) || 0)
    const cTok = Math.max(0, Number(completionTokens) || 0)
    const tTok = Math.max(pTok + cTok, Number(totalTokens) || 0)
    const estimatedCostUsd = status === 'SUCCESS' ? estimateCostUsd(pTok, cTok, tTok) : 0

    const log = await prisma.aiUsageLog.create({
      data: {
        userId: reqUser?.id || null,
        userName: reqUser?.name || reqUser?.email || 'System User',
        userRole: reqUser?.role || null,
        clinicId: resolvedClinicId || null,
        clinicName: resolvedClinicName || null,
        patientId: patientId || null,
        feature: String(feature || 'AI Chat').slice(0, 120),
        model: String(model || 'gemini-2.5-flash').slice(0, 120),
        promptTokens: pTok,
        completionTokens: cTok,
        totalTokens: tTok,
        estimatedCostUsd,
        status: String(status || 'SUCCESS').toUpperCase(),
        errorMessage: errorMessage ? String(errorMessage).slice(0, 1000) : null,
      },
    })

    if (String(status).toUpperCase() === 'SUCCESS' && resolvedClinicId) {
      await prisma.clinic
        .update({
          where: { id: resolvedClinicId },
          data: { aiUsageCount: { increment: 1 } },
        })
        .catch(() => null)
    }

    return log
  } catch (err) {
    console.warn('AI usage tracking warning:', err?.message || err)
    return null
  }
}

const getAiUsageSummary = async ({ clinicId = null } = {}) => {
  const whereLog = clinicId ? { clinicId } : {}
  const whereClinic = clinicId ? { id: clinicId } : {}

  const [logs, clinics, consultationNotesCount, aiAuditLogs] = await Promise.all([
    prisma.aiUsageLog.findMany({
      where: whereLog,
      orderBy: { createdAt: 'desc' },
      take: 500,
    }),
    prisma.clinic.findMany({
      where: whereClinic,
      select: {
        id: true,
        displayId: true,
        name: true,
        tier: true,
        staffCount: true,
        aiUsageCount: true,
        aiUsageLimit: true,
        featureFlags: true,
        lastBillingReset: true,
      },
      orderBy: { aiUsageCount: 'desc' },
    }),
    prisma.consultationNote.count({ where: clinicId ? { clinicId } : {} }).catch(() => 0),
    prisma.auditLog
      .findMany({
        where: { category: { in: ['AI', 'Compliance', 'Security', 'Permissions'] } },
        orderBy: { timestamp: 'desc' },
        take: 25,
      })
      .catch(() => []),
  ])

  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  const currentYear = new Date().getFullYear()
  const trendMap = new Map(months.map((m) => [m, { name: m, requests: 0, failed: 0, tokens: 0, cost: 0 }]))

  const featureCounts = new Map()
  const userStatsMap = new Map()
  const clinicStatsMap = new Map()

  let totalRequests = 0
  let successfulRequests = 0
  let failedRequests = 0
  let totalPromptTokens = 0
  let totalCompletionTokens = 0
  let totalTokens = 0
  let totalEstimatedCostUsd = 0

  for (const log of logs) {
    totalRequests += 1
    const isSuccess = log.status === 'SUCCESS'
    if (isSuccess) successfulRequests += 1
    else failedRequests += 1

    totalPromptTokens += Number(log.promptTokens || 0)
    totalCompletionTokens += Number(log.completionTokens || 0)
    totalTokens += Number(log.totalTokens || 0)
    totalEstimatedCostUsd += Number(log.estimatedCostUsd || 0)

    const dt = new Date(log.createdAt)
    if (!Number.isNaN(dt.getTime()) && dt.getFullYear() === currentYear) {
      const mName = months[dt.getMonth()]
      const entry = trendMap.get(mName)
      if (entry) {
        entry.requests += 1
        if (!isSuccess) entry.failed += 1
        entry.tokens += Number(log.totalTokens || 0)
        entry.cost = Number((entry.cost + Number(log.estimatedCostUsd || 0)).toFixed(4))
      }
    }

    const feat = log.feature || 'AI Chat'
    featureCounts.set(feat, (featureCounts.get(feat) || 0) + 1)

    const uKey = log.userId || log.userName || 'unknown'
    if (!userStatsMap.has(uKey)) {
      userStatsMap.set(uKey, {
        userId: log.userId,
        userName: log.userName || 'User',
        userRole: log.userRole || 'STAFF',
        clinicName: log.clinicName || 'Platform',
        requests: 0,
        successCount: 0,
        failedCount: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        lastRequestAt: log.createdAt,
      })
    }
    const uEntry = userStatsMap.get(uKey)
    uEntry.requests += 1
    if (isSuccess) uEntry.successCount += 1
    else uEntry.failedCount += 1
    uEntry.totalTokens += Number(log.totalTokens || 0)
    uEntry.estimatedCostUsd = Number((uEntry.estimatedCostUsd + Number(log.estimatedCostUsd || 0)).toFixed(6))

    const cKey = log.clinicId || 'platform'
    if (!clinicStatsMap.has(cKey)) {
      clinicStatsMap.set(cKey, { requests: 0, success: 0, failed: 0, tokens: 0, cost: 0 })
    }
    const cEntry = clinicStatsMap.get(cKey)
    cEntry.requests += 1
    if (isSuccess) cEntry.success += 1
    else cEntry.failed += 1
    cEntry.tokens += Number(log.totalTokens || 0)
    cEntry.cost = Number((cEntry.cost + Number(log.estimatedCostUsd || 0)).toFixed(6))
  }

  const clinicUsage = clinics.map((c) => {
    const agg = clinicStatsMap.get(c.id) || { requests: 0, success: 0, failed: 0, tokens: 0, cost: 0 }
    const count = Number(c.aiUsageCount || 0)
    const limit = Number(c.aiUsageLimit || 200)
    return {
      id: c.id,
      clinic: c.name,
      plan: c.tier || 'Basic',
      staffCount: c.staffCount || 1,
      aiUsageCount: count,
      aiUsageLimit: limit,
      utilizationPct: limit > 0 ? Math.min(100, Math.round((count / limit) * 100)) : 0,
      loggedRequests: agg.requests,
      failedRequests: agg.failed,
      totalTokens: agg.tokens,
      estimatedCostUsd: agg.cost,
      aiEnabled: c.featureFlags?.aiAssistant !== false,
    }
  })

  const featureBreakdown = Array.from(featureCounts.entries())
    .map(([name, requests]) => ({ name, requests }))
    .sort((a, b) => b.requests - a.requests)

  const userBreakdown = Array.from(userStatsMap.values()).sort((a, b) => b.requests - a.requests)

  return {
    providerConfigured: Boolean(process.env.GEMINI_API_KEY && String(process.env.GEMINI_API_KEY).trim()),
    summary: {
      totalRequests,
      successfulRequests,
      failedRequests,
      totalPromptTokens,
      totalCompletionTokens,
      totalTokens,
      avgTokensPerRequest: totalRequests > 0 ? Math.round(totalTokens / totalRequests) : 0,
      totalEstimatedCostUsd: Number(totalEstimatedCostUsd.toFixed(4)),
      consultationNotesCount,
    },
    monthlyTrend: Array.from(trendMap.values()),
    featureBreakdown,
    clinicUsage,
    userBreakdown,
    recentLogs: logs.slice(0, 50),
    complianceLogs: aiAuditLogs,
  }
}

module.exports = {
  resolveUserClinicContext,
  checkClinicAiQuota,
  recordAiUsage,
  getAiUsageSummary,
}
