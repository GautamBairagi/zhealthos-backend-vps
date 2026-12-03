const crypto = require('crypto')
const bcrypt = require('bcryptjs')
const prisma = require('../config/db')

const DEFAULT_INTEGRATIONS = [
  {
    id: 'stripe',
    name: 'Stripe',
    type: 'Payments',
    category: 'Payments',
    connected: false,
    status: 'Not Configured',
    lastSync: null,
    description: 'Accept direct client credit card payments, deposit processing, and automated invoicing inside portals.',
    config: { publishableKey: '', secretKey: '', webhookSecret: '', liveMode: false },
  },
  {
    id: 'medicare',
    name: 'Medicare / HICAPS',
    type: 'Health Claiming',
    category: 'Health Claiming',
    connected: false,
    status: 'Not Configured',
    lastSync: null,
    description: 'Online Medicare claiming, DVA bulk billing, and instant private health insurer rebates processing. Configure your Medicare Provider Number to activate.',
    config: { providerNumber: '', minorId: '', locationId: '' },
  },
  {
    id: 'xero',
    name: 'Xero Accounting',
    type: 'Accounting',
    category: 'Accounting',
    connected: false,
    status: 'Not Configured',
    lastSync: null,
    description: 'Automated daily sync for clinical invoices, GST taxes, client payments, and practitioner payouts.',
    config: { tenantId: '', accountCode: '200', taxCode: 'EXEMPTEXPENSES' },
  },
  {
    id: 'ndis',
    name: 'NDIS PRODA',
    type: 'Funding & Compliance',
    category: 'Funding & Compliance',
    connected: false,
    status: 'Not Configured',
    lastSync: null,
    description: 'Automated PRODA B2B bulk payment file exports, participant plan verification, and NDIS price guide sync.',
    config: { registrationNumber: '', deviceName: '', orgId: '' },
  },
  {
    id: 'twilio',
    name: 'Twilio SMS',
    type: 'Communications',
    category: 'Communications',
    connected: false,
    status: 'Not Configured',
    lastSync: null,
    description: 'Two-way automated SMS appointment reminders, waitlist notifications, and telehealth arrival alerts.',
    config: { accountSid: '', authToken: '', senderId: 'ZealthOS' },
  },
  {
    id: 'tyro',
    name: 'Tyro Health',
    type: 'Health Claiming',
    category: 'Health Claiming',
    connected: false,
    status: 'Not Configured',
    lastSync: null,
    description: 'Direct Tyro EFTPOS terminal integration for in-clinic card payments and health fund claiming.',
    config: { merchantId: '', terminalId: '' },
  },
  {
    id: 'myob',
    name: 'MYOB',
    type: 'Accounting',
    category: 'Accounting',
    connected: false,
    status: 'Not Configured',
    lastSync: null,
    description: 'Connect MYOB AccountRight / Essentials for clinic accounting and payroll sync.',
    config: { companyFileId: '', apiKey: '' },
  },
]

const getDefaultInvoiceTemplates = (clinicName = 'ZealthOS Clinic', email = 'billing@zealthos.com') => ({
  logoUrl: null,
  paymentTerms: '7 Days Net',
  footerText: `Thank you for choosing ${clinicName}. Please send remittance advice to ${email || 'billing@zealthos.com'}`,
})

const getAiLimitForTier = (tier = 'Basic') => {
  const norm = String(tier || 'Basic').toLowerCase()
  if (norm.includes('enterprise')) return 5000
  if (norm.includes('pro')) return 1000
  if (norm.includes('starter')) return 100
  return 200
}

const getDefaultRevenueForTier = (tier = 'Basic') => {
  const norm = String(tier || 'Basic').toLowerCase()
  if (norm.includes('enterprise')) return 399
  if (norm.includes('pro')) return 199
  if (norm.includes('starter')) return 49
  return 99
}

const nextUniqueDisplayId = async (tx, modelName, prefix, padLength = 6) => {
  const total = await tx[modelName].count().catch(() => 0)
  for (let offset = 1; offset <= 100; offset++) {
    const candidate = `${prefix}-${String(total + offset).padStart(padLength, '0')}`
    const exists = await tx[modelName].findUnique({
      where: { displayId: candidate },
      select: { id: true },
    }).catch(() => null)
    if (!exists) return candidate
  }
  return `${prefix}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`
}

const buildClinicFeatureFlags = (clinicName, email, overrides = {}) => ({
  aiEnabled: true,
  integrations: DEFAULT_INTEGRATIONS,
  invoiceTemplates: getDefaultInvoiceTemplates(clinicName, email),
  security: { tfaEnabled: true, tfaMethod: 'app' },
  ...(overrides && typeof overrides === 'object' ? overrides : {}),
})

const seedClinicDefaultsInTx = async (tx, clinic) => {
  const branchCount = await tx.branch.count({ where: { clinicId: clinic.id } })
  let mainBranch = null
  if (branchCount === 0) {
    mainBranch = await tx.branch.create({
      data: {
        clinicId: clinic.id,
        name: `${clinic.name} Main Branch`,
        email: clinic.email || null,
        phone: clinic.phone || null,
        address: clinic.address || null,
        timezone: 'AEDT',
        status: 'Active',
        businessHours: { startTime: '09:00 AM', endTime: '05:00 PM' },
      },
    })
  } else {
    mainBranch = await tx.branch.findFirst({ where: { clinicId: clinic.id }, orderBy: { createdAt: 'asc' } })
  }

  const reasonCount = await tx.cancellationReason.count({ where: { clinicId: clinic.id } })
  if (reasonCount === 0) {
    await tx.cancellationReason.createMany({
      data: [
        { clinicId: clinic.id, reason: 'Patient Rescheduled', active: true },
        { clinicId: clinic.id, reason: 'Illness / Medical Emergency', active: true },
        { clinicId: clinic.id, reason: 'Work / Travel Conflict', active: true },
        { clinicId: clinic.id, reason: 'No Show', active: true },
      ],
    })
  }

  const tagCount = await tx.clientTag.count({ where: { clinicId: clinic.id } })
  if (tagCount === 0) {
    await tx.clientTag.createMany({
      data: [
        { clinicId: clinic.id, name: 'New Client', color: '#8C4BFF', iconName: 'UserAddOutlined' },
        { clinicId: clinic.id, name: 'NDIS', color: '#10B981', iconName: 'SafetyCertificateOutlined' },
        { clinicId: clinic.id, name: 'Medicare EPC', color: '#3B82F6', iconName: 'MedicineBoxOutlined' },
        { clinicId: clinic.id, name: 'VIP / Priority', color: '#F59E0B', iconName: 'StarOutlined' },
      ],
    })
  }

  const paymentTermsKey = `payment_terms_${clinic.id}`
  await tx.systemSetting.upsert({
    where: { key: paymentTermsKey },
    update: {},
    create: {
      key: paymentTermsKey,
      value: [
        { id: 'pt1', name: '7 Days', days: 7, isDefault: true },
        { id: 'pt2', name: '14 Days', days: 14, isDefault: false },
        { id: 'pt3', name: '30 Days', days: 30, isDefault: false },
        { id: 'pt4', name: 'Due on Receipt', days: 0, isDefault: false },
      ],
    },
  })

  return mainBranch
}

/**
 * Atomically provision a complete clinic tenant with:
 * - Clinic record (unique displayId, tier-based aiUsageLimit, isolated featureFlags)
 * - Main Branch
 * - Initial CLINIC_ADMIN user (linked via profileData.clinicId + UserBranch)
 * - Initial Subscription record
 * - Clinic-scoped CancellationReasons, ClientTags & Payment Terms setting
 */
const provisionClinicWithOnboarding = async ({
  clinicData,
  adminUserData = null,
  subscriptionData = null,
  auditData = null,
  createAdminIfMissing = true,
  txClient = null,
}) => {
  const execute = async (tx) => {
    const clinicDisplayId = await nextUniqueDisplayId(tx, 'clinic', 'CLN')
    const tier = clinicData.tier || 'Basic'
    const clinicName = (clinicData.name || 'New Clinic').trim()
    const cleanEmail = clinicData.email ? clinicData.email.toLowerCase().trim() : null

    const clinic = await tx.clinic.create({
      data: {
        displayId: clinicDisplayId,
        name: clinicName,
        email: cleanEmail,
        phone: clinicData.phone || null,
        address: clinicData.address || null,
        logoUrl: clinicData.logoUrl || null,
        contactPerson: clinicData.contactPerson || null,
        website: clinicData.website || null,
        country: clinicData.country || null,
        state: clinicData.state || null,
        salesperson: clinicData.salesperson || null,
        referral: clinicData.referral || null,
        staffCount: Number.isFinite(parseInt(clinicData.staffCount, 10)) ? parseInt(clinicData.staffCount, 10) : 1,
        patientsCount: Number.isFinite(parseInt(clinicData.patientsCount, 10)) ? parseInt(clinicData.patientsCount, 10) : 0,
        revenue: Number.isFinite(parseFloat(clinicData.revenue)) ? parseFloat(clinicData.revenue) : 0,
        tier,
        status: clinicData.status || 'Active',
        aiUsageCount: 0,
        aiUsageLimit: clinicData.aiUsageLimit || getAiLimitForTier(tier),
        onboardingSteps: clinicData.onboardingSteps || [true, false, false, false, false],
        featureFlags: buildClinicFeatureFlags(clinicName, cleanEmail, clinicData.featureFlags),
      },
    })

    const mainBranch = await seedClinicDefaultsInTx(tx, clinic)

    let adminUser = null
    let temporaryPassword = null
    const targetAdminEmail = (adminUserData?.email || cleanEmail || '').toLowerCase().trim()

    if (targetAdminEmail && targetAdminEmail.includes('@')) {
      const existingUser = await tx.user.findUnique({ where: { email: targetAdminEmail } })
      const providedPassword = adminUserData?.password && String(adminUserData.password).trim().length > 0
        ? String(adminUserData.password).trim()
        : null

      if (existingUser) {
        const existingProfile = existingUser.profileData && typeof existingUser.profileData === 'object'
          ? existingUser.profileData
          : {}
        const updatePayload = {
          status: 'ACTIVE',
          profileData: {
            ...existingProfile,
            clinicId: clinic.id,
            clinicName: clinic.name,
          },
        }
        if (providedPassword) {
          updatePayload.passwordHash = await bcrypt.hash(providedPassword, 10)
        }
        if (existingUser.role === 'PATIENT' || existingUser.role === 'SALES_EXECUTIVE') {
          // Leave distinct non-clinic-admin roles intact unless explicitly requested during conversion
          if (adminUserData?.forceRoleUpgrade) {
            updatePayload.role = 'CLINIC_ADMIN'
          }
        }
        adminUser = await tx.user.update({
          where: { id: existingUser.id },
          data: updatePayload,
        })
      } else if (createAdminIfMissing) {
        const rawPassword = providedPassword || `Zos!${crypto.randomBytes(6).toString('base64url')}9`
        if (!providedPassword) {
          temporaryPassword = rawPassword
        }
        const passwordHash = await bcrypt.hash(rawPassword, 10)
        const userDisplayId = await nextUniqueDisplayId(tx, 'user', 'ADM')

        adminUser = await tx.user.create({
          data: {
            displayId: userDisplayId,
            email: targetAdminEmail,
            passwordHash,
            name: (adminUserData?.name || clinic.contactPerson || `${clinic.name} Admin`).trim(),
            phone: adminUserData?.phone || clinic.phone || null,
            role: 'CLINIC_ADMIN',
            status: 'ACTIVE',
            profileData: {
              clinicId: clinic.id,
              clinicName: clinic.name,
              ...(temporaryPassword ? { mustChangePassword: true } : {}),
            },
          },
        })
      }

      if (adminUser && mainBranch) {
        await tx.userBranch.upsert({
          where: {
            userId_branchId: {
              userId: adminUser.id,
              branchId: mainBranch.id,
            },
          },
          update: {},
          create: {
            userId: adminUser.id,
            branchId: mainBranch.id,
          },
        })
      }
    }

    const planLabel = subscriptionData?.plan
      || (tier.toLowerCase().includes('plan') || tier.toLowerCase().includes('tier') ? tier : `${tier} Plan`)
    const subAmount = subscriptionData?.amount !== undefined && !isNaN(parseFloat(subscriptionData.amount))
      ? parseFloat(subscriptionData.amount)
      : (clinic.revenue > 0 ? clinic.revenue : getDefaultRevenueForTier(tier))

    const subscription = await tx.subscription.create({
      data: {
        clinicId: clinic.id,
        clinicName: clinic.name,
        plan: planLabel,
        billingCycle: subscriptionData?.billingCycle || 'Monthly',
        amount: subAmount,
        status: clinic.status === 'Suspended' ? 'Suspended' : 'Active',
      },
    })

    if (auditData) {
      const auditDisplayId = await nextUniqueDisplayId(tx, 'auditLog', 'AUD')
      await tx.auditLog.create({
        data: {
          displayId: auditDisplayId,
          category: auditData.category || 'Onboarding',
          action: auditData.action || `Clinic provisioned: ${clinic.name}`,
          actor: auditData.actor || 'System',
          role: auditData.role || 'SUPER_ADMIN',
          target: `${clinic.name} (${clinic.id})`,
          severity: auditData.severity || 'Info',
        },
      }).catch(() => null)
    }

    return {
      clinic,
      mainBranch,
      adminUser,
      subscription,
      temporaryPassword,
    }
  }

  if (txClient) {
    return execute(txClient)
  }
  return prisma.$transaction(execute)
}

module.exports = {
  DEFAULT_INTEGRATIONS,
  getDefaultInvoiceTemplates,
  getAiLimitForTier,
  getDefaultRevenueForTier,
  nextUniqueDisplayId,
  buildClinicFeatureFlags,
  seedClinicDefaultsInTx,
  provisionClinicWithOnboarding,
}
