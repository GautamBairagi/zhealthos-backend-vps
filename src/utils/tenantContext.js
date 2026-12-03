const prisma = require('../config/db')

/**
 * Resolve the authenticated tenant clinicId without ever falling back to
 * an arbitrary clinic row or mutating user records.
 *
 * For SUPER_ADMIN, an explicit clinic scope may be passed via `?clinicId=...`
 * or `x-clinic-id` header (used when impersonating/inspecting a specific clinic);
 * otherwise returns null so platform-wide Super Admin endpoints stay unscoped.
 */
const resolveClinicIdFromReq = async (req) => {
  if (!req?.user) return null

  const role = String(req.user.role || '').toUpperCase()
  const explicitHeaderClinicId = req.headers?.['x-clinic-id'] ? String(req.headers['x-clinic-id']).trim() : null
  const explicitQueryClinicId = req.query?.clinicId ? String(req.query.clinicId).trim() : null

  if (role === 'SUPER_ADMIN') {
    if (explicitHeaderClinicId) return explicitHeaderClinicId
    if (explicitQueryClinicId && explicitQueryClinicId !== 'ALL') return explicitQueryClinicId
    return null
  }

  let clinicId = req.user.clinicId || null

  if (!clinicId && req.user.profileData && typeof req.user.profileData === 'object' && req.user.profileData.clinicId) {
    clinicId = req.user.profileData.clinicId
  }

  if (!clinicId && req.user.id) {
    const userBranch = await prisma.userBranch
      .findFirst({
        where: { userId: req.user.id },
        include: { branch: { select: { clinicId: true } } },
      })
      .catch(() => null)
    if (userBranch?.branch?.clinicId) {
      clinicId = userBranch.branch.clinicId
    }
  }

  if (!clinicId && req.user.id) {
    const dbUser = await prisma.user
      .findUnique({ where: { id: req.user.id }, select: { profileData: true } })
      .catch(() => null)
    if (dbUser?.profileData && typeof dbUser.profileData === 'object' && dbUser.profileData.clinicId) {
      clinicId = dbUser.profileData.clinicId
    }
  }

  if (!clinicId && (req.user.id || req.user.email)) {
    const orFilters = []
    if (req.user.id) orFilters.push({ userId: req.user.id })
    if (req.user.email) orFilters.push({ email: String(req.user.email).toLowerCase().trim() })

    const prac = await prisma.practitioner
      .findFirst({ where: { OR: orFilters }, select: { clinicId: true } })
      .catch(() => null)
    if (prac?.clinicId) {
      clinicId = prac.clinicId
    }
  }

  if (!clinicId && (req.user.id || req.user.email) && role === 'PATIENT') {
    const orFilters = []
    if (req.user.id) orFilters.push({ userId: req.user.id })
    if (req.user.email) orFilters.push({ email: String(req.user.email).toLowerCase().trim() })

    const pat = await prisma.patient
      .findFirst({ where: { OR: orFilters }, select: { clinicId: true } })
      .catch(() => null)
    if (pat?.clinicId) {
      clinicId = pat.clinicId
    }
  }

  if (!clinicId && req.user.email && role === 'CLINIC_ADMIN') {
    const clinicByEmail = await prisma.clinic
      .findFirst({
        where: { email: String(req.user.email).toLowerCase().trim() },
        select: { id: true },
      })
      .catch(() => null)
    if (clinicByEmail?.id) {
      clinicId = clinicByEmail.id
    }
  }

  return clinicId || null
}

/**
 * Enforce strict clinic ownership on single-record fetch/update/delete operations.
 * Returns null if allowed, or an HTTP error descriptor { status, message }.
 */
const checkRecordClinicAccess = (recordClinicId, userRole, userClinicId, label = 'record') => {
  if (userRole === 'SUPER_ADMIN' && !userClinicId) {
    return null
  }
  if (!userClinicId) {
    return { status: 403, message: `Forbidden: no active clinic bound for ${label} access` }
  }
  if (!recordClinicId || recordClinicId !== userClinicId) {
    return { status: 403, message: `Forbidden: ${label} belongs to another clinic` }
  }
  return null
}

module.exports = {
  resolveClinicIdFromReq,
  checkRecordClinicAccess,
}
