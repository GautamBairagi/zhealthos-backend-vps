const crypto = require('crypto')
const bcrypt = require('bcryptjs')
const prisma = require('../../config/db')
const { generateAccessToken, generateRefreshToken, verifyAccessToken, verifyRefreshToken } = require('../../utils/token')
const { provisionClinicWithOnboarding } = require('../../utils/clinicOnboardingService')
const { resolveClinicIdFromReq } = require('../../utils/tenantContext')

const login = async (req, res, next) => {
  try {
    const { email, password } = req.body

    if (!email || !password) {
      return res.status(400).json({ success: false, message: 'Email and password are required.' })
    }

    const cleanEmail = email.toLowerCase().trim()
    const isProduction = process.env.NODE_ENV === 'production'
    const allowDemoBypass = !isProduction && process.env.ALLOW_DEMO_CREDENTIALS === 'true'

    let user = await prisma.user.findUnique({
      where: { email: cleanEmail },
    })

    // Only provision SalesUser login in explicit local demo mode (never in production)
    if (!user && allowDemoBypass) {
      const salesProfile = await prisma.salesUser.findFirst({
        where: { email: cleanEmail }
      }).catch(() => null)

      if (salesProfile) {
        const defaultPasswordHash = await bcrypt.hash('12345678', 10)
        user = await prisma.user.create({
          data: {
            displayId: salesProfile.displayId || 'SLS-000001',
            email: salesProfile.email.toLowerCase().trim(),
            passwordHash: defaultPasswordHash,
            name: salesProfile.name || 'Sales Executive',
            phone: salesProfile.phone || null,
            role: 'SALES_EXECUTIVE',
            status: 'ACTIVE'
          }
        }).catch(() => null)
      }
    }

    if (!user || (user.status && user.status.toUpperCase() !== 'ACTIVE')) {
      return res.status(401).json({ success: false, message: 'Invalid email or password, or account inactive.' })
    }

    let isMatch = await bcrypt.compare(password, user.passwordHash)

    if (!isMatch && allowDemoBypass) {
      if (password === '12345678' || password === 'Password123!') {
        isMatch = true
        const newHash = await bcrypt.hash(password, 10)
        await prisma.user.update({
          where: { id: user.id },
          data: { passwordHash: newHash }
        }).catch(() => null)
      }
    }

    if (!isMatch) {
      return res.status(401).json({ success: false, message: 'Invalid email or password.' })
    }

    // Create persisted session record so both refreshToken and accessToken (sid) can be revoked on logout
    await prisma.refreshToken.deleteMany({
      where: { userId: user.id }
    }).catch(() => null)

    const sessionId = crypto.randomUUID()
    const basePayload = { userId: user.id, email: user.email, role: user.role, sid: sessionId }
    const accessToken = generateAccessToken(basePayload)
    const refreshToken = generateRefreshToken(basePayload)

    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
    await prisma.refreshToken.create({
      data: {
        id: sessionId,
        token: refreshToken,
        userId: user.id,
        expiresAt,
      },
    })

    const resolvedClinicId = await resolveClinicIdFromReq({ user }).catch(() => null)

    return res.status(200).json({
      success: true,
      message: 'Login successful',
      data: {
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          role: user.role,
          clinicId: resolvedClinicId || null,
        },
        accessToken,
        refreshToken,
      },
    })
  } catch (error) {
    next(error)
  }
}

const refresh = async (req, res, next) => {
  try {
    const { refreshToken } = req.body
    if (!refreshToken) {
      return res.status(400).json({ success: false, message: 'Refresh token is required.' })
    }

    const savedToken = await prisma.refreshToken.findUnique({
      where: { token: refreshToken },
    })

    if (!savedToken || savedToken.expiresAt < new Date()) {
      return res.status(401).json({ success: false, message: 'Invalid or expired refresh token.' })
    }

    const decoded = verifyRefreshToken(refreshToken)
    const user = await prisma.user.findUnique({
      where: { id: decoded.userId },
      select: { id: true, email: true, role: true, status: true },
    })
    if (!user || (user.status && user.status.toUpperCase() !== 'ACTIVE')) {
      await prisma.refreshToken.deleteMany({ where: { id: savedToken.id } }).catch(() => null)
      return res.status(401).json({ success: false, message: 'Account inactive or not found.' })
    }

    const payload = { userId: user.id, email: user.email, role: user.role, sid: savedToken.id }
    const newAccessToken = generateAccessToken(payload)

    return res.status(200).json({
      success: true,
      data: {
        accessToken: newAccessToken,
      },
    })
  } catch (error) {
    return res.status(401).json({ success: false, message: 'Invalid refresh token.' })
  }
}

const me = async (req, res, next) => {
  try {
    const resolvedClinicId = await resolveClinicIdFromReq(req).catch(() => null)
    return res.status(200).json({
      success: true,
      data: {
        user: {
          ...req.user,
          clinicId: resolvedClinicId || req.user?.clinicId || null,
        },
      },
    })
  } catch (error) {
    next(error)
  }
}

const logout = async (req, res, next) => {
  try {
    const { refreshToken } = req.body || {}
    if (refreshToken) {
      await prisma.refreshToken.deleteMany({
        where: { token: refreshToken },
      }).catch(() => null)
    }

    const authHeader = req.headers.authorization
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.split(' ')[1]
      try {
        const decoded = verifyAccessToken(token)
        if (decoded?.sid) {
          await prisma.refreshToken.deleteMany({ where: { id: decoded.sid } }).catch(() => null)
        } else if (decoded?.userId) {
          await prisma.refreshToken.deleteMany({ where: { userId: decoded.userId } }).catch(() => null)
        }
      } catch (_) {}
    }
    return res.status(200).json({ success: true, message: 'Logged out successfully.' })
  } catch (error) {
    next(error)
  }
}

const register = async (req, res, next) => {
  try {
    const { organization, fullName, email, password, plan, billingCycle, amount } = req.body

    if (!organization || !fullName || !email || !password) {
      return res.status(400).json({ success: false, message: 'All fields (Organization, Full Name, Email, Password) are required.' })
    }

    const cleanEmail = email.toLowerCase().trim()
    const chosenPlan = plan ? plan.trim() : 'Basic'
    const chosenCycle = billingCycle || 'Monthly'
    const chosenAmount = typeof amount === 'number' ? amount : (parseFloat(amount) || 0.0)

    // 1. Check if user with email already exists
    const existingUser = await prisma.user.findUnique({
      where: { email: cleanEmail }
    })
    if (existingUser) {
      return res.status(400).json({ success: false, message: 'An account with this email address already exists.' })
    }

    const existingClinic = await prisma.clinic.findFirst({
      where: { email: cleanEmail }
    }).catch(() => null)
    if (existingClinic) {
      return res.status(400).json({ success: false, message: 'A clinic with this email address already exists.' })
    }

    // 2. Atomically provision Clinic, Main Branch, Admin User, UserBranch, Subscription & Clinic Defaults
    const { clinic, adminUser: user } = await provisionClinicWithOnboarding({
      clinicData: {
        name: organization.trim(),
        email: cleanEmail,
        contactPerson: fullName.trim(),
        tier: chosenPlan,
        status: 'Active',
        staffCount: 1,
        patientsCount: 0,
        revenue: chosenAmount,
      },
      adminUserData: {
        email: cleanEmail,
        name: fullName.trim(),
        password,
      },
      subscriptionData: {
        billingCycle: chosenCycle,
        amount: chosenAmount,
      },
      auditData: {
        category: 'Registration',
        action: `New Clinic registered: ${organization.trim()}`,
        actor: fullName.trim(),
        role: 'CLINIC_ADMIN',
        severity: 'Info',
      },
    })

    // 7. Generate Auth Tokens & Persist Session
    const sessionId = crypto.randomUUID()
    const payload = { userId: user.id, email: user.email, role: user.role, sid: sessionId }
    const accessToken = generateAccessToken(payload)
    const refreshToken = generateRefreshToken(payload)

    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
    await prisma.refreshToken.create({
      data: {
        id: sessionId,
        token: refreshToken,
        userId: user.id,
        expiresAt
      }
    })

    return res.status(201).json({
      success: true,
      message: 'Organization registered successfully!',
      data: {
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          role: user.role,
          clinicId: clinic.id,
          clinicName: clinic.name
        },
        clinic: {
          id: clinic.id,
          displayId: clinic.displayId,
          name: clinic.name
        },
        accessToken,
        refreshToken
      }
    })
  } catch (err) {
    next(err)
  }
}

module.exports = {
  login,
  register,
  refresh,
  me,
  logout,
}
