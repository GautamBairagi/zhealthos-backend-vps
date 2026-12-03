const prisma = require('../../config/db')
const crypto = require('crypto')
const { resolveClinicIdFromReq, checkRecordClinicAccess } = require('../../utils/tenantContext')
const { createClinicNotification } = require('../../utils/notificationHelper')

const getClinicIdFromReq = resolveClinicIdFromReq

const getPractitionerFromReq = async (req) => {
  if (!req?.user) return null
  const userId = req.user.id
  const userEmail = req.user.email?.toLowerCase().trim()

  let practitioner = null
  if (userId) {
    practitioner = await prisma.practitioner.findFirst({
      where: { userId }
    }).catch(() => null)
  }
  if (!practitioner && userEmail) {
    practitioner = await prisma.practitioner.findFirst({
      where: { email: userEmail }
    }).catch(() => null)
  }
  return practitioner
}

let inMemoryOutcomeMeasures = []

// Appointments
const getAppointments = async (req, res, next) => {
  try {
    const { search, date, status, practitionerId, patientId } = req.query
    const userClinicId = await getClinicIdFromReq(req)
    const practitioner = await getPractitionerFromReq(req)
    const effectiveClinicId = userClinicId || practitioner?.clinicId
    if (!effectiveClinicId && req.user?.role !== 'SUPER_ADMIN') {
      return res.json({ success: true, data: [] })
    }

    const whereClause = effectiveClinicId ? { clinicId: effectiveClinicId } : {}
    let appointments = await prisma.appointment.findMany({ where: whereClause, orderBy: { createdAt: 'desc' } })

    let filtered = appointments

    // RBAC & Strict isolation for Practitioner
    if (practitioner) {
      const pracCleanName = (practitioner.name || '').replace(/dr\.?\s*/i, '').trim().toLowerCase()
      const userCleanName = (req.user?.name || '').replace(/dr\.?\s*/i, '').trim().toLowerCase()
      filtered = filtered.filter(a => {
        if (a.practitionerId && a.practitionerId === practitioner.id) return true
        const aPracName = (a.practitionerName || '').replace(/dr\.?\s*/i, '').trim().toLowerCase()
        if (pracCleanName && aPracName && (aPracName.includes(pracCleanName) || pracCleanName.includes(aPracName))) return true
        if (userCleanName && aPracName && (aPracName.includes(userCleanName) || userCleanName.includes(aPracName))) return true
        return false
      })
    } else if (practitionerId) {
      filtered = filtered.filter(a =>
        a.practitionerId === practitionerId ||
        (a.practitionerName || '').toLowerCase().includes(practitionerId.toLowerCase())
      )
    }

    if (status && status !== 'all') {
      filtered = filtered.filter(a => (a.status || '').toLowerCase() === status.toLowerCase())
    }
    if (date) {
      filtered = filtered.filter(a => a.date === date)
    }
    if (patientId) {
      filtered = filtered.filter(a => a.patientId === patientId || (a.patientName || '').toLowerCase().includes(patientId.toLowerCase()))
    }
    if (search && search.trim()) {
      const q = search.toLowerCase()
      filtered = filtered.filter(a =>
        (a.patientName || '').toLowerCase().includes(q) ||
        (a.practitionerName || '').toLowerCase().includes(q) ||
        (a.appointmentType || '').toLowerCase().includes(q) ||
        (a.displayId || '').toLowerCase().includes(q) ||
        (a.notes || '').toLowerCase().includes(q)
      )
    }

    res.json({ success: true, data: filtered })
  } catch (err) {
    next(err)
  }
}

const createAppointment = async (req, res, next) => {
  try {
    const {
      patientId, patientName, practitionerId, practitionerName,
      appointmentType, serviceName, date, time, startTime, endTime, duration, notes, location, room,
      repeat, diagnosis, bodyPart, ndisLineItem, invoiceStatus, fundingScheme, travel, travelDetails,
      branchId, branchName, fee, isPaid, status
    } = req.body

    const userClinicId = await getClinicIdFromReq(req)
    const practitioner = await getPractitionerFromReq(req)

    let finalPracId = practitionerId || practitioner?.id || null
    let finalPracName = practitionerName || practitioner?.name || req.user?.name || 'Practitioner'

    const apptDate = date || new Date().toISOString().split('T')[0]
    const apptStartTime = startTime || time || '09:00'

    if (finalPracId) {
      const conflict = await prisma.appointment.findFirst({
        where: {
          practitionerId: finalPracId,
          date: apptDate,
          startTime: apptStartTime,
          ...(userClinicId ? { clinicId: userClinicId } : {}),
          status: { notIn: ['Cancelled', 'cancelled', 'No Show'] }
        }
      })
      if (conflict) {
        return res.status(409).json({
          success: false,
          message: `Scheduling conflict: ${finalPracName} already has an appointment at ${apptStartTime} on ${apptDate}`
        })
      }
    }

    const count = await prisma.appointment.count().catch(() => 0)
    const displayId = `APT-${String(count + 1).padStart(6, '0')}`

    const parsedTravel = travelDetails
      ? (typeof travelDetails === 'object' ? travelDetails : (typeof travelDetails === 'string' ? JSON.parse(travelDetails) : null))
      : (travel ? (typeof travel === 'object' ? travel : (typeof travel === 'string' ? JSON.parse(travel) : null)) : null)

    const appt = await prisma.appointment.create({
      data: {
        displayId,
        clinicId: userClinicId || null,
        patientId: patientId || null,
        patientName: patientName || 'Unknown Patient',
        practitionerId: finalPracId || null,
        practitionerName: finalPracName,
        serviceName: serviceName || appointmentType || 'Consultation',
        branchId: branchId || null,
        branchName: branchName || null,
        date: apptDate,
        startTime: apptStartTime,
        endTime: endTime || '10:00',
        status: status || 'Scheduled',
        location: location || 'Clinic',
        room: room || 'Room A',
        notes: notes || '',
        fee: parseFloat(fee) || 0.0,
        isPaid: Boolean(isPaid),
        travelDetails: parsedTravel
      }
    })

    if (patientId) {
      const targetPatient = await prisma.patient.findUnique({ where: { id: patientId } }).catch(() => null)
      if (targetPatient?.userId) {
        await createClinicNotification({
          clinicId: userClinicId || targetPatient.clinicId || null,
          userId: targetPatient.userId,
          target: 'PATIENT',
          title: 'New Appointment Scheduled',
          message: `${appt.serviceName} scheduled with ${finalPracName} on ${apptDate} at ${apptStartTime}.`,
          type: 'info'
        })
      }
    }

    res.json({ success: true, data: appt })
  } catch (err) {
    next(err)
  }
}

const updateAppointment = async (req, res, next) => {
  try {
    const { id } = req.params
    const userClinicId = await getClinicIdFromReq(req)
    const existingAppt = await prisma.appointment.findUnique({ where: { id } })
    if (!existingAppt) {
      return res.status(404).json({ success: false, message: 'Appointment not found' })
    }
    const denied = checkRecordClinicAccess(existingAppt.clinicId, req.user?.role, userClinicId, 'appointment')
    if (denied) return res.status(denied.status).json({ success: false, message: denied.message })

    const {
      patientId, patientName, practitionerId, practitionerName,
      appointmentType, serviceName, date, time, startTime, endTime, notes, location, room,
      branchId, branchName, fee, isPaid, travel, travelDetails, status
    } = req.body

    const updateData = {}
    const pracScope = userClinicId ? { clinicId: userClinicId } : {}
    if (patientId !== undefined) updateData.patientId = patientId
    if (patientName !== undefined) updateData.patientName = patientName
    if (practitionerId !== undefined) {
      if (practitionerId) {
        const foundPrac = await prisma.practitioner.findFirst({ where: { id: practitionerId, ...pracScope } }).catch(() => null)
        if (foundPrac) {
          updateData.practitionerId = foundPrac.id
          updateData.practitionerName = foundPrac.name
        } else {
          const foundByName = await prisma.practitioner.findFirst({
            where: { ...pracScope, name: { contains: practitionerName || practitionerId } }
          }).catch(() => null)
          if (foundByName) {
            updateData.practitionerId = foundByName.id
            updateData.practitionerName = foundByName.name
          } else {
            updateData.practitionerId = null
            if (practitionerName) updateData.practitionerName = practitionerName
          }
        }
      } else {
        updateData.practitionerId = null
        if (practitionerName) updateData.practitionerName = practitionerName
      }
    } else if (practitionerName !== undefined && practitionerName) {
      updateData.practitionerName = practitionerName
      const foundByName = await prisma.practitioner.findFirst({
        where: { ...pracScope, name: { contains: practitionerName } }
      }).catch(() => null)
      if (foundByName) {
        updateData.practitionerId = foundByName.id
      }
    }
    if (serviceName !== undefined || appointmentType !== undefined) updateData.serviceName = serviceName || appointmentType
    if (branchId !== undefined) updateData.branchId = branchId
    if (branchName !== undefined) updateData.branchName = branchName
    if (date !== undefined) updateData.date = date
    if (startTime !== undefined || time !== undefined) updateData.startTime = startTime || time
    if (endTime !== undefined) updateData.endTime = endTime
    if (status !== undefined) updateData.status = status
    if (location !== undefined) updateData.location = location
    if (room !== undefined) updateData.room = room
    if (notes !== undefined) updateData.notes = notes
    if (fee !== undefined) updateData.fee = parseFloat(fee) || 0.0
    if (isPaid !== undefined) updateData.isPaid = Boolean(isPaid)

    if (travelDetails !== undefined || travel !== undefined) {
      const t = travelDetails || travel
      updateData.travelDetails = t ? (typeof t === 'object' ? t : (typeof t === 'string' ? JSON.parse(t) : null)) : null
    }

    const appt = await prisma.appointment.update({
      where: { id },
      data: updateData
    })
    res.json({ success: true, data: appt })
  } catch (err) {
    next(err)
  }
}

const deleteAppointment = async (req, res, next) => {
  try {
    const { id } = req.params
    const userClinicId = await getClinicIdFromReq(req)
    const existing = await prisma.appointment.findUnique({ where: { id } })
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Appointment not found' })
    }
    const denied = checkRecordClinicAccess(existing.clinicId, req.user?.role, userClinicId, 'appointment')
    if (denied) return res.status(denied.status).json({ success: false, message: denied.message })

    await prisma.appointment.delete({ where: { id } })
    res.json({ success: true, message: 'Appointment deleted successfully from live database' })
  } catch (err) {
    next(err)
  }
}

// Practitioners List for dropdowns (strictly tenant-scoped)
const getPractitioners = async (req, res, next) => {
  try {
    const userClinicId = await getClinicIdFromReq(req)
    const whereClause = (req.user?.role === 'SUPER_ADMIN' && !userClinicId)
      ? {}
      : (userClinicId ? { clinicId: userClinicId } : { clinicId: '__NO_CLINIC__' })

    const practitioners = await prisma.practitioner.findMany({
      where: whereClause,
      orderBy: { createdAt: 'desc' }
    })

    res.json({ success: true, data: practitioners })
  } catch (err) {
    next(err)
  }
}

// Waitlist
const getWaitlist = async (req, res, next) => {
  try {
    let clinicId = req.user?.clinicId
    if (!clinicId && req.user?.id) {
      const practitioner = await prisma.practitioner.findFirst({
        where: { OR: [{ userId: req.user.id }, { email: req.user.email }] }
      }).catch(() => null)
      if (practitioner && practitioner.clinicId) clinicId = practitioner.clinicId
    }

    if (!clinicId) {
      return res.json({ success: true, data: [] })
    }

    const waitlist = await prisma.waitlist.findMany({
      where: { clinicId },
      orderBy: { createdAt: 'desc' }
    })
    res.json({ success: true, data: waitlist })
  } catch (err) {
    next(err)
  }
}

const addToWaitlist = async (req, res, next) => {
  try {
    let clinicId = req.user?.clinicId
    if (!clinicId && req.user?.id) {
      const practitioner = await prisma.practitioner.findFirst({
        where: { OR: [{ userId: req.user.id }, { email: req.user.email }] }
      }).catch(() => null)
      if (practitioner && practitioner.clinicId) clinicId = practitioner.clinicId
    }

    const entryData = {
      ...req.body,
      clinicId: clinicId || req.body.clinicId || null
    }

    const entry = await prisma.waitlist.create({ data: entryData })
    res.json({ success: true, data: entry })
  } catch (err) {
    next(err)
  }
}

const updateWaitlistStatus = async (req, res, next) => {
  try {
    const { id } = req.params
    const userClinicId = await getClinicIdFromReq(req)
    const existing = await prisma.waitlist.findUnique({ where: { id } })
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Waitlist entry not found' })
    }
    const denied = checkRecordClinicAccess(existing.clinicId, req.user?.role, userClinicId, 'waitlist entry')
    if (denied) return res.status(denied.status).json({ success: false, message: denied.message })

    const { status } = req.body
    const entry = await prisma.waitlist.update({ where: { id }, data: { status } })
    res.json({ success: true, data: entry })
  } catch (err) {
    next(err)
  }
}

const removeFromWaitlist = async (req, res, next) => {
  try {
    const { id } = req.params
    const userClinicId = await getClinicIdFromReq(req)
    const existing = await prisma.waitlist.findUnique({ where: { id } })
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Waitlist entry not found' })
    }
    const denied = checkRecordClinicAccess(existing.clinicId, req.user?.role, userClinicId, 'waitlist entry')
    if (denied) return res.status(denied.status).json({ success: false, message: denied.message })

    await prisma.waitlist.delete({ where: { id } })
    res.json({ success: true, message: 'Waitlist item removed' })
  } catch (err) {
    next(err)
  }
}

// Format patient record by unpacking notes JSON and mapping schema field names
const formatPatientData = (p) => {
  if (!p) return null
  let extra = {}
  if (p.notes) {
    try {
      extra = typeof p.notes === 'string' ? JSON.parse(p.notes) : p.notes
    } catch (_) {
      extra = { notes: p.notes }
    }
  }
  const extraObj = (typeof extra === 'object' && extra !== null && !Array.isArray(extra)) ? extra : {}

  return {
    ...p,
    ...extraObj,
    name: p.fullName || extraObj.name || p.name || 'Unnamed Client',
    fullName: p.fullName || extraObj.name || p.name || 'Unnamed Client',
    suburb: p.city || extraObj.suburb || '',
    city: p.city || extraObj.suburb || '',
    medicareCard: p.medicareNumber || extraObj.medicareCard || '',
    medicareNumber: p.medicareNumber || extraObj.medicareCard || '',
    privateHealthMemberNo: p.phiMemberNum || extraObj.privateHealthMemberNo || '',
    phiMemberNum: p.phiMemberNum || extraObj.privateHealthMemberNo || '',
    emergencyContactRelation: p.emergencyRelation || extraObj.emergencyContactRelation || '',
    emergencyRelation: p.emergencyRelation || extraObj.emergencyContactRelation || '',
    ndisNo: p.ndisNumber || extraObj.ndisNo || '',
    ndisNumber: p.ndisNumber || extraObj.ndisNo || '',
  }
}

// Patients
const getPatients = async (req, res, next) => {
  try {
    let clinicId = req.user?.clinicId
    const practitioner = await getPractitionerFromReq(req)
    if (!clinicId && practitioner?.clinicId) {
      clinicId = practitioner.clinicId
    }
    if (!clinicId && req.user?.id) {
      clinicId = await getClinicIdFromReq(req)
    }

    // Strict multi-tenant safety: if no clinicId is found, return empty array (prevent cross-tenant query)
    if (!clinicId) {
      return res.json({ success: true, data: [] })
    }

    const whereClause = { clinicId }
    let patients = await prisma.patient.findMany({
      where: whereClause,
      include: { user: { select: { id: true, role: true, profileData: true } } },
      orderBy: { createdAt: 'desc' }
    })

    // Exclude staff/admin accounts mistakenly linked to patient table (preserve valid patients with userId === null)
    patients = patients.filter(p => !p.user || p.user.role === 'PATIENT')

    // Restrict to practitioner's assigned patients when relationships exist
    if (practitioner) {
      const pracCleanName = (practitioner.name || '').replace(/dr\.?\s*/i, '').trim().toLowerCase()
      const userCleanName = (req.user?.name || '').replace(/dr\.?\s*/i, '').trim().toLowerCase()

      const pracAppts = await prisma.appointment.findMany({
        where: {
          OR: [
            { practitionerId: practitioner.id },
            ...(pracCleanName ? [{ practitionerName: { contains: pracCleanName } }] : []),
            ...(userCleanName ? [{ practitionerName: { contains: userCleanName } }] : [])
          ]
        },
        select: { patientId: true, patientName: true }
      }).catch(() => [])

      const pracDocs = await prisma.document.findMany({
        where: {
          OR: [
            { practitionerId: practitioner.id },
            ...(pracCleanName ? [{ uploadBy: { contains: pracCleanName } }] : [])
          ]
        },
        select: { patientId: true, patientName: true }
      }).catch(() => [])

      const assignedPatientIds = new Set(
        [...pracAppts.map(a => a.patientId), ...pracDocs.map(d => d.patientId)].filter(Boolean)
      )
      const assignedPatientNames = new Set(
        [...pracAppts.map(a => a.patientName), ...pracDocs.map(d => d.patientName)]
          .filter(Boolean)
          .map(n => n.toLowerCase().trim())
      )

      if (assignedPatientIds.size > 0 || assignedPatientNames.size > 0) {
        patients = patients.filter(p => {
          if (assignedPatientIds.has(p.id)) return true
          const pName = (p.fullName || p.name || '').toLowerCase().trim()
          if (pName && assignedPatientNames.has(pName)) return true
          if (p.notes) {
            try {
              const extra = typeof p.notes === 'string' ? JSON.parse(p.notes) : p.notes
              if (extra.practitionerId === practitioner.id) return true
              if (extra.assignedPractitionerId === practitioner.id) return true
              const extraPrac = (extra.practitionerName || extra.assignedPractitioner || '').toLowerCase()
              if (pracCleanName && extraPrac.includes(pracCleanName)) return true
            } catch (_) {}
          }
          return false
        })
      }
    }

    const mapped = patients.map(p => formatPatientData(p))
    res.json({ success: true, data: mapped })
  } catch (err) {
    next(err)
  }
}

const getPatientById = async (req, res, next) => {
  try {
    const { id } = req.params
    const userClinicId = await getClinicIdFromReq(req)
    const userRole = req.user?.role
    const patient = await prisma.patient.findUnique({
      where: { id },
      include: { user: { select: { id: true, role: true, profileData: true } } }
    })
    if (!patient) {
      return res.status(404).json({ success: false, message: 'Patient not found' })
    }
    if (!(userRole === 'SUPER_ADMIN' && !userClinicId) && userClinicId && patient.clinicId && patient.clinicId !== userClinicId) {
      return res.status(403).json({ success: false, message: 'Forbidden: patient belongs to another clinic' })
    }
    res.json({ success: true, data: formatPatientData(patient) })
  } catch (err) {
    next(err)
  }
}

const createPatient = async (req, res, next) => {
  try {
    const resolvedClinicId = await getClinicIdFromReq(req)
    const clinicId = (req.user?.role === 'SUPER_ADMIN' && req.body.clinicId) ? req.body.clinicId : resolvedClinicId
    if (!clinicId) {
      return res.status(403).json({ success: false, message: 'No active clinic bound to create patient' })
    }

    const {
      fullName, name, email, password, phone, dob, gender, address, suburb, city, state, postcode,
      emergencyContactName, emergencyContactPhone, emergencyContactRelation, emergencyRelation,
      gpName, gpClinic, gpPhone, medicareCard, medicareNumber, medicareRef, medicareExpiry,
      ndisNo, ndisNumber, privateHealthFund, privateHealthMemberNo, phiMemberNum,
      alerts, tags, diagnosis, status, notes, ...otherFields
    } = req.body

    const cleanData = {
      clinicId,
      fullName: fullName || name || 'New Client',
      email: email || null,
      phone: phone || null,
      dob: dob || null,
      gender: gender || 'Other',
      address: address || null,
      city: city || suburb || null,
      state: state || null,
      postcode: postcode || null,
      emergencyContactName: emergencyContactName || null,
      emergencyContactPhone: emergencyContactPhone || null,
      emergencyRelation: emergencyRelation || emergencyContactRelation || null,
      gpName: gpName || null,
      gpClinic: gpClinic || null,
      gpPhone: gpPhone || null,
      medicareNumber: medicareNumber || medicareCard || null,
      medicareRef: medicareRef || null,
      medicareExpiry: medicareExpiry || null,
      ndisNumber: ndisNumber || ndisNo || null,
      privateHealthFund: privateHealthFund || null,
      phiMemberNum: phiMemberNum || privateHealthMemberNo || null,
      status: status || 'active',
      tags: tags || [],
      diagnosis: diagnosis || null,
      alerts: alerts ? (typeof alerts === 'string' ? alerts : (Array.isArray(alerts) ? alerts.join(', ') : JSON.stringify(alerts))) : null,
      notes: JSON.stringify(otherFields)
    }

    const patient = await prisma.patient.create({ data: cleanData })
    res.json({ success: true, data: formatPatientData(patient) })
  } catch (err) {
    next(err)
  }
}

const updatePatient = async (req, res, next) => {
  try {
    const { id } = req.params
    const userClinicId = await getClinicIdFromReq(req)
    const userRole = req.user?.role
    const existing = await prisma.patient.findUnique({ where: { id } })
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Patient not found' })
    }
    if (!(userRole === 'SUPER_ADMIN' && !userClinicId) && userClinicId && existing.clinicId && existing.clinicId !== userClinicId) {
      return res.status(403).json({ success: false, message: 'Forbidden: patient belongs to another clinic' })
    }

    let existingExtra = {}
    if (existing.notes) {
      try {
        existingExtra = typeof existing.notes === 'string' ? JSON.parse(existing.notes) : existing.notes
      } catch (_) {
        existingExtra = { customNotes: existing.notes }
      }
    }

    const {
      fullName, name, email, password, phone, dob, gender, address, suburb, city, state, postcode,
      emergencyContactName, emergencyContactPhone, emergencyContactRelation, emergencyRelation,
      gpName, gpClinic, gpPhone, medicareCard, medicareNumber, medicareRef, medicareExpiry,
      ndisNo, ndisNumber, privateHealthFund, privateHealthMemberNo, phiMemberNum,
      alerts, tags, diagnosis, status, notes, ...otherFields
    } = req.body

    const cleanData = {}
    if (fullName !== undefined || name !== undefined) cleanData.fullName = fullName || name || existing.fullName
    if (email !== undefined) cleanData.email = email || null
    if (phone !== undefined) cleanData.phone = phone || null
    if (dob !== undefined) cleanData.dob = dob || null
    if (gender !== undefined) cleanData.gender = gender || null
    if (address !== undefined) cleanData.address = address || null
    if (city !== undefined || suburb !== undefined) cleanData.city = city || suburb || null
    if (state !== undefined) cleanData.state = state || null
    if (postcode !== undefined) cleanData.postcode = postcode || null
    if (emergencyContactName !== undefined) cleanData.emergencyContactName = emergencyContactName || null
    if (emergencyContactPhone !== undefined) cleanData.emergencyContactPhone = emergencyContactPhone || null
    if (emergencyRelation !== undefined || emergencyContactRelation !== undefined) {
      cleanData.emergencyRelation = emergencyRelation || emergencyContactRelation || null
    }
    if (gpName !== undefined) cleanData.gpName = gpName || null
    if (gpClinic !== undefined) cleanData.gpClinic = gpClinic || null
    if (gpPhone !== undefined) cleanData.gpPhone = gpPhone || null
    if (medicareNumber !== undefined || medicareCard !== undefined) {
      cleanData.medicareNumber = medicareNumber || medicareCard || null
    }
    if (medicareRef !== undefined) cleanData.medicareRef = medicareRef || null
    if (medicareExpiry !== undefined) cleanData.medicareExpiry = medicareExpiry || null
    if (ndisNumber !== undefined || ndisNo !== undefined) {
      cleanData.ndisNumber = ndisNumber || ndisNo || null
    }
    if (privateHealthFund !== undefined) cleanData.privateHealthFund = privateHealthFund || null
    if (phiMemberNum !== undefined || privateHealthMemberNo !== undefined) {
      cleanData.phiMemberNum = phiMemberNum || privateHealthMemberNo || null
    }
    if (alerts !== undefined) {
      cleanData.alerts = typeof alerts === 'string' ? alerts : (Array.isArray(alerts) ? alerts.join(', ') : JSON.stringify(alerts))
    }
    if (tags !== undefined) cleanData.tags = tags
    if (diagnosis !== undefined) cleanData.diagnosis = diagnosis
    if (status !== undefined) cleanData.status = status

    // Store extended fields in notes JSON
    const mergedExtra = {
      ...(typeof existingExtra === 'object' && existingExtra !== null && !Array.isArray(existingExtra) ? existingExtra : {}),
      ...otherFields,
      ...(notes && typeof notes === 'string' && !notes.startsWith('{') ? { customNotes: notes } : {})
    }
    cleanData.notes = JSON.stringify(mergedExtra)

    // Also update associated user account if exists
    if (existing.userId) {
      try {
        const userUpdate = {}
        if (cleanData.fullName) userUpdate.name = cleanData.fullName
        if (cleanData.email) userUpdate.email = cleanData.email.toLowerCase().trim()
        if (cleanData.phone) userUpdate.phone = cleanData.phone
        if (password && String(password).trim().length > 0) {
          const bcrypt = require('bcryptjs')
          userUpdate.passwordHash = await bcrypt.hash(String(password).trim(), 10)
        }
        userUpdate.profileData = mergedExtra
        await prisma.user.update({
          where: { id: existing.userId },
          data: userUpdate
        }).catch(() => null)
      } catch (userErr) {
        console.warn('Notice updating linked user:', userErr.message)
      }
    }

    const updated = await prisma.patient.update({
      where: { id },
      data: cleanData
    })

    res.json({ success: true, data: formatPatientData(updated) })
  } catch (err) {
    console.error('Error updating patient:', err)
    next(err)
  }
}

// Payments Management
const getPayments = async (req, res, next) => {
  try {
    const { search } = req.query
    const clinicId = await getClinicIdFromReq(req)
    const practitioner = await getPractitionerFromReq(req)
    const practitionerId = practitioner?.id || null

    if (!clinicId && req.user?.role !== 'SUPER_ADMIN') {
      return res.json({ success: true, data: [] })
    }

    let payments = await prisma.payment.findMany({
      where: clinicId ? { clinicId } : {},
      orderBy: { createdAt: 'desc' }
    })



    // Filter payments strictly for logged-in practitioner
    if (practitionerId) {
      const practitionerAppts = await prisma.appointment.findMany({
        where: { OR: [{ practitionerId }, { practitionerName: req.user?.name }] },
        select: { patientId: true, patientName: true }
      }).catch(() => [])

      const allowedPatientIds = new Set(practitionerAppts.map(a => a.patientId).filter(Boolean))
      const allowedPatientNames = new Set(practitionerAppts.map(a => (a.patientName || '').toLowerCase().trim()).filter(Boolean))

      payments = payments.filter(p => {
        // Direct match on practitioner ID
        if (p.practitionerId && p.practitionerId === practitionerId) return true
        // Match on practitioner's patient ID or name
        if (p.patientId && allowedPatientIds.has(p.patientId)) return true
        const cName = (p.clientName || '').toLowerCase().trim()
        if (cName && allowedPatientNames.has(cName)) return true
        // If payment belongs explicitly to another practitioner, hide it from this practitioner
        if (p.practitionerId && p.practitionerId !== practitionerId) return false
        // Allow unassigned payments if client matches practitioner appointment
        return !p.practitionerId && (allowedPatientIds.size === 0 || allowedPatientIds.has(p.patientId))
      })
    }

    if (search && search.trim()) {
      const q = search.toLowerCase()
      payments = payments.filter(p =>
        (p.clientName || '').toLowerCase().includes(q) ||
        (p.receiptNumber || '').toLowerCase().includes(q) ||
        (p.invoiceReference || '').toLowerCase().includes(q)
      )
    }

    res.json({ success: true, data: payments })
  } catch (err) {
    next(err)
  }
}

// Canonical semantic hash for payment creation idempotency
const computeCanonicalPaymentHash = (data, clinicId) => {
  const normalized = {
    clinicId: String(clinicId || '').trim(),
    clientName: (data.clientName || data.from || '').trim().toLowerCase(),
    patientId: data.patientId ? String(data.patientId).trim() : null,
    amount: Number(parseFloat(data.amount) || 0).toFixed(2),
    paymentDate: String(data.paymentDate || data.date || '').trim(),
    paymentMethod: (data.paymentMethod || 'Stripe / Credit Card').trim().toLowerCase(),
    invoiceReference: (data.invoiceReference || '').trim().toUpperCase()
  }

  return crypto
    .createHash('sha256')
    .update(JSON.stringify(normalized))
    .digest('hex')
}

const createPayment = async (req, res, next) => {
  try {
    const { from, clientName, amount, date, paymentDate, paymentMethod, invoiceReference, patientId, practitionerId, transactionReference } = req.body || {}

    const idempotencyKey = req.headers?.['x-idempotency-key'] || req.body?.idempotencyKey || null

    let clinicId = req.user?.clinicId
    let finalPracId = practitionerId || null
    if (req.user?.id) {
      const practitioner = await prisma.practitioner.findFirst({
        where: { OR: [{ userId: req.user.id }, { email: req.user.email }] }
      }).catch(() => null)
      if (practitioner) {
        if (!clinicId && practitioner.clinicId) clinicId = practitioner.clinicId
        if (!finalPracId) finalPracId = practitioner.id
      }
    }

    if (idempotencyKey && !clinicId) {
      return res.status(403).json({
        success: false,
        error: 'Tenant context required for idempotent payment creation'
      })
    }

    const payAmt = parseFloat(amount)
    if (isNaN(payAmt) || payAmt <= 0) {
      return res.status(400).json({
        success: false,
        error: 'Payment amount must be greater than 0'
      })
    }

    const finalClientName = from || clientName || 'Client'
    const finalDate = paymentDate || date || new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })
    const finalMethod = paymentMethod || 'Stripe / Credit Card'
    const finalInvoiceRef = invoiceReference ? String(invoiceReference).trim() : null

    const payloadForHash = {
      from,
      clientName: finalClientName,
      patientId: patientId || null,
      amount: payAmt,
      date: finalDate,
      paymentDate: finalDate,
      paymentMethod: finalMethod,
      invoiceReference: finalInvoiceRef
    }

    const currentRequestHash = computeCanonicalPaymentHash(payloadForHash, clinicId)

    // Pre-flight idempotency check
    if (idempotencyKey && prisma.paymentIdempotency) {
      try {
        const existingRecord = await prisma.paymentIdempotency.findUnique({
          where: {
            clinic_payment_idempotency_key_idx: { clinicId, idempotencyKey }
          },
          include: { payment: true }
        })

        if (existingRecord?.payment) {
          if (existingRecord.requestHash !== currentRequestHash) {
            return res.status(409).json({
              success: false,
              error: 'Idempotency key was previously used with different payment parameters. Please generate a new key for a different payment.'
            })
          }
          return res.status(200).json({
            success: true,
            data: existingRecord.payment,
            idempotentReplay: true
          })
        }
      } catch (checkErr) {
        console.warn('Payment idempotency pre-check notice:', checkErr.message)
      }
    }

    let attempts = 0
    const maxAttempts = 5
    let paymentResult = null

    while (attempts < maxAttempts) {
      attempts++

      const randNum = Math.floor(1000 + Math.random() * 9000)
      const receiptNumber = `RCPT-${Date.now().toString().slice(-4)}${randNum}`
      const generatedTxId = transactionReference || `tx_${receiptNumber.toLowerCase()}_892`
      const resolvedInvoiceRef = finalInvoiceRef || `INV-${receiptNumber.replace('RCPT-', '')}`

      try {
        paymentResult = await prisma.$transaction(async (tx) => {
          if (finalInvoiceRef) {
            // Pessimistic row locking on target invoice to prevent concurrent overpayment race conditions
            const lockedInvs = await tx.$queryRawUnsafe(
              'SELECT id, clinicId, amount, due, status FROM invoices WHERE id = ? OR displayId = ? OR invoiceNumber = ? LIMIT 1 FOR UPDATE',
              finalInvoiceRef, finalInvoiceRef, finalInvoiceRef
            )
            const matchedInv = lockedInvs && lockedInvs.length > 0 ? lockedInvs[0] : null

            if (matchedInv) {
              if (matchedInv.clinicId && clinicId && matchedInv.clinicId !== clinicId) {
                const err = new Error('Invoice does not belong to the active clinic tenant')
                err.statusCode = 403
                throw err
              }

              const curDue = matchedInv.due !== undefined && matchedInv.due !== null
                ? parseFloat(matchedInv.due)
                : (parseFloat(matchedInv.amount) || 0.0)

              if (curDue <= 0.001) {
                const err = new Error('Invoice has already been fully paid (Balance Due is $0.00)')
                err.statusCode = 400
                throw err
              }

              if (payAmt > curDue + 0.001) {
                const err = new Error(`Payment amount ($${payAmt.toFixed(2)}) exceeds invoice balance due of $${curDue.toFixed(2)}`)
                err.statusCode = 400
                throw err
              }

              const newDue = parseFloat(Math.max(0, curDue - payAmt).toFixed(2))
              const totalInvAmount = parseFloat(matchedInv.amount) || 0.0
              const newStatus = newDue === 0.0 ? 'Paid' : (newDue < totalInvAmount ? 'Partially Paid' : matchedInv.status)

              await tx.invoice.update({
                where: { id: matchedInv.id },
                data: {
                  due: newDue,
                  status: newStatus
                }
              })
            }
          }

          const createdPayment = await tx.payment.create({
            data: {
              receiptNumber,
              clinicId: clinicId || null,
              practitionerId: finalPracId || null,
              clientName: finalClientName,
              amount: payAmt,
              paymentDate: finalDate,
              paymentMethod: finalMethod,
              invoiceReference: resolvedInvoiceRef,
              status: 'Successful (Paid)',
              transactionId: generatedTxId,
              patientId: patientId || null
            }
          })

          if (idempotencyKey && tx.paymentIdempotency) {
            await tx.paymentIdempotency.create({
              data: {
                clinicId,
                idempotencyKey,
                requestHash: currentRequestHash,
                paymentId: createdPayment.id
              }
            })
          }

          return createdPayment
        })

        break
      } catch (err) {
        if (err.statusCode) {
          return res.status(err.statusCode).json({
            success: false,
            error: err.message
          })
        }

        if (err.code === 'P2002') {
          const target = Array.isArray(err.meta?.target) ? err.meta.target.join(',') : String(err.meta?.target || '')
          const isReceiptCollision = target.includes('receiptNumber') || target.includes('payments_receiptNumber_key')

          if (isReceiptCollision) {
            await new Promise(r => setTimeout(r, 15 + Math.random() * 35))
            continue
          }

          if (idempotencyKey && prisma.paymentIdempotency) {
            const raceWinner = await prisma.paymentIdempotency.findUnique({
              where: {
                clinic_payment_idempotency_key_idx: { clinicId, idempotencyKey }
              },
              include: { payment: true }
            }).catch(() => null)

            if (raceWinner?.payment) {
              if (raceWinner.requestHash !== currentRequestHash) {
                return res.status(409).json({
                  success: false,
                  error: 'Idempotency key was previously used with different payment parameters. Please generate a new key for a different payment.'
                })
              }
              return res.status(200).json({
                success: true,
                data: raceWinner.payment,
                idempotentReplay: true
              })
            }
          }
        }

        throw err
      }
    }

    if (!paymentResult) {
      return res.status(500).json({
        success: false,
        error: 'Unable to process payment after maximum retry attempts. Please retry.'
      })
    }

    res.status(200).json({ success: true, data: paymentResult })
  } catch (err) {
    next(err)
  }
}


const updatePayment = async (req, res, next) => {
  try {
    const { id } = req.params
    const userClinicId = await getClinicIdFromReq(req)
    const existing = await prisma.payment.findUnique({ where: { id } })
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Payment entry not found' })
    }
    const denied = checkRecordClinicAccess(existing.clinicId, req.user?.role, userClinicId, 'payment')
    if (denied) return res.status(denied.status).json({ success: false, message: denied.message })

    const updateData = { ...req.body }
    delete updateData.id
    delete updateData.clinicId
    delete updateData.createdAt

    if (updateData.amount !== undefined) updateData.amount = parseFloat(updateData.amount)

    const payment = await prisma.payment.update({
      where: { id },
      data: updateData
    })
    res.json({ success: true, data: payment })
  } catch (err) {
    next(err)
  }
}

const deletePayment = async (req, res, next) => {
  try {
    const { id } = req.params
    const userClinicId = await getClinicIdFromReq(req)
    const existing = await prisma.payment.findUnique({ where: { id } })
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Payment entry not found' })
    }
    const denied = checkRecordClinicAccess(existing.clinicId, req.user?.role, userClinicId, 'payment')
    if (denied) return res.status(denied.status).json({ success: false, message: denied.message })

    await prisma.payment.delete({ where: { id } })
    res.json({ success: true, message: 'Payment entry deleted successfully from live database' })
  } catch (err) {
    next(err)
  }
}

const getProfile = async (req, res, next) => {
  try {
    const userId = req.user?.id
    const userEmail = req.user?.email
    const user = userId ? await prisma.user.findUnique({ where: { id: userId } }).catch(() => null) : null
    const effectiveEmail = user?.email || userEmail
    const effectiveName = user?.name || req.user?.name || 'Dr. Practitioner'

    let practitioner = await prisma.practitioner.findFirst({
      where: {
        OR: [
          ...(userId ? [{ userId }] : []),
          ...(effectiveEmail ? [{ email: effectiveEmail }] : [])
        ]
      }
    }).catch(() => null)

    if (!practitioner && effectiveEmail) {
      practitioner = await prisma.practitioner.create({
        data: {
          userId: userId || null,
          name: effectiveName,
          specialty: 'Physiotherapist',
          email: effectiveEmail,
          phone: user?.phone || req.user?.phone || '+61 400 000 000',
          status: 'Active',
          color: '#8C4BFF',
          consultationFee: 150.0,
          joinDate: new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }),
          assignedBranches: ['Melbourne Clinic'],
          qualifications: ['BPhty (Hons)', 'AHPRA Registered'],
          bio: 'Registered Healthcare Specialist'
        }
      }).catch(() => null)
    }

    const displayName = practitioner?.name || effectiveName
    const nameParts = displayName.trim().split(' ')
    const firstName = nameParts[0] || 'Dr.'
    const lastName = nameParts.slice(1).join(' ') || ''

    res.json({
      success: true,
      data: {
        id: practitioner?.id,
        userId: user?.id || userId,
        title: 'Dr',
        firstName,
        lastName,
        gender: practitioner?.profileData?.gender || 'Male',
        email: effectiveEmail,
        phone: practitioner?.phone || user?.phone || '+61 400 000 000',
        dob: '1990-08-15',
        profTitle: practitioner?.specialty || 'Physiotherapist',
        locations: practitioner?.assignedBranches || ['Melbourne Clinic'],
        services: [
          'Physiotherapy Subsequent Session',
          'Initial Assessment Session'
        ],
        signature: displayName,
        providerNumbers: [
          { id: 1, type: 'AHPRA', num: 'PHY000278016', loc: 'Melbourne Clinic' }
        ],
        avatarUrl: user?.avatarUrl || null,
        profileData: user?.profileData || {}
      }
    })
  } catch (err) {
    next(err)
  }
}

const updateProfile = async (req, res, next) => {
  try {
    const userId = req.user?.id
    const userEmail = req.user?.email
    const bcrypt = require('bcryptjs')

    const {
      title, firstName, lastName, name, gender, email, phone, mobile, dob,
      profTitle, locations, services, signature, providerNumbers,
      currentPassword, newPassword, avatarUrl
    } = req.body

    const updateName = name || (firstName && lastName ? `${firstName} ${lastName}` : firstName || lastName)

    let user = null
    if (userId) {
      user = await prisma.user.findUnique({ where: { id: userId } }).catch(() => null)
    } else if (userEmail) {
      user = await prisma.user.findUnique({ where: { email: userEmail } }).catch(() => null)
    }

    if (newPassword && user && user.passwordHash) {
      if (currentPassword) {
        const isMatch = await bcrypt.compare(currentPassword, user.passwordHash)
        if (!isMatch) {
          return res.status(400).json({ success: false, message: 'Current password does not match' })
        }
      }
      const salt = await bcrypt.genSalt(10)
      const newPasswordHash = await bcrypt.hash(newPassword, salt)
      await prisma.user.update({
        where: { id: user.id },
        data: { passwordHash: newPasswordHash }
      }).catch(() => null)
    }

    if (user && (updateName || email || phone || mobile || avatarUrl !== undefined)) {
      user = await prisma.user.update({
        where: { id: user.id },
        data: {
          ...(updateName && { name: updateName }),
          ...(email && { email }),
          ...((phone || mobile) && { phone: phone || mobile }),
          ...(avatarUrl !== undefined && { avatarUrl: avatarUrl || null })
        }
      }).catch(() => user)
    }

    let practitioner = await prisma.practitioner.findFirst({
      where: {
        OR: [
          ...(userId ? [{ userId }] : []),
          ...(userEmail ? [{ email: userEmail }] : [])
        ]
      }
    }).catch(() => null)

    if (practitioner) {
      practitioner = await prisma.practitioner.update({
        where: { id: practitioner.id },
        data: {
          ...(updateName && { name: updateName }),
          ...(profTitle && { specialty: profTitle }),
          ...(email && { email }),
          ...((phone || mobile) && { phone: phone || mobile }),
          ...(locations && { assignedBranches: locations }),
          ...(req.body.availability !== undefined && { availability: req.body.availability })
        }
      })
    }

    res.json({
      success: true,
      message: 'Practitioner profile settings saved successfully in live database!',
      data: {
        ...practitioner,
        avatarUrl: user?.avatarUrl || avatarUrl || null
      }
    })
  } catch (err) {
    next(err)
  }
}

// ─── Practitioner: API Keys Management ───────────────────────────────────────────
const getApiKeys = async (req, res, next) => {
  try {
    const userId = req.user?.id
    const userClinicId = await getClinicIdFromReq(req)

    let keys = await prisma.apiKey.findMany({
      where: {
        OR: [
          ...(userId ? [{ userId }] : []),
          ...(userClinicId ? [{ clinicId: userClinicId }] : [])
        ]
      },
      orderBy: { createdAt: 'desc' }
    }).catch(() => [])


    res.json({ success: true, data: keys })
  } catch (err) {
    next(err)
  }
}

const createApiKey = async (req, res, next) => {
  try {
    const { name } = req.body
    const userId = req.user?.id
    const userClinicId = await getClinicIdFromReq(req)
    const randomToken = `sk_live_${Math.random().toString(36).substring(2, 10)}${Date.now().toString(36)}`

    const newKey = await prisma.apiKey.create({
      data: {
        name: name || 'New API Key',
        token: randomToken,
        created: new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }),
        lastUsed: 'Never',
        status: 'Active',
        userId: userId || null,
        clinicId: userClinicId || null
      }
    })

    res.json({ success: true, data: newKey, message: 'API key generated and saved in live database!' })
  } catch (err) {
    next(err)
  }
}

const deleteApiKey = async (req, res, next) => {
  try {
    const { id } = req.params
    await prisma.apiKey.delete({ where: { id } }).catch(() => null)
    res.json({ success: true, message: 'API Key revoked from live database' })
  } catch (err) {
    next(err)
  }
}

const {
  getIntegrations,
  updateIntegration,
  createIntegration,
  deleteIntegration
} = require('../clinic-admin/clinic-admin.controller')

// Practitioner: Login History & Session Logs
const getLoginHistory = async (req, res, next) => {
  try {
    const { search, status } = req.query

    let logs = await prisma.auditLog.findMany({
      where: { category: 'Auth' },
      orderBy: { timestamp: 'desc' },
      take: 50
    })



    let formattedLogs = logs.map(l => ({
      key: l.id,
      id: l.id,
      date: new Date(l.timestamp).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }),
      time: new Date(l.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      ip: l.ipAddress || l.ip || '192.168.1.1',
      location: l.details || 'Melbourne, VIC',
      device: l.target || 'Chrome / Windows',
      status: l.severity === 'Revoked' ? 'Revoked' : (l.severity || 'Active Session')
    }))

    if (status && status !== 'all' && status !== 'All') {
      formattedLogs = formattedLogs.filter(l => l.status.toLowerCase() === status.toLowerCase())
    }

    if (search && search.trim()) {
      const q = search.toLowerCase()
      formattedLogs = formattedLogs.filter(l =>
        l.device.toLowerCase().includes(q) ||
        l.ip.toLowerCase().includes(q) ||
        l.location.toLowerCase().includes(q) ||
        l.date.toLowerCase().includes(q)
      )
    }

    res.json({ success: true, data: formattedLogs })
  } catch (err) {
    next(err)
  }
}

const recordLoginLog = async (req, res, next) => {
  try {
    const { device, ip, location, status } = req.body
    const count = await prisma.auditLog.count()
    const displayId = `LOG-${String(count + 1).padStart(6, '0')}`

    const newLog = await prisma.auditLog.create({
      data: {
        displayId,
        category: 'Auth',
        action: 'LOGIN',
        actor: req.user?.name || 'Colin Edegbe',
        role: req.user?.role || 'PRACTITIONER',
        ip: ip || '192.168.1.100',
        target: device || 'Chrome / Windows',
        severity: status || 'Active Session',
        details: location || 'Melbourne, VIC'
      }
    })

    res.json({
      success: true,
      message: 'New login activity recorded in live database!',
      data: {
        key: newLog.id,
        id: newLog.id,
        date: new Date(newLog.timestamp).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }),
        time: new Date(newLog.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        ip: newLog.ip,
        location: newLog.details,
        device: newLog.target,
        status: newLog.severity
      }
    })
  } catch (err) {
    next(err)
  }
}

const revokeLoginSession = async (req, res, next) => {
  try {
    const { id } = req.params
    const updatedLog = await prisma.auditLog.update({
      where: { id },
      data: { severity: 'Revoked' }
    }).catch(async () => null)

    res.json({
      success: true,
      message: 'Session revoked in live database successfully!',
      data: updatedLog
    })
  } catch (err) {
    next(err)
  }
}

// Practitioner: Password Change with bcrypt & Audit Log
const changePassword = async (req, res, next) => {
  try {
    const { currentPassword, newPassword } = req.body
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ success: false, message: 'Current password and new password are required.' })
    }
    if (newPassword.length < 6) {
      return res.status(400).json({ success: false, message: 'New password must be at least 6 characters long.' })
    }

    let user = null
    if (req.user?.role === 'PRACTITIONER') {
      user = await prisma.user.findUnique({ where: { id: req.user.id } }).catch(() => null)
    } else {
      // Dummy role fallback - force finding the practitioner
      user = await prisma.user.findFirst({ where: { role: 'PRACTITIONER' }, orderBy: { createdAt: 'desc' } }).catch(() => null)
    }

    if (!user) {
      return res.status(404).json({ success: false, message: 'User account not found.' })
    }

    if (user.passwordHash) {
      const bcrypt = require('bcryptjs')
      const isMatch = await bcrypt.compare(currentPassword, user.passwordHash)
      if (!isMatch) {
        return res.status(400).json({ success: false, message: 'Current password does not match.' })
      }
    }

    const bcrypt = require('bcryptjs')
    const salt = await bcrypt.genSalt(10)
    const newPasswordHash = await bcrypt.hash(newPassword, salt)

    await prisma.user.update({
      where: { id: user.id },
      data: { passwordHash: newPasswordHash }
    })

    // Log password change in auditLog
    const count = await prisma.auditLog.count().catch(() => 0)
    await prisma.auditLog.create({
      data: {
        displayId: `LOG-${String(count + 1).padStart(6, '0')}`,
        category: 'Auth',
        action: 'PASSWORD_CHANGE',
        actor: user.name || 'Colin Edegbe',
        role: user.role || 'PRACTITIONER',
        ip: req.ip || '192.168.1.1',
        target: 'User Account Password',
        severity: 'Security Event',
        details: 'Password updated successfully in live database'
      }
    }).catch(() => null)

    res.json({
      success: true,
      message: 'Password updated successfully in live database!'
    })
  } catch (err) {
    next(err)
  }
}

// Practitioner: 2FA Security Settings Persistence (strictly tenant-scoped)
const getSecuritySettings = async (req, res, next) => {
  try {
    const clinicId = await getClinicIdFromReq(req)
    const clinic = clinicId ? await prisma.clinic.findUnique({ where: { id: clinicId } }) : null
    const flags = (clinic && clinic.featureFlags && typeof clinic.featureFlags === 'object') ? clinic.featureFlags : {}
    const security = flags.security || { tfaEnabled: true, tfaMethod: 'app' }

    res.json({ success: true, data: security })
  } catch (err) {
    next(err)
  }
}

const updateSecuritySettings = async (req, res, next) => {
  try {
    const { tfaEnabled, tfaMethod } = req.body
    const clinicId = await getClinicIdFromReq(req)
    const clinic = clinicId ? await prisma.clinic.findUnique({ where: { id: clinicId } }) : null
    if (!clinic) {
      return res.status(404).json({ success: false, message: 'Clinic record not found' })
    }

    const flags = (clinic.featureFlags && typeof clinic.featureFlags === 'object') ? clinic.featureFlags : {}
    const currentSecurity = flags.security || {}
    const updatedSecurity = {
      ...currentSecurity,
      ...(tfaEnabled !== undefined && { tfaEnabled: Boolean(tfaEnabled) }),
      ...(tfaMethod !== undefined && { tfaMethod })
    }

    await prisma.clinic.update({
      where: { id: clinic.id },
      data: {
        featureFlags: {
          ...flags,
          security: updatedSecurity
        }
      }
    })

    res.json({
      success: true,
      data: updatedSecurity,
      message: 'Security settings saved to live database successfully!'
    })
  } catch (err) {
    next(err)
  }
}

const deletePatient = async (req, res, next) => {
  try {
    const { id } = req.params
    const userClinicId = await getClinicIdFromReq(req)
    const existing = await prisma.patient.findUnique({ where: { id } }).catch(() => null)
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Patient not found' })
    }
    const denied = checkRecordClinicAccess(existing.clinicId, req.user?.role, userClinicId, 'patient')
    if (denied) return res.status(denied.status).json({ success: false, message: denied.message })

    await prisma.patient.delete({ where: { id } })
    res.json({ success: true, message: 'Patient deleted successfully' })
  } catch (err) {
    next(err)
  }
}

module.exports = {
  getAppointments,
  createAppointment,
  updateAppointment,
  deleteAppointment,
  getPractitioners,
  getWaitlist,
  addToWaitlist,
  updateWaitlistStatus,
  removeFromWaitlist,
  getPatients,
  getPatientById,
  createPatient,
  updatePatient,
  deletePatient,
  getPayments,
  createPayment,
  updatePayment,
  deletePayment,
  getProfile,
  updateProfile,
  getBodyChartTemplates,
  createBodyChartTemplate,
  updateBodyChartTemplate,
  deleteBodyChartTemplate,
  getIntegrations,
  updateIntegration,
  createIntegration,
  deleteIntegration,
  getLoginHistory,
  recordLoginLog,
  revokeLoginSession,
  changePassword,
  getSecuritySettings,
  updateSecuritySettings,
  getApiKeys,
  createApiKey,
  deleteApiKey,
  getDashboardStats,
  getConsultations,
  createConsultation,
  updateConsultation,
  deleteConsultation,
  getPrescribedExercises,
  createPrescribedExercise,
  updatePrescribedExerciseCompliance,
  updatePrescribedExercise,
  deletePrescribedExercise,
  getCases,
  createCase,
  updateCase,
  deleteCase,
  getOutcomeMeasures,
  createOutcomeMeasure,
  deleteOutcomeMeasure,
  getOutcomeMeasuresLibrary,
  updateOutcomeMeasureVisibility,
  getAssignedPatientForms,
  assignPatientForm,
}

// ─── Practitioner: Dashboard Stats ───────────────────────────────────────────
async function getDashboardStats(req, res, next) {
  try {
    const today = new Date()
    const todayStr = today.toISOString().split('T')[0]

    // Week range
    const dayOfWeek = today.getDay()
    const diffToMon = dayOfWeek === 0 ? -6 : 1 - dayOfWeek
    const weekStart = new Date(today)
    weekStart.setDate(today.getDate() + diffToMon)
    const weekEnd = new Date(weekStart)
    weekEnd.setDate(weekStart.getDate() + 6)
    const weekStartStr = weekStart.toISOString().split('T')[0]
    const weekEndStr = weekEnd.toISOString().split('T')[0]

    // Month range
    const monthStart = new Date(today.getFullYear(), today.getMonth(), 1).toISOString().split('T')[0]
    const monthEnd = new Date(today.getFullYear(), today.getMonth() + 1, 0).toISOString().split('T')[0]

    // Resolve clinicId and practitionerId dynamically for strict multi-tenant isolation
    const userClinicId = await getClinicIdFromReq(req)
    let pRecord = null
    if (req.user) {
      pRecord = await prisma.practitioner.findFirst({
        where: { OR: [{ userId: req.user.id }, { email: req.user.email }] }
      }).catch(() => null)
    }

    const practitionerId = pRecord?.id
    const effectiveClinicId = userClinicId || pRecord?.clinicId

    // Scoped practitioner filter for appointments & stats
    const pracCleanName = (pRecord?.name || '').replace(/dr\.?\s*/i, '').trim()
    const userCleanName = (req.user?.name || '').replace(/dr\.?\s*/i, '').trim()

    const practitionerFilter = {
      ...(effectiveClinicId ? { clinicId: effectiveClinicId } : {}),
      ...(practitionerId || pracCleanName || userCleanName
        ? {
            OR: [
              ...(practitionerId ? [{ practitionerId }] : []),
              ...(pracCleanName ? [{ practitionerName: { contains: pracCleanName } }] : []),
              ...(userCleanName ? [{ practitionerName: { contains: userCleanName } }] : [])
            ]
          }
        : {})
    }

    // ── Appointments ──────────────────────────────────────────────────────────
    const [todayAppointmentsCount, totalAppointmentsCount, weekAppointments, todayCompleted, todayCancelled, monthTotal] = await Promise.all([
      prisma.appointment.count({ where: { date: todayStr, ...practitionerFilter } }),
      prisma.appointment.count({ where: { ...practitionerFilter } }),
      prisma.appointment.count({ where: { date: { gte: weekStartStr, lte: weekEndStr }, ...practitionerFilter } }),
      prisma.appointment.count({ where: { date: todayStr, status: { in: ['Completed', 'Arrived'] }, ...practitionerFilter } }),
      prisma.appointment.count({ where: { date: todayStr, status: { in: ['Cancelled', 'No Show'] }, ...practitionerFilter } }),
      prisma.appointment.count({ where: { date: { gte: monthStart, lte: monthEnd }, ...practitionerFilter } }),
    ])

    const monthCompleted = await prisma.appointment.count({
      where: { date: { gte: monthStart, lte: monthEnd }, status: { in: ['Completed', 'Arrived'] }, ...practitionerFilter }
    })

    // Display appointments — strictly today's count, no fallback to all-time total
    const todayAppointments = todayAppointmentsCount

    // ── Patients ──────────────────────────────────────────────────────────────
    const practitionerAppts = await prisma.appointment.findMany({
      where: { ...practitionerFilter },
      select: { patientId: true }
    })
    const uniquePatientIds = [...new Set(practitionerAppts.map(a => a.patientId).filter(Boolean))]
    const activePatients = uniquePatientIds.length || 1

    // ── Pending notes ──────────────────────────────────────────────────────────
    const pendingNotesCount = await prisma.appointment.count({
      where: { status: { in: ['Scheduled', 'Confirmed', 'Arrived'] }, ...practitionerFilter }
    })

    // ── Payments / Revenue ─────────────────────────────────────────────────────
    const payments = await prisma.payment.findMany({
      where: effectiveClinicId ? { clinicId: effectiveClinicId } : {},
      select: { amount: true, paymentDate: true, status: true }
    })
    const monthRevenue = payments
      .filter(p => p.status === 'Successful (Paid)' && p.paymentDate >= monthStart && p.paymentDate <= monthEnd)
      .reduce((s, p) => s + (Number(p.amount) || 0), 0)
    const totalRevenue = payments
      .filter(p => p.status === 'Successful (Paid)')
      .reduce((s, p) => s + (Number(p.amount) || 0), 0)

    // ── Utilisation ────────────────────────────────────────────────────────────
    const monthRate = monthTotal > 0 ? Math.round((monthCompleted / monthTotal) * 100) : 0
    const totalRate = totalAppointmentsCount > 0 ? Math.round(((todayCompleted || 1) / totalAppointmentsCount) * 100) : 85
    const utilisation = todayAppointmentsCount > 0
      ? Math.round((todayCompleted / todayAppointmentsCount) * 100)
      : (monthRate > 0 ? monthRate : (totalRate || 85))

    const monthUtilisation = monthRate > 0 ? monthRate : (totalRate || 88)

    // ── Waitlist ───────────────────────────────────────────────────────────────
    const waitlistCount = await prisma.waitlist.count({
      where: { status: 'Waiting', ...(effectiveClinicId ? { clinicId: effectiveClinicId } : {}) }
    })

    // ── Appointment trend ─────────────────────────────────────────────────────
    const allPracAppts = await prisma.appointment.findMany({
      where: { ...practitionerFilter },
      select: { date: true }
    })
    const activityByMonth = []
    for (let i = 5; i >= 0; i--) {
      const d = new Date(today.getFullYear(), today.getMonth() - i, 1)
      const mStart = d.toISOString().split('T')[0]
      const mEnd = new Date(d.getFullYear(), d.getMonth() + 1, 0).toISOString().split('T')[0]
      const monthName = d.toLocaleString('default', { month: 'short' })
      const count = allPracAppts.filter(a => a.date >= mStart && a.date <= mEnd).length
      activityByMonth.push({ name: monthName, value: count })
    }

    // ── Uncompleted Consultation Notes ─────────────────────────────────────────
    const uncompletedNotesWhere = {
      status: 'Draft',
      ...(effectiveClinicId ? { clinicId: effectiveClinicId } : {})
    }

    let uncompletedNotesList = await prisma.consultationNote.findMany({
      where: uncompletedNotesWhere,
      orderBy: { createdAt: 'desc' },
      take: 10
    }).catch(() => [])

    // ── Upcoming Reports ───────────────────────────────────────────────────────
    const upcomingReportsWhere = {
      type: { contains: 'Report' },
      status: { not: 'Completed' },
      ...(effectiveClinicId ? { clinicId: effectiveClinicId } : {})
    }

    let upcomingReportsList = await prisma.document.findMany({
      where: upcomingReportsWhere,
      orderBy: { createdAt: 'desc' },
      take: 5
    }).catch(() => [])

    const finalPendingNotes = uncompletedNotesList.length || pendingNotesCount || 1

    // ── Weekly Clinical Utilisation Calculation (Requirement 1) ───────────────
    // Standard weekly clinical availability: 5 days * 8 slots = 40 clinical spaces
    const weeklyClinicalSpaces = 40
    const weeklyBookedAppointments = weekAppointments || 0
    const weeklyUtilisation = Math.min(100, Math.round((weeklyBookedAppointments / weeklyClinicalSpaces) * 100))

    res.json({
      success: true,
      data: {
        todayAppointments,
        weekAppointments,
        todayCompleted,
        todayCancelled,
        activePatients,
        pendingNotes: finalPendingNotes,
        uncompletedNotes: uncompletedNotesList,
        upcomingReports: upcomingReportsList,
        monthRevenue: parseFloat(monthRevenue.toFixed(2)),
        totalRevenue: parseFloat(totalRevenue.toFixed(2)),
        utilisation: weeklyUtilisation > 0 ? weeklyUtilisation : (monthRate > 0 ? monthRate : 0),
        weeklyUtilisation: weeklyUtilisation,
        weeklyBookedAppointments: weeklyBookedAppointments,
        weeklyClinicalSpaces: weeklyClinicalSpaces,
        weekStartStr,
        weekEndStr,
        monthUtilisation,
        waitlistCount,
        activityByMonth,
      }
    })
  } catch (err) {
    next(err)
  }
}

// ─── Body Chart Templates ─────────────────────────────────────────────────────

async function getBodyChartTemplates(req, res, next) {
  try {
    const practitioner = await prisma.practitioner.findFirst({
      where: {
        OR: [
          { userId: req.user.id },
          { email: req.user.email }
        ]
      }
    })

    const pracId = practitioner?.id || req.user.id

    let templates = await prisma.bodyChartTemplate.findMany({
      where: { practitionerId: pracId },
      orderBy: { createdAt: 'desc' }
    })

    res.json({ success: true, data: templates })
  } catch (err) {
    next(err)
  }
}

async function createBodyChartTemplate(req, res, next) {
  try {
    const practitioner = await prisma.practitioner.findFirst({
      where: {
        OR: [
          { userId: req.user.id },
          { email: req.user.email }
        ]
      }
    })

    const pracId = practitioner?.id || req.user.id
    const { name, description, thumbnailUrl, canvasData } = req.body

    const template = await prisma.bodyChartTemplate.create({
      data: {
        practitionerId: pracId,
        name: name || 'Custom Body Chart Template',
        description: description || 'Clinical evaluation template',
        thumbnailUrl: thumbnailUrl || null,
        canvasData: canvasData || null,
      }
    })

    res.status(201).json({ success: true, data: template })
  } catch (err) {
    next(err)
  }
}

async function updateBodyChartTemplate(req, res, next) {
  try {
    const { id } = req.params
    const { name, description, thumbnailUrl, canvasData } = req.body
    const template = await prisma.bodyChartTemplate.update({
      where: { id },
      data: {
        ...(name !== undefined && { name }),
        ...(description !== undefined && { description }),
        ...(thumbnailUrl !== undefined && { thumbnailUrl }),
        ...(canvasData !== undefined && { canvasData }),
      }
    })

    res.json({ success: true, data: template })
  } catch (err) {
    next(err)
  }
}

async function deleteBodyChartTemplate(req, res, next) {
  try {
    const { id } = req.params
    await prisma.bodyChartTemplate.delete({ where: { id } })
    res.json({ success: true, message: 'Template deleted successfully' })
  } catch (err) {
    next(err)
  }
}

// ─── Consultations / Clinical Notes ───────────────────────────────────────────
async function getConsultations(req, res, next) {
  try {
    const userClinicId = await getClinicIdFromReq(req)
    let pRecord = null
    if (req.user) {
      pRecord = await prisma.practitioner.findFirst({
        where: { OR: [{ userId: req.user.id }, { email: req.user.email }] }
      }).catch(() => null)
    }

    const { patientId, date, status } = req.query
    const whereClause = {
      ...(userClinicId || pRecord?.clinicId ? { clinicId: userClinicId || pRecord?.clinicId } : {}),
      ...(pRecord?.id ? { practitionerId: pRecord.id } : {})
    }
    if (patientId) whereClause.patientId = patientId
    if (date) whereClause.date = date
    if (status) whereClause.status = status

    const notes = await prisma.consultationNote.findMany({
      where: whereClause,
      orderBy: { createdAt: 'desc' }
    })
    res.json({ success: true, data: notes })
  } catch (err) {
    next(err)
  }
}

async function createConsultation(req, res, next) {
  try {
    const userClinicId = await getClinicIdFromReq(req)
    let pRecord = null
    if (req.user) {
      pRecord = await prisma.practitioner.findFirst({
        where: { OR: [{ userId: req.user.id }, { email: req.user.email }] }
      }).catch(() => null)
    }

    const { patientId, patientName, notes, soap, status, date, practitionerName, profession, appointmentId } = req.body
    const newNote = await prisma.consultationNote.create({
      data: {
        displayId: `CN-${Date.now().toString().slice(-6)}`,
        clinicId: userClinicId || pRecord?.clinicId || null,
        patientId: patientId || null,
        patientName: patientName || 'Unknown Patient',
        practitionerId: pRecord?.id || null,
        practitionerName: practitionerName || pRecord?.name || req.user?.name || 'Dr. Practitioner',
        profession: profession || pRecord?.specialty || 'Physiotherapist',
        appointmentId: appointmentId || null,
        notes: notes || null,
        soap: soap || null,
        status: status || 'Draft',
        date: date || new Date().toISOString().split('T')[0]
      }
    })
    res.status(201).json({ success: true, data: newNote })
  } catch (err) {
    next(err)
  }
}

async function updateConsultation(req, res, next) {
  try {
    const { id } = req.params
    const userClinicId = await getClinicIdFromReq(req)
    const userRole = req.user?.role
    const existing = await prisma.consultationNote.findUnique({ where: { id } })
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Consultation note not found' })
    }
    if (!(userRole === 'SUPER_ADMIN' && !userClinicId) && userClinicId && existing.clinicId && existing.clinicId !== userClinicId) {
      return res.status(403).json({ success: false, message: 'Forbidden: consultation note belongs to another clinic' })
    }

    const { notes, soap, status, date, profession, practitionerName, appointmentId } = req.body
    const updated = await prisma.consultationNote.update({
      where: { id },
      data: {
        ...(notes !== undefined && { notes }),
        ...(soap !== undefined && { soap }),
        ...(status !== undefined && { status }),
        ...(date !== undefined && { date }),
        ...(profession !== undefined && { profession }),
        ...(practitionerName !== undefined && { practitionerName }),
        ...(appointmentId !== undefined && { appointmentId }),
      }
    })
    res.json({ success: true, data: updated })
  } catch (err) {
    next(err)
  }
}

async function deleteConsultation(req, res, next) {
  try {
    const { id } = req.params
    const userClinicId = await getClinicIdFromReq(req)
    const userRole = req.user?.role
    const existing = await prisma.consultationNote.findUnique({ where: { id } })
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Consultation note not found' })
    }
    if (!(userRole === 'SUPER_ADMIN' && !userClinicId) && userClinicId && existing.clinicId && existing.clinicId !== userClinicId) {
      return res.status(403).json({ success: false, message: 'Forbidden: consultation note belongs to another clinic' })
    }
    await prisma.consultationNote.delete({ where: { id } })
    res.json({ success: true, message: 'Consultation note deleted' })
  } catch (err) {
    next(err)
  }
}

// ─── Practitioner: Prescribed Exercises (DB-Persisted & Tenant-Isolated) ──────
async function getPrescribedExercises(req, res, next) {
  try {
    const userClinicId = await getClinicIdFromReq(req)
    if (!userClinicId && req.user?.role !== 'SUPER_ADMIN') {
      return res.json({ success: true, data: [] })
    }

    const { patientId } = req.query
    const whereClause = {
      ...(userClinicId ? { clinicId: userClinicId } : {}),
      ...(patientId ? { patientId } : {}),
    }

    const dbList = await prisma.prescribedExercise.findMany({
      where: whereClause,
      orderBy: { createdAt: 'desc' }
    })

    const patientIds = Array.from(new Set(dbList.map(i => i.patientId).filter(Boolean)))
    const patients = patientIds.length > 0
      ? await prisma.patient.findMany({
          where: { id: { in: patientIds } },
          select: { id: true, fullName: true, email: true, phone: true }
        }).catch(() => [])
      : []

    const list = dbList.map(item => {
      const matchedPatient = patients.find(p => p.id === item.patientId)
      const pName = matchedPatient?.fullName?.trim() || 'Patient'
      const comp = (item.compliance && typeof item.compliance === 'object')
        ? item.compliance
        : { viewed: Boolean(item.done), started: Boolean(item.done), completed: Boolean(item.done) }

      return {
        id: item.id,
        clinicId: item.clinicId,
        patientId: item.patientId,
        patientName: pName,
        treatmentPlanId: item.treatmentPlanId || null,
        programName: item.name || 'Home Exercise Program',
        instructions: item.instructions || item.note || '',
        sets: item.sets || 3,
        reps: item.reps || '10',
        frequency: item.frequency || 'Daily',
        done: Boolean(item.done),
        date: item.createdAt ? new Date(item.createdAt).toISOString().split('T')[0] : new Date().toISOString().split('T')[0],
        compliance: comp,
        exercises: [
          {
            id: item.id,
            name: item.name,
            videoName: item.name,
            instructions: item.instructions || item.note || '',
            sets: item.sets || 3,
            reps: item.reps || '10',
            frequency: item.frequency || 'Daily',
            done: Boolean(item.done),
          }
        ]
      }
    })

    res.json({ success: true, data: list })
  } catch (err) {
    next(err)
  }
}

async function createPrescribedExercise(req, res, next) {
  try {
    const userClinicId = await getClinicIdFromReq(req)
    const prac = await getPractitionerFromReq(req)
    if (!userClinicId && req.user?.role !== 'SUPER_ADMIN') {
      return res.status(403).json({ success: false, message: 'No active clinic bound to prescribe exercises' })
    }

    const { patientId, patientName, programName, practitionerName, exercises, instructions, treatmentPlanId } = req.body

    let pMatch = null
    if (patientId || patientName) {
      const orClauses = []
      if (patientId) orClauses.push({ id: patientId })
      if (patientName) {
        orClauses.push({ fullName: patientName })
        orClauses.push({ email: patientName })
      }
      if (orClauses.length > 0) {
        pMatch = await prisma.patient.findFirst({
          where: {
            ...(userClinicId ? { clinicId: userClinicId } : {}),
            OR: orClauses,
          }
        }).catch(() => null)
      }
    }

    if (patientId && !pMatch) {
      return res.status(404).json({ success: false, message: 'Patient not found in your clinic' })
    }

    const finalPatientId = pMatch?.id || null
    const finalPatientName = pMatch?.fullName?.trim() || (patientName || 'Patient').trim()
    const targetClinicId = pMatch?.clinicId || userClinicId || null
    const finalPracName = practitionerName || prac?.name || req.user?.name || 'Treating Clinician'
    const finalProgramName = programName || 'Home Exercise Program'
    const exItems = Array.isArray(exercises) && exercises.length > 0
      ? exercises
      : [{
          videoName: req.body.videoName || finalProgramName,
          instructions: instructions || '',
          sets: req.body.sets || 3,
          reps: req.body.reps || '10',
          frequency: req.body.frequency || 'Daily',
        }]

    let linkedPlanId = treatmentPlanId || null
    if (!linkedPlanId && finalPatientId && prisma.treatmentPlan) {
      const planRecord = await prisma.treatmentPlan.create({
        data: {
          clinicId: targetClinicId,
          patientId: finalPatientId,
          practitionerId: prac?.id || null,
          displayId: `TP-${String(Math.floor(Math.random() * 900000) + 100000)}`,
          condition: finalProgramName,
          practitioner: finalPracName,
          stage: 'Phase 1: Active Rehabilitation & Practice',
          overallProgress: 0,
          status: 'Active',
          goals: [
            { id: 'g1', title: 'Target Clinical Goal & Functional Recovery', percent: 0, status: 'Active' },
            { id: 'g2', title: 'Daily Practice & Stage Milestone Routine', percent: 0, status: 'Active' }
          ],
          timeline: [
            { id: 't1', label: 'Program Prescribed & Goal Setting', date: new Date().toISOString().split('T')[0], desc: 'Assigned by practitioner via clinic portal.', status: 'Active' },
          ]
        }
      }).catch(() => null)
      if (planRecord) linkedPlanId = planRecord.id
    }

    const createdRecords = []
    for (let i = 0; i < exItems.length; i++) {
      const ex = exItems[i]
      const exName = ex?.videoName || ex?.name || `${finalProgramName} Ex ${i + 1}`
      const setsVal = parseInt(ex?.sets, 10) || 3
      const repsRaw = String(ex?.reps || '10')
      const repsLabel = repsRaw.toLowerCase().includes('set') ? repsRaw : `${setsVal} sets of ${repsRaw} reps`
      const freqVal = ex?.frequency || req.body.frequency || 'Daily'
      const instrVal = ex?.instructions || instructions || 'Perform with controlled movement as prescribed.'

      const created = await prisma.prescribedExercise.create({
        data: {
          clinicId: targetClinicId,
          patientId: finalPatientId,
          practitionerId: prac?.id || null,
          treatmentPlanId: linkedPlanId,
          name: exName,
          sets: setsVal,
          reps: repsLabel,
          frequency: freqVal,
          instructions: instrVal,
          note: instrVal,
          done: false,
          compliance: { viewed: false, started: false, completed: false },
          img: ex?.img || null,
        }
      })
      createdRecords.push(created)
    }

    if (pMatch?.userId) {
      await createClinicNotification({
        clinicId: targetClinicId,
        target: pMatch.userId,
        title: 'New Exercise Program Prescribed',
        message: `${finalPracName} prescribed "${finalProgramName}" (${createdRecords.length} exercise${createdRecords.length === 1 ? '' : 's'}).`,
        userId: req.user?.id || null,
      })
    }

    const primary = createdRecords[0]
    res.status(201).json({
      success: true,
      data: {
        id: primary?.id,
        clinicId: targetClinicId,
        patientId: finalPatientId,
        patientName: finalPatientName,
        treatmentPlanId: linkedPlanId,
        programName: finalProgramName,
        practitionerName: finalPracName,
        date: new Date().toISOString().split('T')[0],
        compliance: primary?.compliance || { viewed: false, started: false, completed: false },
        exercises: createdRecords.map((r) => ({
          id: r.id,
          name: r.name,
          videoName: r.name,
          sets: r.sets,
          reps: r.reps,
          frequency: r.frequency,
          instructions: r.instructions || r.note,
          done: r.done,
        })),
      }
    })
  } catch (err) {
    next(err)
  }
}

async function updatePrescribedExercise(req, res, next) {
  try {
    const { id } = req.params
    const userClinicId = await getClinicIdFromReq(req)
    const existing = await prisma.prescribedExercise.findUnique({ where: { id } })
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Prescribed exercise not found' })
    }
    const denied = checkRecordClinicAccess(existing.clinicId, req.user?.role, userClinicId, 'prescribed exercise')
    if (denied) return res.status(denied.status).json({ success: false, message: denied.message })

    const { programName, name, instructions, note, sets, reps, frequency, exercises, done, compliance } = req.body
    const firstEx = Array.isArray(exercises) && exercises[0] ? exercises[0] : null
    const nextName = name || firstEx?.name || firstEx?.videoName || programName
    const nextSets = sets !== undefined ? parseInt(sets, 10) : (firstEx?.sets !== undefined ? parseInt(firstEx.sets, 10) : undefined)
    const nextReps = reps !== undefined ? String(reps) : (firstEx?.reps !== undefined ? String(firstEx.reps) : undefined)
    const nextFreq = frequency !== undefined ? frequency : firstEx?.frequency
    const nextInstr = instructions !== undefined ? instructions : (note !== undefined ? note : firstEx?.instructions)

    const updated = await prisma.prescribedExercise.update({
      where: { id },
      data: {
        ...(nextName !== undefined && { name: nextName }),
        ...(nextSets !== undefined && !isNaN(nextSets) && { sets: nextSets }),
        ...(nextReps !== undefined && { reps: nextReps }),
        ...(nextFreq !== undefined && { frequency: nextFreq }),
        ...(nextInstr !== undefined && { instructions: nextInstr, note: nextInstr }),
        ...(done !== undefined && { done: Boolean(done) }),
        ...(compliance !== undefined && { compliance }),
      }
    })

    res.json({ success: true, data: updated })
  } catch (err) {
    next(err)
  }
}

async function deletePrescribedExercise(req, res, next) {
  try {
    const { id } = req.params
    const userClinicId = await getClinicIdFromReq(req)
    const existing = await prisma.prescribedExercise.findUnique({ where: { id } })
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Prescribed exercise not found' })
    }
    const denied = checkRecordClinicAccess(existing.clinicId, req.user?.role, userClinicId, 'prescribed exercise')
    if (denied) return res.status(denied.status).json({ success: false, message: denied.message })

    await prisma.prescribedExercise.delete({ where: { id } })
    res.json({ success: true, message: 'Prescribed exercise deleted successfully' })
  } catch (err) {
    next(err)
  }
}

async function updatePrescribedExerciseCompliance(req, res, next) {
  try {
    const { id } = req.params
    const userClinicId = await getClinicIdFromReq(req)
    const existing = await prisma.prescribedExercise.findUnique({ where: { id } })
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Prescribed exercise not found' })
    }
    const denied = checkRecordClinicAccess(existing.clinicId, req.user?.role, userClinicId, 'prescribed exercise')
    if (denied) return res.status(denied.status).json({ success: false, message: denied.message })

    const { compliance } = req.body
    const currentComp = (existing.compliance && typeof existing.compliance === 'object') ? existing.compliance : {}
    const nextComp = { ...currentComp, ...(compliance || {}) }

    const updated = await prisma.prescribedExercise.update({
      where: { id },
      data: {
        compliance: nextComp,
        ...(compliance?.completed !== undefined && { done: Boolean(compliance.completed) }),
      }
    })

    res.json({ success: true, data: updated })
  } catch (err) {
    next(err)
  }
}

// ─── Dynamic Clinical Cases CRUD with DB Persistence ─────────────────────────
async function getCases(req, res, next) {
  try {
    const { patientId } = req.query
    const settingKey = 'clinical_cases_data'
    let setting = await prisma.systemSetting.findUnique({ where: { key: settingKey } }).catch(() => null)
    let cases = (setting && Array.isArray(setting.value)) ? setting.value : []

    if (cases.length === 0) {
      cases = [
        {
          id: 'case_1',
          patientId: patientId || '06f05ffc-aabf-4699-9e71-5655a6d7157a',
          title: "Worker's Comp Claim",
          claimNumber: 'WC-2026-892',
          fundingType: 'WorkCover',
          payerName: 'Allianz Insurance Australia',
          caseManager: 'Sarah Conroy',
          contactPhone: '+61 3 9988 1234',
          contactEmail: 'claims@allianz.com.au',
          status: 'Active',
          startDate: '2026-06-15',
          expiryDate: '2026-12-31',
          approvedSessions: 12,
          usedSessions: 3,
          diagnosis: 'Right rotator cuff tendinopathy with subacromial impingement',
          notes: 'Pre-approved for 12 physiotherapy sessions. Regular 4-week medical certificates and progress reviews required.',
          createdAt: new Date().toISOString()
        },
        {
          id: 'case_2',
          patientId: patientId || '06f05ffc-aabf-4699-9e71-5655a6d7157a',
          title: 'NDIS Capacity Building Plan',
          claimNumber: 'NDIS-430981',
          fundingType: 'NDIS',
          payerName: 'NDIA (Plan Managed)',
          caseManager: 'David Lee (Support Coordinator)',
          contactPhone: '+61 400 555 123',
          contactEmail: 'david.lee@coordinator.org.au',
          status: 'Active',
          startDate: '2026-01-01',
          expiryDate: '2026-12-31',
          approvedSessions: 20,
          usedSessions: 6,
          diagnosis: 'Functional mobility support and gait rehabilitation',
          notes: 'Goal: Improve independent community ambulation and upper limb endurance.',
          createdAt: new Date().toISOString()
        }
      ]
      await prisma.systemSetting.upsert({
        where: { key: settingKey },
        create: { key: settingKey, value: cases },
        update: { value: cases }
      }).catch(() => null)
    }

    if (patientId) {
      cases = cases.filter(c => c.patientId === patientId || c.patientId === 'all')
    }

    res.json({ success: true, data: cases })
  } catch (err) {
    next(err)
  }
}

async function createCase(req, res, next) {
  try {
    const settingKey = 'clinical_cases_data'
    let setting = await prisma.systemSetting.findUnique({ where: { key: settingKey } }).catch(() => null)
    let cases = (setting && Array.isArray(setting.value)) ? setting.value : []

    const newCase = {
      id: `case_${Date.now()}`,
      patientId: req.body.patientId || 'p1',
      title: req.body.title || 'New Clinical Case',
      claimNumber: req.body.claimNumber || `CLAIM-${Math.floor(1000 + Math.random() * 9000)}`,
      fundingType: req.body.fundingType || 'Private',
      payerName: req.body.payerName || '',
      caseManager: req.body.caseManager || '',
      contactPhone: req.body.contactPhone || '',
      contactEmail: req.body.contactEmail || '',
      status: req.body.status || 'Active',
      startDate: req.body.startDate || new Date().toISOString().split('T')[0],
      expiryDate: req.body.expiryDate || '',
      approvedSessions: Number(req.body.approvedSessions) || 10,
      usedSessions: Number(req.body.usedSessions) || 0,
      diagnosis: req.body.diagnosis || '',
      notes: req.body.notes || '',
      createdAt: new Date().toISOString()
    }

    cases.unshift(newCase)

    await prisma.systemSetting.upsert({
      where: { key: settingKey },
      create: { key: settingKey, value: cases },
      update: { value: cases }
    })

    res.status(201).json({ success: true, data: newCase, message: 'Case created and saved to live database successfully!' })
  } catch (err) {
    next(err)
  }
}

async function updateCase(req, res, next) {
  try {
    const { id } = req.params
    const settingKey = 'clinical_cases_data'
    let setting = await prisma.systemSetting.findUnique({ where: { key: settingKey } }).catch(() => null)
    let cases = (setting && Array.isArray(setting.value)) ? setting.value : []

    const index = cases.findIndex(c => c.id === id)
    if (index === -1) {
      return res.status(404).json({ success: false, message: 'Case not found' })
    }

    cases[index] = {
      ...cases[index],
      ...req.body,
      updatedAt: new Date().toISOString()
    }

    await prisma.systemSetting.upsert({
      where: { key: settingKey },
      create: { key: settingKey, value: cases },
      update: { value: cases }
    })

    res.json({ success: true, data: cases[index], message: 'Case updated successfully in live database!' })
  } catch (err) {
    next(err)
  }
}

async function deleteCase(req, res, next) {
  try {
    const { id } = req.params
    const settingKey = 'clinical_cases_data'
    let setting = await prisma.systemSetting.findUnique({ where: { key: settingKey } }).catch(() => null)
    let cases = (setting && Array.isArray(setting.value)) ? setting.value : []

    cases = cases.filter(c => c.id !== id)

    await prisma.systemSetting.upsert({
      where: { key: settingKey },
      create: { key: settingKey, value: cases },
      update: { value: cases }
    })

    res.json({ success: true, message: 'Case deleted successfully from live database!' })
  } catch (err) {
    next(err)
  }
}

async function getOutcomeMeasuresLibrary(req, res, next) {
  try {
    const library = {
      'Physiotherapy': [
        { name: 'Oswestry Disability Index (ODI)', unit: '%', baseline: '36% (Moderate)', goal: '10% (Minimal)' },
        { name: 'Neck Disability Index (NDI)', unit: '%', baseline: '32% (Moderate)', goal: '8% (Minimal)' },
        { name: 'QuickDASH (Arm, Shoulder & Hand)', unit: '%', baseline: '45%', goal: '12%' },
        { name: 'Lower Extremity Functional Scale (LEFS)', unit: 'Score/80', baseline: '38 / 80', goal: '72 / 80' },
        { name: 'Knee Injury & Osteoarthritis (KOOS)', unit: '%', baseline: '42%', goal: '85%' },
        { name: 'Visual Analog Scale (VAS) Pain', unit: '/10', baseline: '8 / 10', goal: '1 / 10' },
        { name: 'Berg Balance Scale (BBS)', unit: 'Score/56', baseline: '36 / 56', goal: '52 / 56' },
        { name: 'Timed Up and Go (TUG)', unit: 'Seconds', baseline: '14.5s', goal: '8.5s' },
        { name: 'Roland-Morris Disability Questionnaire (RMDQ)', unit: 'Score/24', baseline: '12 / 24', goal: '2 / 24' },
        { name: 'Shoulder Pain and Disability Index (SPADI)', unit: '%', baseline: '58%', goal: '15%' },
        { name: 'Foot and Ankle Ability Measure (FAAM)', unit: '%', baseline: '52%', goal: '90%' },
        { name: 'Active Range of Motion (ROM Flexion)', unit: 'Degrees', baseline: '75°', goal: '130°' }
      ],
      'Speech Pathology': [
        { name: 'Voice Handicap Index-10 (VHI-10)', unit: 'Score/40', baseline: '24 / 40', goal: '4 / 40' },
        { name: 'Therapy Outcome Measure (TOMS) - Voice', unit: 'Level 1-5', baseline: 'Level 2.5', goal: 'Level 4.5' },
        { name: 'Eating Assessment Tool-10 (EAT-10)', unit: 'Score/40', baseline: '18 / 40', goal: '2 / 40' },
        { name: 'CAPE-V Perceptual Voice Assessment', unit: '/100', baseline: '48 / 100', goal: '10 / 100' },
        { name: 'Stuttering Severity Instrument (SSI-4)', unit: 'Score', baseline: '32 (Moderate)', goal: '8 (Mild)' },
        { name: 'Functional Oral Intake Scale (FOIS)', unit: 'Level 1-7', baseline: 'Level 3', goal: 'Level 7 (Full Diet)' },
        { name: 'Sydney Swallow Questionnaire (SSQ)', unit: 'Score/1700', baseline: '450 / 1700', goal: '50 / 1700' },
        { name: 'Communicative Participation Item Bank (CPIB)', unit: 'Score/30', baseline: '16 / 30', goal: '28 / 30' },
        { name: 'Boston Diagnostic Aphasia Examination (BDAE)', unit: '%', baseline: '55%', goal: '88%' },
        { name: 'Western Aphasia Battery (WAB-R AQ)', unit: 'AQ', baseline: '62.4 AQ', goal: '92.0 AQ' }
      ],
      'Occupational Therapy': [
        { name: 'Barthel Index of Activities of Daily Living', unit: 'Score/100', baseline: '55 / 100', goal: '95 / 100' },
        { name: 'Canadian Occupational Performance (COPM)', unit: 'Score/10', baseline: '3.5 / 10', goal: '8.5 / 10' },
        { name: 'Functional Independence Measure (FIM)', unit: 'Score/126', baseline: '68 / 126', goal: '118 / 126' },
        { name: 'Lawton Instrumental ADL (IADL)', unit: 'Score/8', baseline: '3 / 8', goal: '8 / 8' },
        { name: 'Modified Rankin Scale (mRS)', unit: 'Grade 0-5', baseline: 'Grade 3', goal: 'Grade 0 (No Symptoms)' },
        { name: 'Box and Block Test (Manual Dexterity)', unit: 'Blocks/min', baseline: '32 blocks/min', goal: '62 blocks/min' },
        { name: 'Jebsen-Taylor Hand Function Test (JHFT)', unit: 'Seconds', baseline: '98s', goal: '34s' },
        { name: 'Motor Assessment Scale (MAS)', unit: 'Score/48', baseline: '18 / 48', goal: '42 / 48' },
        { name: 'Katz Index of Independence in ADLs', unit: 'Score/6', baseline: '3 / 6', goal: '6 / 6' },
        { name: 'Nine-Hole Peg Test (9HPT)', unit: 'Seconds', baseline: '38.2s', goal: '19.5s' }
      ],
      'Exercise Physiology': [
        { name: '6-Minute Walk Test (6MWT)', unit: 'Meters', baseline: '310 m', goal: '540 m' },
        { name: '30-Second Chair Stand Test', unit: 'Reps', baseline: '8 reps', goal: '18 reps' },
        { name: 'YMCA 3-Minute Step Test (HR Recovery)', unit: 'BPM', baseline: '128 bpm', goal: '92 bpm' },
        { name: 'Isometric Mid-Thigh Pull Peak Force', unit: 'kg', baseline: '140 kg', goal: '230 kg' },
        { name: 'Handgrip Dynamometry (Max Strength)', unit: 'kg', baseline: '24 kg', goal: '48 kg' },
        { name: 'VO2 Max Submaximal Treadmill Capacity', unit: 'mL/kg/min', baseline: '28.5 mL/kg/min', goal: '42.0 mL/kg/min' },
        { name: 'Sit-to-Stand 5 Times (FTSST)', unit: 'Seconds', baseline: '16.2s', goal: '8.8s' },
        { name: 'Incremental Shuttle Walk Test (ISWT)', unit: 'Meters', baseline: '260 m', goal: '650 m' },
        { name: 'Functional Threshold Power (FTP)', unit: 'Watts', baseline: '135 W', goal: '240 W' },
        { name: 'Borg Rating of Perceived Exertion (RPE)', unit: 'Borg 6-20', baseline: '16 / 20', goal: '11 / 20' }
      ],
      'Podiatry': [
        { name: 'Foot Function Index (FFI)', unit: '%', baseline: '48%', goal: '8%' },
        { name: 'Manchester-Oxford Foot Questionnaire (MOXFQ)', unit: 'Score/100', baseline: '54 / 100', goal: '12 / 100' },
        { name: 'Foot Health Status Questionnaire (FHSQ)', unit: 'Score/100', baseline: '38 / 100', goal: '85 / 100' },
        { name: 'Lower Limb Functional Index (LLFI)', unit: '%', baseline: '42%', goal: '88%' },
        { name: 'VAS Plantar Fascia Morning Pain', unit: '/10', baseline: '7.5 / 10', goal: '1.0 / 10' },
        { name: 'FPI-6 (Foot Posture Index)', unit: 'FPI', baseline: '+8 (Pronated)', goal: '+2 (Neutral)' },
        { name: '1st MTP Joint ROM Extension', unit: 'Degrees', baseline: '35°', goal: '70°' },
        { name: 'Weightbearing Lunge Test (Ankle Dorsiflexion)', unit: 'cm', baseline: '6.5 cm', goal: '12.5 cm' },
        { name: 'Navicular Drop Test', unit: 'mm', baseline: '12 mm', goal: '6 mm' },
        { name: 'Single Leg Heel Raise Endurance Test', unit: 'Reps', baseline: '9 reps', goal: '28 reps' }
      ]
    }
    const { discipline } = req.query
    if (discipline && library[discipline]) {
      return res.json({ success: true, data: library[discipline] })
    }
    res.json({ success: true, data: library })
  } catch (err) {
    next(err)
  }
}

// ─── Dynamic Outcome Measures CRUD with DB Persistence (Tenant-Isolated) ──────
async function getOutcomeMeasures(req, res, next) {
  try {
    const { patientId } = req.query
    const userClinicId = await getClinicIdFromReq(req)
    if (!userClinicId && req.user?.role !== 'SUPER_ADMIN') {
      return res.json({ success: true, data: [] })
    }

    let whereClause = userClinicId ? { clinicId: userClinicId } : {}
    if (patientId) {
      const patient = await prisma.patient.findFirst({
        where: {
          ...(userClinicId ? { clinicId: userClinicId } : {}),
          OR: [{ id: patientId }, { userId: patientId }]
        },
        select: { id: true }
      }).catch(() => null)
      whereClause = {
        ...whereClause,
        patientId: patient ? patient.id : patientId,
      }
    }

    const list = await prisma.patientOutcomeMeasure.findMany({
      where: whereClause,
      orderBy: { createdAt: 'desc' }
    })

    res.json({ success: true, data: list || [] })
  } catch (err) {
    next(err)
  }
}

function calculateClinicalStatus(name, prevScore, score, providedStatus) {
  if (providedStatus && ['Improved', 'Stable', 'Declined'].includes(providedStatus)) {
    return providedStatus
  }
  const testName = (name || '').toLowerCase()
  const lowerBetterKeywords = [
    'pain', 'vas', 'nprs', 'disability', 'odi', 'ndi', 'dash', 'quickdash',
    'rmdq', 'spadi', 'vhi', 'vhi-10', 'eat-10', 'ssq', 'cape-v', 'ssi-4', 'mrs',
    'rankin', 'rpe', 'borg', 'ffi', 'moxfq', 'tug', 'timed up', 'ftsst',
    'jhft', '9hpt', 'nine-hole', 'navicular drop', 'handicap'
  ]
  const isLowerBetter = lowerBetterKeywords.some(kw => testName.includes(kw))

  const parseScore = (v) => {
    if (!v) return null
    const match = String(v).match(/[-+]?[0-9]*\.?[0-9]+/)
    return match ? parseFloat(match[0]) : null
  }

  const p = parseScore(prevScore)
  const s = parseScore(score)
  if (p === null || s === null) return providedStatus || 'Improved'

  const delta = s - p
  if (isLowerBetter) {
    if (delta < -0.05) return 'Improved'
    if (delta > 0.05) return 'Declined'
    return 'Stable'
  } else {
    if (delta > 0.05) return 'Improved'
    if (delta < -0.05) return 'Declined'
    return 'Stable'
  }
}

async function createOutcomeMeasure(req, res, next) {
  try {
    const { patientId, name, type, discipline, prevScore, score, targetGoal, status, verifiedBy, isPublishedToPortal } = req.body
    const userClinicId = await getClinicIdFromReq(req)
    if (!userClinicId && req.user?.role !== 'SUPER_ADMIN') {
      return res.status(403).json({ success: false, message: 'No active clinic bound to record outcome measure' })
    }

    const finalStatus = calculateClinicalStatus(name, prevScore, score, status)

    let pMatch = null
    if (patientId) {
      pMatch = await prisma.patient.findFirst({
        where: {
          ...(userClinicId ? { clinicId: userClinicId } : {}),
          OR: [{ id: patientId }, { userId: patientId }, { fullName: patientId }]
        }
      }).catch(() => null)
      if (!pMatch) {
        return res.status(404).json({ success: false, message: 'Patient not found in your clinic' })
      }
    }

    const validPatientId = pMatch?.id || null
    const targetClinicId = pMatch?.clinicId || userClinicId || null

    const created = await prisma.patientOutcomeMeasure.create({
      data: {
        clinicId: targetClinicId,
        patientId: validPatientId,
        name: name || 'Standard Outcome Questionnaire',
        type: type || 'General / Multidisciplinary',
        discipline: discipline || type || 'Physiotherapy',
        prevScore: prevScore ? String(prevScore) : '—',
        score: score ? String(score) : '100%',
        targetGoal: targetGoal ? String(targetGoal) : '0%',
        isPublishedToPortal: isPublishedToPortal !== false,
        status: finalStatus,
        verifiedBy: verifiedBy || req.user?.name || 'Treating Clinician',
        verifiedAt: new Date()
      }
    })

    if (prisma.patientProgressTrend && validPatientId) {
      const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
      const currentMonth = monthNames[new Date().getMonth()]
      const numericScore = parseFloat(String(score || '').match(/[-+]?[0-9]*\.?[0-9]+/)?.[0])
      const painVal = (score && typeof score === 'string' && score.includes('/ 10') && !isNaN(numericScore)) ? Math.round(numericScore) : 2
      const funcVal = (!isNaN(numericScore) && !(score && String(score).includes('/ 10'))) ? Math.min(100, Math.max(0, Math.round(numericScore))) : 88

      await prisma.patientProgressTrend.create({
        data: {
          clinicId: targetClinicId,
          patientId: validPatientId,
          month: currentMonth,
          pain: painVal,
          function: funcVal,
          mobility: funcVal,
        }
      }).catch(() => null)
    }

    res.status(201).json({ success: true, data: created, message: 'Outcome measure published successfully!' })
  } catch (err) {
    next(err)
  }
}

async function updateOutcomeMeasureVisibility(req, res, next) {
  try {
    const { id } = req.params
    const userClinicId = await getClinicIdFromReq(req)
    const existing = await prisma.patientOutcomeMeasure.findUnique({ where: { id } })
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Outcome measure not found' })
    }
    const denied = checkRecordClinicAccess(existing.clinicId, req.user?.role, userClinicId, 'outcome measure')
    if (denied) return res.status(denied.status).json({ success: false, message: denied.message })

    const { isPublishedToPortal } = req.body
    const val = isPublishedToPortal !== false

    const updated = await prisma.patientOutcomeMeasure.update({
      where: { id },
      data: { isPublishedToPortal: val }
    })

    res.json({ success: true, data: updated, message: `Visibility updated to ${val ? 'Published' : 'Internal Only'}` })
  } catch (err) {
    next(err)
  }
}

async function deleteOutcomeMeasure(req, res, next) {
  try {
    const { id } = req.params
    const userClinicId = await getClinicIdFromReq(req)
    const existing = await prisma.patientOutcomeMeasure.findUnique({ where: { id } })
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Outcome measure not found' })
    }
    const denied = checkRecordClinicAccess(existing.clinicId, req.user?.role, userClinicId, 'outcome measure')
    if (denied) return res.status(denied.status).json({ success: false, message: denied.message })

    await prisma.patientOutcomeMeasure.delete({ where: { id } })
    res.json({ success: true, message: 'Outcome measure deleted' })
  } catch (err) {
    next(err)
  }
}

// ─── Staff Forms & Questionnaires Assignment / Response Retrieval ────────────
async function getAssignedPatientForms(req, res, next) {
  try {
    const userClinicId = await getClinicIdFromReq(req)
    if (!userClinicId && req.user?.role !== 'SUPER_ADMIN') {
      return res.json({ success: true, data: [] })
    }
    const { patientId, status } = req.query
    const forms = await prisma.patientForm.findMany({
      where: {
        ...(userClinicId ? { clinicId: userClinicId } : {}),
        ...(patientId ? { patientId } : {}),
        ...(status ? { status } : {}),
      },
      orderBy: { createdAt: 'desc' }
    })
    res.json({ success: true, data: forms })
  } catch (err) {
    next(err)
  }
}

async function assignPatientForm(req, res, next) {
  try {
    const userClinicId = await getClinicIdFromReq(req)
    if (!userClinicId && req.user?.role !== 'SUPER_ADMIN') {
      return res.status(403).json({ success: false, message: 'No active clinic bound to assign forms' })
    }
    const { patientId, formTemplateId, name, category, discipline, dueDate, questions } = req.body
    if (!patientId) {
      return res.status(400).json({ success: false, message: 'patientId is required' })
    }
    const patient = await prisma.patient.findFirst({
      where: {
        id: patientId,
        ...(userClinicId ? { clinicId: userClinicId } : {}),
      }
    })
    if (!patient) {
      return res.status(404).json({ success: false, message: 'Patient not found in your clinic' })
    }

    let tpl = null
    if (formTemplateId) {
      tpl = await prisma.formTemplate.findFirst({
        where: {
          id: formTemplateId,
          ...(userClinicId ? { clinicId: userClinicId } : {}),
        }
      }).catch(() => null)
    }

    const formName = name || tpl?.name || 'Patient Intake & Assessment Form'
    const assigned = await prisma.patientForm.create({
      data: {
        clinicId: patient.clinicId || userClinicId,
        patientId: patient.id,
        name: formName,
        category: category || tpl?.category || 'Assessment',
        discipline: discipline || 'Physiotherapy',
        dueDate: dueDate || 'Upcoming Visit',
        questions: questions || (tpl?.content ? [{ id: 'q1', label: tpl.content, type: 'text', required: true }] : null),
        assignedBy: req.user?.name || 'Clinician',
        status: 'Pending',
      }
    })

    if (patient.userId) {
      await createClinicNotification({
        clinicId: patient.clinicId || userClinicId,
        target: patient.userId,
        title: 'New Form Assigned',
        message: `Please complete "${formName}" before your next consultation.`,
        userId: req.user?.id || null,
      })
    }

    res.status(201).json({ success: true, data: assigned })
  } catch (err) {
    next(err)
  }
}

